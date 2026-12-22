// The merge queue (server/mergeQueue.ts): a PR marked merge-when-green is squash-merged by Orca once
// every check passed and it merges clean — never red, never one the repo's mergePolicy keeps for a
// person — with a notification either way, and a report the orchestrator hears (red wakes it). And
// the auto-PR a finished worker's branch gets (verbs.openWorkerPr). Real Postgres, real git, the
// fake `gh` from helpers.ts.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agent from "../server/agent";
import * as db from "../server/db";
import * as gh from "../server/gh";
import * as git from "../server/git";
import * as mergeQueue from "../server/mergeQueue";
import * as orchestrator from "../server/orchestrator";
import * as prSync from "../server/prSync";
import * as tasks from "../server/tasks";
import * as verbs from "../server/verbs";
import { run } from "../server/run";
import { parseConfigDocument, type OrcaConfig, type RepoConfig } from "../server/config";
import { deniedPaths, isWorkerProblem, mergeVerdict, pathMatches, workerPrBody, type MergePolicy } from "../web/src/workstream";
import { installFakeGh, makeScratchRepo, recordGhArgs, restorePath, setDonePrListFixture, setPrListFixture, setViewFixture } from "./helpers";
import { freshSchema, type TestDb } from "./pg";

let pg: TestDb, repoPath: string, prevDb: string | undefined;
const reports: string[] = [];
let ghArgs: () => Promise<string>;

beforeAll(async () => { await installFakeGh(); });
afterAll(() => restorePath());
beforeEach(async () => {
  prevDb = process.env.ORCA_DATABASE_URL;
  pg = await freshSchema("mergequeue");
  process.env.ORCA_DATABASE_URL = pg.url;
  await db.close();
  repoPath = await makeScratchRepo();
  reports.length = 0;
  mergeQueue.onReport(async (text) => { reports.push(text); });
  ghArgs = await recordGhArgs();
  await setPrListFixture([]);
});
afterEach(async () => {
  mergeQueue.onReport(undefined);
  await db.close();
  await pg.drop();
  if (prevDb === undefined) delete process.env.ORCA_DATABASE_URL; else process.env.ORCA_DATABASE_URL = prevDb;
  await rm(repoPath, { recursive: true, force: true });
});

const repo = (mergePolicy?: MergePolicy): RepoConfig => ({ name: "r", repoPath, worktreeRoot: join(repoPath, ".wt"), baseBranch: "main", previewServices: [], mergePolicy });
const cfg = (r: RepoConfig): OrcaConfig => ({ repos: [r], portRange: [30000, 40000], staleHours: 24 });
/** The fake `gh pr view` answer for PR #7 on branch `feat`. */
const pr = (over: Partial<{ ci: string; mergeable: string; files: string[]; state: string; sha: string; isDraft: boolean }> = {}) => setViewFixture({
  number: 7, title: "Add cache", headRefName: "feat", url: "https://github.com/acme/app/pull/7", isDraft: over.isDraft ?? false,
  headRefOid: over.sha ?? "sha1", state: over.state ?? "OPEN", mergeable: over.mergeable ?? "MERGEABLE", reviewDecision: "",
  statusCheckRollup: over.ci ? [{ name: "check", conclusion: over.ci }] : [],
  files: (over.files ?? ["src/cache.ts"]).map((path) => ({ path })), changedFiles: (over.files ?? ["src/cache.ts"]).length,
});
/** The PR mutations sent, as `<mutation> <PR number>` (the fake GitHub's node id is PR_<number>). */
const mutations = async (names: RegExp) => (await ghArgs()).split("\n").flatMap((l) => {
  const m = /^graphql (\w+) \{"id":"PR_(\d+)"\}/.exec(l);
  return m && names.test(m[1]!) ? [`${m[1]} ${m[2]}`] : [];
});
const merges = () => mutations(/^mergePullRequest$/);
const mark = async () => (await db.enrichment("r")).feat?.mergeWhenGreen as { pr?: number; reportedSha?: string } | undefined;
const kinds = async () => (await db.notifications()).map((n) => n.kind);

test("M1: a marked PR merges only once it is green and clean, then is unmarked, notified and reported", async () => {
  const r = repo({ whenGreen: "any" });
  await db.patchEnrichment("r", "feat", { orchestrated: true, title: "Cache" });
  // No checks yet (a fresh push) is not green.
  await pr();
  expect(await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" })).toContain("Queued r PR #7 to merge when green (no checks reported yet)");
  await pr({ ci: "IN_PROGRESS" });
  await mergeQueue.tick(cfg(r));
  await pr({ ci: "SUCCESS", mergeable: "UNKNOWN" }); // green, but GitHub hasn't computed mergeability
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual([]);
  expect((await mark())?.pr).toBe(7);

  await pr({ ci: "SUCCESS" });
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual(["mergePullRequest 7"]);
  expect(await mark()).toBeUndefined();
  expect(await kinds()).toEqual(["merged"]);
  expect(reports).toHaveLength(1);
  expect(reports[0]!.split("\n")[0]).toBe('[worker finished] r/feat "Cache" — merged');
  expect(isWorkerProblem(reports[0]!)).toBe(false); // a merge is batched like a clean finish, not a wake
});

test("M2: red CI is never merged — notified and reported once per push, and it merges once fixed", async () => {
  const r = repo({ whenGreen: "any" });
  await pr({ ci: "FAILURE" });
  const said = await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" });
  expect(said).toContain("it is red now (CI failing: check)");
  await mergeQueue.tick(cfg(r)); // same head: not said twice
  expect(await merges()).toEqual([]);
  expect(await kinds()).toEqual(["pr_ci_failed"]);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toStartWith('[worker finished] r/feat "Add cache" — merge blocked: CI failing: check (PR #7)');
  expect(reports[0]).toContain("orca address --repo r --branch feat");
  expect(isWorkerProblem(reports[0]!)).toBe(true); // wakes the orchestrator like a worker's problem
  expect((await mark())?.reportedSha).toBe("sha1"); // still marked

  // A conflict on the next push is red too, and is reported for that push.
  await pr({ ci: "SUCCESS", mergeable: "CONFLICTING", sha: "sha2" });
  await mergeQueue.tick(cfg(r));
  expect(reports.at(-1)).toContain("merge blocked: merge conflicts with its base");
  expect(await merges()).toEqual([]);

  // Fixed and green: it merges, with nobody watching.
  await pr({ ci: "SUCCESS", sha: "sha3", isDraft: true });
  await mergeQueue.tick(cfg(r));
  expect(await mutations(/^(markPullRequestReadyForReview|mergePullRequest)$/)).toEqual(["markPullRequestReadyForReview 7", "mergePullRequest 7"]);
});

test("M3: the repo's policy — denylisted paths are refused and unmarked; never / small are refused up front", async () => {
  const r = repo({ whenGreen: "any", denyPaths: ["deploy/", "server/cgroup.ts", "**/migrations/*.sql"] });
  await pr({ ci: "SUCCESS", files: ["src/a.ts", "deploy/autodeploy.sh"] });
  expect(await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" })).toBe("Not queued: it touches deploy/autodeploy.sh, which this repo never merges on its own (mergePolicy.denyPaths).");
  expect(await merges()).toEqual([]);
  expect(await mark()).toBeUndefined();
  expect(await kinds()).toEqual(["merge_refused"]);

  // A path added by a later push is caught at merge time, not just when marked.
  await pr({ ci: "IN_PROGRESS" });
  await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" });
  await pr({ ci: "SUCCESS", files: ["src/a.ts", "db/migrations/0019_x.sql"], sha: "sha2" });
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual([]);
  expect(await mark()).toBeUndefined();

  // Policy before any gh call: absent / never refuses outright, small wants --small.
  await expect(orchestrator.tool(cfg(repo()), "merge", { repo: "r", pr: "7", "when-green": "" })).rejects.toThrow('mergePolicy.whenGreen is "never"');
  const small = repo({ whenGreen: "small" });
  await expect(orchestrator.tool(cfg(small), "merge", { repo: "r", pr: "7", "when-green": "" })).rejects.toThrow("only merges PRs marked small");
  await pr({ ci: "SUCCESS" });
  expect(await orchestrator.tool(cfg(small), "merge", { repo: "r", pr: "7", "when-green": "", small: "" })).toBe("Merged r PR #7: it was already green and clean.");
  // It only ever queues.
  await expect(orchestrator.tool(cfg(small), "merge", { repo: "r", pr: "7" })).rejects.toThrow("add --when-green");
});

test("M3b: the Enable-auto-merge fallback (GitHub refused it) queues the PR regardless of the repo's mergePolicy — the user's own click, not the orchestrator's — and the existing disable action cancels it", async () => {
  const r = repo(); // no mergePolicy configured: defaults to "never" — the orchestrator may not merge anything on its own
  process.env.ORCA_GH_NO_AUTO = "1";
  try {
    await pr({ ci: "IN_PROGRESS" }); // not safe to merge right now
    const refused = await gh.enableAutoMerge(repoPath, 7).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(gh.AutoMergeNotAllowed);

    // The orchestrator's own `orca merge --when-green` is still refused by the (default) policy.
    await expect(orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" })).rejects.toThrow('mergePolicy.whenGreen is "never"');
    expect(await mark()).toBeUndefined();

    // The /api/prs/auto-merge route queues it anyway on GitHub's refusal: this is Finn's own click,
    // so the mergePolicy that limits the orchestrator does not apply (bypassPolicy).
    const said = await mergeQueue.request(cfg(r), r, { pr: 7 }, { by: "user", bypassPolicy: true });
    expect(said).toContain("Queued r PR #7 to merge when green");
    expect((await mark())?.pr).toBe(7);

    // It survives a poll under the very policy that just refused the orchestrator.
    await mergeQueue.tick(cfg(r));
    expect((await mark())?.pr).toBe(7);
    expect(await merges()).toEqual([]); // still not green

    // The existing disable action (store.disableAutoMerge → mergeQueue.cancel) cancels it.
    await mergeQueue.cancel(r, "feat");
    expect(await mark()).toBeUndefined();
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual([]);
  } finally {
    delete process.env.ORCA_GH_NO_AUTO;
  }
});

test("M4: a branch marked before its PR exists is merged once the PR is open and green", async () => {
  const r = repo({ whenGreen: "any" });
  expect(await orchestrator.tool(cfg(r), "merge", { repo: "r", branch: "feat", "when-green": "" })).toContain("it has no PR yet");
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual([]);
  await setPrListFixture([{ number: 7, title: "Add cache", headRefName: "feat", baseRefName: "main", url: "u", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", reviewDecision: "", statusCheckRollup: [], comments: [], author: { login: "me" }, reviews: [], labels: [] }]);
  await pr({ ci: "SUCCESS" });
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual(["mergePullRequest 7"]);
});

test("M5: auto-PR opens a finished worker's branch as a ready PR, titled from the card, bodied from its outcome", async () => {
  // A bare clone, so origin/main shares the branch's history. A second scratch repo shared it only
  // when both "init" commits fell in the same second (same SHA): flaky on a slow CI runner.
  const remote = join(await mkdtemp(join(tmpdir(), "orca-origin-")), "origin.git");
  await run(["git", "clone", "-q", "--bare", repoPath, remote]);
  await run(["git", "-C", repoPath, "remote", "add", "origin", remote]);
  await run(["git", "-C", repoPath, "fetch", "origin"]);
  const r = repo({ autoPr: true });
  const wt = join(r.worktreeRoot, "feat");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "feat", wt]);
  await db.patchEnrichment("r", "feat", { title: "Add cache" });
  // Nothing of its own yet: no PR.
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "nothing" })).toBeUndefined();
  await writeFile(join(wt, "cache.ts"), "export {};\n");
  await run(["git", "-C", wt, "add", "."]);
  await run(["git", "-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "Add the cache"]);
  const opened = await verbs.openWorkerPr(r, "feat", wt, { outcome: { outcome: "Added a response cache.", remaining: [], decisions: ["LRU"], verification: ["bun test"], commits: [] } });
  expect(opened?.number).toBe(123);
  const line = (await ghArgs()).split("\n").find((l) => l.startsWith("POST /repos/acme/app/pulls "))!;
  const create = JSON.parse(line.slice("POST /repos/acme/app/pulls ".length)) as { base: string; head: string; title: string; body: string; draft: boolean };
  expect(create).toMatchObject({ base: "main", head: "feat", title: "Add cache", draft: false }); // ready, not a draft
  expect(create.body).toStartWith("## Outcome\nAdded a response cache.\n");
  expect(create.body).toContain("## Decisions\n- LRU\n");
  expect(create.body).toContain("## Commits\n- Add the cache\n");
  expect((await git.listWorktrees(repoPath, r.worktreeRoot)).some((w) => w.branch === "feat")).toBe(true);
  // A branch that already has a PR is left alone.
  await setPrListFixture([{ number: 123, title: "Add cache", headRefName: "feat", baseRefName: "main", url: "u", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", reviewDecision: "", statusCheckRollup: [], comments: [], author: { login: "me" }, reviews: [], labels: [] }]);
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "again" })).toBeUndefined();
  // PR #123 squash-merged at the tip: the branch still differs from main, but a second PR is a duplicate.
  const tip = await git.headSha(wt);
  const merged = { number: 123, title: "Add cache", headRefName: "feat", headRefOid: tip, baseRefName: "main", url: "u", state: "MERGED", mergedAt: new Date().toISOString(), isDraft: false, author: { login: "me" } };
  await setPrListFixture([]);
  await setDonePrListFixture([merged]);
  await setViewFixture(merged); // how the sync reads #123's end once it leaves the open list
  const posts = async () => (await ghArgs()).split("\n").filter((l) => l.startsWith("POST /repos/acme/app/pulls ")).length;
  const before = await posts();
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "address run" })).toBeUndefined();
  expect(await posts()).toBe(before);
  // A commit after the merge is new work: it gets its own PR.
  await writeFile(join(wt, "more.ts"), "export {};\n");
  await run(["git", "-C", wt, "add", "."]);
  await run(["git", "-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "Add more"]);
  expect((await verbs.openWorkerPr(r, "feat", wt, { response: "follow-up" }))?.number).toBe(123);
  expect(await posts()).toBe(before + 1);
  delete process.env.ORCA_PRLIST_DONE_FIXTURE;
  await rm(remote, { recursive: true, force: true });
});

test("M5d: auto-PR opens no PR when another PR carries the work, and says why", async () => {
  // factory-controlled-test 2026-12-22: a takeover workstream pushed to PR 1816's branch
  // (product-improvements) and kept the commits on its own branch too. autoPr opened PR 1885 from
  // its own branch, then PR 1886 after the user closed 1885.
  const remote = join(await mkdtemp(join(tmpdir(), "orca-origin-")), "origin.git");
  await run(["git", "clone", "-q", "--bare", repoPath, remote]);
  await run(["git", "-C", repoPath, "remote", "add", "origin", remote]);
  await run(["git", "-C", repoPath, "fetch", "-q", "origin"]);
  const r = repo({ autoPr: true });
  const wt = join(r.worktreeRoot, "takeover");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "takeover", wt]);
  await db.patchEnrichment("r", "takeover", { title: "Ready PR 1816", orchestrated: true });
  await writeFile(join(wt, "fix.ts"), "export {};\n");
  await run(["git", "-C", wt, "add", "fix.ts"]);
  await run(["git", "-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "Fix the review"]);
  const tip = await git.headSha(wt);
  const posts = async () => (await ghArgs()).split("\n").filter((l) => l.startsWith("POST /repos/acme/app/pulls "));
  const open = (number: number, branch: string, sha: string) => ({ number, title: `PR ${number}`, headRefName: branch, headRefOid: sha, baseRefName: "main", url: `u${number}`, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", reviewDecision: "", statusCheckRollup: [], comments: [], author: { login: "someone" }, reviews: [], labels: [] });
  const attempt = async () => {
    let why = undefined as string | undefined; // set in the callback
    expect(await verbs.openWorkerPr(r, "takeover", wt, { response: "done" }, (w) => { why = w; })).toBeUndefined();
    return why;
  };

  // 1) The workstream's task already links an open PR: one PR per task.
  await setPrListFixture([open(1900, "other-work", "e".repeat(40))]);
  const t = await tasks.create({ title: "Ready PR 1816" });
  await db.workstreamId("r", "takeover");
  await tasks.linkWorkstream([t.id], "r", "takeover", "agent:chief");
  await prSync.openPrs(r); // pr_state has #1900 open
  await tasks.link(t.id, { prs: ["r#1900"], by: "agent:chief" });
  expect(await attempt()).toBe(`t${t.id} already has open PR #1900 (one PR per task)`);
  await tasks.link(t.id, { prs: ["r#1900"], remove: true, by: "agent:chief" });

  // 2) An open PR's head is the tip.
  await setPrListFixture([open(1900, "other-work", "e".repeat(40)), open(1816, "product-improvements", tip)]);
  expect(await attempt()).toBe(`open PR #1816 (product-improvements) already contains takeover's head commit ${tip.slice(0, 7)}`);
  // 2b) The tip is inside an open PR's branch (the takeover pushed it there; a later commit is on top).
  await run(["git", "-C", wt, "push", "-q", "origin", "HEAD:product-improvements"]);
  await setPrListFixture([open(1900, "other-work", "e".repeat(40)), open(1816, "product-improvements", "f".repeat(40))]);
  expect(await attempt()).toBe(`open PR #1816 (product-improvements) already contains takeover's head commit ${tip.slice(0, 7)}`);

  // 3) A PR from this branch was closed without merge: do not open it again.
  await setPrListFixture([open(1900, "other-work", "e".repeat(40))]);
  await setDonePrListFixture([{ number: 1885, title: "Ready PR 1816", headRefName: "takeover", headRefOid: tip, baseRefName: "main", url: "u1885", state: "CLOSED", closedAt: new Date().toISOString(), isDraft: false, author: { login: "me" } }]);
  expect(await attempt()).toBe("PR #1885 from takeover was closed without merge");
  expect(await posts()).toEqual([]);

  // None of the three: the PR opens.
  await setDonePrListFixture([]);
  expect((await verbs.openWorkerPr(r, "takeover", wt, { response: "done" }, () => { throw new Error("no skip expected"); }))?.number).toBe(123);
  expect(await posts()).toHaveLength(1);
  delete process.env.ORCA_PRLIST_DONE_FIXTURE;
  await rm(remote, { recursive: true, force: true });
});

test("M5b: auto-PR applies the repo's default labels, and a failed label never blocks the PR", async () => {
  const remote = join(await mkdtemp(join(tmpdir(), "orca-origin-")), "origin.git");
  await run(["git", "clone", "-q", "--bare", repoPath, remote]);
  await run(["git", "-C", repoPath, "remote", "add", "origin", remote]);
  await run(["git", "-C", repoPath, "fetch", "origin"]);
  const commit = async (branch: string, file: string) => {
    const wt = join(repoPath, ".wt", branch);
    await run(["git", "-C", repoPath, "worktree", "add", "-b", branch, wt]);
    await writeFile(join(wt, file), "export {};\n");
    await run(["git", "-C", wt, "add", "."]);
    await run(["git", "-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", `Add ${file}`]);
    return wt;
  };
  const labelsOn = async (pr: number) => (await ghArgs()).split("\n")
    .filter((l) => l.startsWith(`POST /repos/acme/app/issues/${pr}/labels `))
    .flatMap((l) => (JSON.parse(l.slice(`POST /repos/acme/app/issues/${pr}/labels `.length)) as { labels: string[] }).labels);

  // `prLabels` with `default: true` adds exactly that label; one with no `default` is left alone.
  const r1 = { ...repo({ autoPr: true }), prLabels: [{ name: "preview", default: true }, { name: "needs-review" }] };
  const wt1 = await commit("feat-a", "a.ts");
  await db.patchEnrichment("r", "feat-a", { title: "A" });
  process.env.ORCA_PR_NUMBER = "201";
  expect((await verbs.openWorkerPr(r1, "feat-a", wt1, { response: "done" }))?.number).toBe(201);
  expect(await labelsOn(201)).toEqual(["preview"]);

  // No `prLabels` and no `previewLabel`: no label call at all.
  const r2 = repo({ autoPr: true });
  const wt2 = await commit("feat-b", "b.ts");
  await db.patchEnrichment("r", "feat-b", { title: "B" });
  process.env.ORCA_PR_NUMBER = "202";
  expect((await verbs.openWorkerPr(r2, "feat-b", wt2, { response: "done" }))?.number).toBe(202);
  expect(await labelsOn(202)).toEqual([]);

  // A label call that fails is warned about, never thrown — the PR is still returned.
  const r3 = { ...repo({ autoPr: true }), prLabels: [{ name: "preview", default: true }] };
  const wt3 = await commit("feat-c", "c.ts");
  await db.patchEnrichment("r", "feat-c", { title: "C" });
  process.env.ORCA_PR_NUMBER = "203";
  process.env.ORCA_GH_LABEL_FAIL = "1";
  try {
    expect((await verbs.openWorkerPr(r3, "feat-c", wt3, { response: "done" }))?.number).toBe(203);
  } finally {
    delete process.env.ORCA_GH_LABEL_FAIL;
  }

  delete process.env.ORCA_PR_NUMBER;
  await rm(remote, { recursive: true, force: true });
});

test("M5c: auto-PR opens from the branch the worker left checked out, never from a merged branch or one with nothing new", async () => {
  // factory-controlled-test 2026-12-16: PR #1637 (orca/mapping-change-prompt-f0363e) merged, the worker
  // put its follow-up on a NEW branch from origin/main and pushed only that, and Orca opened #1646 and
  // #1648 from the old branch, which held only the merged commits.
  const remote = join(await mkdtemp(join(tmpdir(), "orca-origin-")), "origin.git");
  await run(["git", "clone", "-q", "--bare", repoPath, remote]);
  await run(["git", "-C", repoPath, "remote", "add", "origin", remote]);
  await run(["git", "-C", repoPath, "fetch", "-q", "origin"]);
  // With a default label (#561): the PR from the new branch gets it too.
  const r = { ...repo({ autoPr: true }), prLabels: [{ name: "preview", default: true }, { name: "needs-review" }] };
  const wt = join(r.worktreeRoot, "feat");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "feat", wt]);
  const grant = { level: "work", repos: ["r"] };
  await db.patchEnrichment("r", "feat", { title: "Add cache", orchestrated: true, sessionId: "s-1", agentProvider: "claude", preferredModel: "claude-opus-5-5", grantScope: grant });
  const commit = async (dir: string, file: string, subject: string) => {
    await writeFile(join(dir, file), "export {};\n");
    await run(["git", "-C", dir, "add", file]); // only the file: the worktrees live under repoPath
    await run(["git", "-C", dir, "commit", "-qm", subject]);
  };
  await commit(wt, "cache.ts", "Add the cache");
  await run(["git", "-C", wt, "push", "-q", "-u", "origin", "feat"]);
  const mergedTip = await git.headSha(wt);
  // PR #123 squash-merges: main gets the same change as one commit of its own.
  await commit(repoPath, "cache.ts", "Add the cache (#123)");
  await run(["git", "-C", repoPath, "push", "-q", "origin", "main"]);
  await run(["git", "-C", repoPath, "fetch", "-q", "origin"]);
  const posts = async () => (await ghArgs()).split("\n").filter((l) => l.startsWith("POST /repos/acme/app/pulls "));
  // Every commit of feat is in main by patch id: no PR, even with no PR on record.
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "nothing new" })).toBeUndefined();
  expect(await posts()).toEqual([]);
  const merged = { number: 123, title: "Add cache", headRefName: "feat", headRefOid: mergedTip, baseRefName: "main", url: "u", state: "MERGED", mergedAt: new Date().toISOString(), isDraft: false, author: { login: "me" } };
  await setDonePrListFixture([merged]);
  await setViewFixture(merged);

  // The worker moves to a new branch from origin/main and commits the fix there.
  await run(["git", "-C", wt, "checkout", "-q", "-b", "fix", "origin/main"]);
  await commit(wt, "picker.ts", "Accept the mapping picker");
  const opened = await verbs.openWorkerPr(r, "feat", wt, { response: "fixed" });
  expect(opened).toMatchObject({ number: 123, head: "fix" });
  const [line] = await posts();
  const create = JSON.parse(line!.slice("POST /repos/acme/app/pulls ".length)) as { base: string; head: string; title: string; body: string };
  // Not the old card's title: that one names the merged work. The new commit names this one.
  expect(create).toMatchObject({ base: "main", head: "fix", title: "Accept the mapping picker" });
  expect(create.body).toContain("## Commits\n- Accept the mapping picker\n");
  expect(create.body).not.toContain("Add the cache");
  const labels = (await ghArgs()).split("\n").filter((l) => l.startsWith("POST /repos/acme/app/issues/123/labels "))
    .flatMap((l) => (JSON.parse(l.slice("POST /repos/acme/app/issues/123/labels ".length)) as { labels: string[] }).labels);
  expect(labels).toEqual(["preview"]);
  expect(await run(["git", "-C", remote, "branch", "--list", "fix"])).toContain("fix"); // pushed, so GitHub has a head

  // The card and later sends follow the new branch: same worktree, session, model and grant.
  expect(await verbs.followMovedBranch(r, "feat", wt)).toBe("fix");
  expect((await db.enrichment("r")).fix).toMatchObject({ orchestrated: true, sessionId: "s-1", agentProvider: "claude", preferredModel: "claude-opus-5-5", grantScope: grant, movedFromBranch: "feat" });
  expect(await verbs.ensureWorktree(r, "fix")).toBe(wt);
  expect(await verbs.followMovedBranch(r, "fix", wt)).toBeUndefined(); // on its own branch: nothing to follow

  // Back on the merged branch, with main merged in so its tip is not the merged head: no second PR.
  await run(["git", "-C", wt, "checkout", "-q", "feat"]);
  await run(["git", "-C", wt, "merge", "-q", "--no-edit", "origin/main"]);
  expect(await git.headSha(wt)).not.toBe(mergedTip);
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "again" })).toBeUndefined();
  // A branch with no commit beyond the base: no PR.
  await run(["git", "-C", wt, "checkout", "-q", "-b", "empty", "origin/main"]);
  expect(await verbs.openWorkerPr(r, "feat", wt, { response: "empty" })).toBeUndefined();
  expect(await posts()).toHaveLength(1);
  delete process.env.ORCA_PRLIST_DONE_FIXTURE;
  await rm(remote, { recursive: true, force: true });
});

test("M6: the policy is pure, and lives in the repo's config document", () => {
  expect(pathMatches("deploy/orca.service", "deploy/")).toBe(true);
  expect(pathMatches("deploy/orca.service", "deploy")).toBe(true);
  expect(pathMatches("deployment.md", "deploy")).toBe(false);
  expect(pathMatches("server/cgroup.ts", "server/*.ts")).toBe(true);
  expect(pathMatches("server/x/cgroup.ts", "server/*.ts")).toBe(false);
  expect(pathMatches("a/b/migrations/1.sql", "**/migrations/*.sql")).toBe(true);
  expect(pathMatches("migrations/1.sql", "**/migrations/*.sql")).toBe(true);
  expect(deniedPaths(["a.ts", "server/db.ts"], ["server/db.ts"])).toEqual(["server/db.ts"]);
  const gate = { state: "OPEN", mergeable: "MERGEABLE", ciStatus: "passing", files: ["a.ts"], changedFiles: 1 };
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate)).toEqual({ action: "merge" });
  expect(mergeVerdict({ whenGreen: "any" }, {}, { ...gate, state: "MERGED" }).action).toBe("gone");
  expect(mergeVerdict({ whenGreen: "any", denyPaths: ["x/"] }, {}, { ...gate, changedFiles: 400 }).action).toBe("refuse"); // can't see every file
  // A busy agent holds it at "wait" even though it's green — running takes precedence over a queued count.
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate, { running: true, queued: 0 })).toEqual({ action: "wait", why: "waiting for agent to finish" });
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate, { running: true, queued: 3 })).toEqual({ action: "wait", why: "waiting for agent to finish" });
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate, { running: false, queued: 1 })).toEqual({ action: "wait", why: "waiting for agent to finish (1 message queued)" });
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate, { running: false, queued: 2 })).toEqual({ action: "wait", why: "waiting for agent to finish (2 messages queued)" });
  // Idle (no activity, or none given at all — the old call shape) merges exactly as before.
  expect(mergeVerdict({ whenGreen: "any" }, {}, gate, { running: false, queued: 0 })).toEqual({ action: "merge" });
  // gone/refuse are not the agent's business: they're decided before the busy check even while it runs.
  expect(mergeVerdict({ whenGreen: "any" }, {}, { ...gate, state: "MERGED" }, { running: true, queued: 0 }).action).toBe("gone");
  expect(mergeVerdict({ whenGreen: "any", denyPaths: ["x/"] }, {}, { ...gate, changedFiles: 400 }, { running: true, queued: 0 }).action).toBe("refuse");
  expect(workerPrBody({ response: "Did it.", commits: ["one"] })).toBe("## Summary\nDid it.\n\n## Commits\n- one\n\nOpened by Orca when the workstream's agent finished.");

  const doc = (mergePolicy: unknown) => ({ repos: [{ name: "app", repoPath: "/a", worktreeRoot: "/a/.wt", baseBranch: "main", mergePolicy }] });
  expect(parseConfigDocument(doc({ whenGreen: "always" })).errors).toEqual(["repos[0].mergePolicy.whenGreen must be one of never, small, any"]);
  expect(parseConfigDocument(doc({ denyPaths: "deploy/" })).errors).toEqual(["repos[0].mergePolicy.denyPaths must be an array of path globs"]);
  expect(parseConfigDocument(doc({ autoPR: true })).errors).toEqual(["repos[0].mergePolicy.autoPR is not a known setting (whenGreen, denyPaths, autoPr)"]);
  const ok = { whenGreen: "small", denyPaths: ["server/db.ts", "server/cgroup.ts", "deploy/"], autoPr: true };
  expect(parseConfigDocument(doc(ok)).config?.repos[0]?.mergePolicy).toEqual(ok as MergePolicy);
});

/** A fake `claude` that blocks while `hold` exists, then reports success with no commit — enough to
 *  make `agent.isRunning` true for real, without a verification gate getting involved. */
async function holdingClaude(): Promise<{ shim: string; hold: string; restore: () => Promise<void> }> {
  const shim = await mkdtemp(join(tmpdir(), "orca-mergequeue-claude-"));
  const hold = join(shim, "hold");
  await writeFile(join(shim, "claude"), `#!/bin/sh\nwhile [ -f "${hold}" ]; do sleep 0.02; done\nprintf '{"type":"result","subtype":"success","result":"Done.","is_error":false}'\n`);
  await chmod(join(shim, "claude"), 0o755);
  await writeFile(hold, "");
  const prevPath = process.env.PATH;
  const prevState = process.env.ORCA_STATE_DIR; // leases go to the state dir; keep them off ~/.orca
  const state = await mkdtemp(join(tmpdir(), "orca-mergequeue-state-"));
  process.env.PATH = `${shim}:${prevPath}`;
  process.env.ORCA_STATE_DIR = state;
  return {
    shim, hold,
    restore: async () => {
      await agent.afterRunsSettled();
      await agent.flushHistory(); // drain the fire-and-forget finish write before afterEach drops the pool
      process.env.PATH = prevPath;
      if (prevState === undefined) delete process.env.ORCA_STATE_DIR; else process.env.ORCA_STATE_DIR = prevState;
      await rm(shim, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
    },
  };
}

test("M7: a running agent holds an already-green PR at wait — never merged mid-turn, and merged once idle", async () => {
  const r = repo({ whenGreen: "any" });
  const wt = join(r.worktreeRoot, "feat");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "feat", wt]);
  const claude = await holdingClaude();
  try {
    await pr({ ci: "SUCCESS" }); // already green
    await agent.runAgent(wt, "keep going", { repo: "r", branch: "feat", provider: "claude", instruction: "keep going" });
    expect(agent.isRunning(wt)).toBe(true);

    // Marking it now: green, but the agent is mid-turn — queued and waiting, not merged.
    const said = await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" });
    expect(said).toContain("waiting for agent to finish");
    expect(await merges()).toEqual([]);
    expect((await mark())?.pr).toBe(7);

    // Another poll while still running changes nothing.
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual([]);

    await rm(claude.hold, { force: true }); // let it finish
    for (let i = 0; i < 400 && agent.isRunning(wt); i++) await new Promise((res) => setTimeout(res, 20));
    expect(agent.isRunning(wt)).toBe(false);

    // Idle and still green (the head never moved): merges.
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual(["mergePullRequest 7"]);
  } finally {
    await claude.restore();
  }
});

test("M8: a message queued for the agent holds it at wait too, even though nothing is currently running", async () => {
  const r = repo({ whenGreen: "any" });
  const wt = join(r.worktreeRoot, "feat");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "feat", wt]);
  await pr({ ci: "SUCCESS" }); // already green
  await db.queueMessage({ repo: "r", branch: "feat", worktreePath: wt, instruction: "one more thing", attachments: [] });

  const said = await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" });
  expect(said).toContain("waiting for agent to finish (1 message queued)");
  expect(await merges()).toEqual([]);
  expect((await mark())?.pr).toBe(7);

  await db.claimQueuedMessage("r", "feat"); // delivered (dispatched), so the queue is empty again
  await mergeQueue.tick(cfg(r));
  expect(await merges()).toEqual(["mergePullRequest 7"]);
});

test("M9: a head that moves while the agent is busy needs CI green again on the NEW head, not the old one", async () => {
  const r = repo({ whenGreen: "any" });
  const wt = join(r.worktreeRoot, "feat");
  await run(["git", "-C", repoPath, "worktree", "add", "-b", "feat", wt]);
  const claude = await holdingClaude();
  try {
    await pr({ ci: "SUCCESS", sha: "sha1" });
    await agent.runAgent(wt, "push a fix", { repo: "r", branch: "feat", provider: "claude", instruction: "push a fix" });
    await orchestrator.tool(cfg(r), "merge", { repo: "r", pr: "7", "when-green": "" });
    expect(await merges()).toEqual([]);

    // The agent pushes while still running: the head moves, CI hasn't reported on it yet.
    await pr({ ci: "IN_PROGRESS", sha: "sha2" });
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual([]);

    await rm(claude.hold, { force: true });
    for (let i = 0; i < 400 && agent.isRunning(wt); i++) await new Promise((res) => setTimeout(res, 20));

    // Idle now, but the new head (sha2) isn't green yet — the old sha1 green does not carry over.
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual([]);

    // Fresh green on the moved head: merges.
    await pr({ ci: "SUCCESS", sha: "sha2" });
    await mergeQueue.tick(cfg(r));
    expect(await merges()).toEqual(["mergePullRequest 7"]);
  } finally {
    await claude.restore();
  }
});
