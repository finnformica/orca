// Tasks, the unit of work (docs/design/task-first.md): the pure rules (shared/tasks.ts), the backfill
// of named step 20261213-task, the store against real Postgres (server/tasks.ts), the `orca task`
// verb through the orchestrator's tool route, the /api/tasks routes (server/taskRoutes.ts), and
// linking an Orca PR to its task (server/tasks.ts linkPrToTasks / sweepPrLinks).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as tasks from "../server/tasks";
import * as orchestrator from "../server/orchestrator";
import { handleTasks } from "../server/taskRoutes";
import type { OrcaConfig } from "../server/config";
import { grantRefusal, type Grant } from "../shared/integrations";
import { AGENT_VERBS } from "../shared/agents";
import {
  branchPrCounts, doneRefusal, linkPrRefusal, parseAgentRef, parsePrRef, parseTaskId, parseTaskStatus, secondAgentNote, splitTaskText, taskIds, taskPrHolder, taskProblems, taskShownState,
} from "../shared/tasks";
import { ORCHESTRATOR_BRANCH, ORCHESTRATOR_REPO } from "../web/src/workstream";
import { parseAgentOutcome } from "../shared/agent";
import { freshSchema, type TestDb } from "./pg";

const cfg = { repos: [{ name: "r", repoPath: "/nope", worktreeRoot: "/nope", baseBranch: "main", previewServices: [] }] } as unknown as OrcaConfig;

describe("pure rules", () => {
  test("ids, statuses, PR and agent refs parse; bad ones do not", () => {
    expect(parseTaskId("t12")).toBe(12);
    expect(parseTaskId("12")).toBe(12);
    expect(parseTaskId("T3")).toBe(3);
    expect(parseTaskId("x1")).toBeUndefined();
    expect(parseTaskId("0")).toBeUndefined();
    expect(taskIds(["t1", "2,t3", "t1"])).toEqual([1, 2, 3]);
    expect(taskIds(undefined)).toEqual([]);
    expect(() => taskIds("nope")).toThrow('--task must be a task id like t12 (got "nope")');
    expect(parseTaskStatus("in progress")).toBe("in_progress");
    expect(parseTaskStatus("in-progress")).toBe("in_progress");
    expect(parseTaskStatus("started")).toBeUndefined();
    expect(parsePrRef("r#5")).toEqual({ repo: "r", number: 5 });
    expect(parsePrRef("#5", "r")).toEqual({ repo: "r", number: 5 });
    expect(parsePrRef("5")).toBeUndefined();
    expect(parseAgentRef("chief")).toEqual({ name: "chief" });
    expect(parseAgentRef("r/orca/add-cache-1")).toEqual({ repo: "r", branch: "orca/add-cache-1" });
    expect(parseAgentRef("Bad Name")).toBeUndefined();
    expect(taskProblems({ title: "", kind: "art", status: "x" }, { needTitle: true })).toEqual([
      "--title is required", "--kind must be one of: code, research, review, deploy, ops", "--status must be one of: pending, in_progress, done",
    ]);
  });

  test("the shown state: a report delivers; a merged PR with none open is done; done with an open PR awaits delivery", () => {
    const pending = { status: "pending" as const }, working = { status: "in_progress" as const }, done = { status: "done" as const };
    expect(taskShownState(pending, [])).toBe("pending");
    expect(taskShownState(working, [])).toBe("in progress");
    expect(taskShownState(done, [])).toBe("done");
    // A report delivers when no linked PR is open.
    expect(taskShownState({ ...working, report: "Findings: …" }, [])).toBe("done");
    expect(taskShownState({ ...working, report: "Findings: …" }, [{ state: "MERGED" }])).toBe("done");
    // An open linked PR wins over a report: it still awaits delivery, report or not.
    expect(taskShownState({ ...working, report: "Findings: …" }, [{ state: "OPEN" }])).toBe("in progress");
    expect(taskShownState({ ...done, report: "Findings: …" }, [{ state: "OPEN" }])).toBe("awaiting delivery");
    expect(taskShownState(working, [{ state: "MERGED" }, { state: "CLOSED" }])).toBe("done");
    expect(taskShownState(working, [{ state: "MERGED" }, { state: "OPEN" }])).toBe("in progress");
    expect(taskShownState(done, [{ state: "MERGED" }, { state: "OPEN" }])).toBe("awaiting delivery");
    expect(taskShownState(done, [{ state: undefined }])).toBe("checking delivery");
    expect(taskShownState(working, [{ state: undefined }])).toBe("in progress");
    expect(taskShownState(done, [{ state: "CLOSED" }])).toBe("closed without delivery");
    expect(taskShownState(working, [{ state: "CLOSED" }])).toBe("in progress");
  });

  test("done needs a delivery record; an old PR on a reused branch does not deliver", () => {
    expect(doneRefusal({ prs: 0 })).toContain("needs a delivery record");
    expect(doneRefusal({ prs: 1 })).toBeUndefined();
    expect(doneRefusal({ prs: 0, report: "done" })).toBeUndefined();
    expect(doneRefusal({ prs: 0, noPr: true })).toBeUndefined();
    expect(branchPrCounts({ state: "OPEN" }, 100)).toBe(true);
    expect(branchPrCounts({ state: "MERGED", mergedAt: 50 }, 100)).toBe(false);
    expect(branchPrCounts({ state: "MERGED", mergedAt: 150 }, 100)).toBe(true);
  });

  test("one PR per task: an open or merged PR holds the task; a closed or unsynced one does not", () => {
    const pr = { repo: "r", number: 12 };
    expect(taskPrHolder([{ repo: "r", number: 11, state: "MERGED" }], pr)).toEqual({ repo: "r", number: 11, state: "MERGED" });
    expect(taskPrHolder([{ repo: "r", number: 11, state: "OPEN" }], pr)?.number).toBe(11);
    expect(taskPrHolder([{ repo: "r", number: 11, state: "CLOSED" }, { repo: "r", number: 13 }], pr)).toBeUndefined();
    expect(taskPrHolder([{ repo: "r", number: 12, state: "OPEN" }], pr)).toBeUndefined(); // the same PR
    expect(linkPrRefusal(3, { repo: "r", number: 11, state: "MERGED" }, pr)).toBe(
      'refused: t3 already has PR r#11 (merged). One PR per task: make a new task for r#12 (orca task add --title "…", then orca task link <new id> --pr r#12), or give --force to link it to t3 anyway');
    expect(splitTaskText({ id: 3, title: "Add cache" }, pr)).toBe('Split from t3 "Add cache": one PR per task, so r#12 has its own task.');
    expect(secondAgentNote(3, [])).toBe("");
    expect(secondAgentNote(3, ["r/feat-x"])).toBe(" Note: t3 now has 2 agents (also r/feat-x); the aim is one agent per task.");
  });

  test("task list and show read under ask; every other task verb needs work; task is a known verb", () => {
    const g = (level: Grant["level"]): Grant => ({ level, repos: ["r"], linkId: "l1" }) as Grant;
    expect(grantRefusal(g("ask"), "task", { _: ["list"] })).toBeUndefined();
    expect(grantRefusal(g("ask"), "task", { _: ["show", "t1"] })).toBeUndefined();
    expect(grantRefusal(g("ask"), "task", { _: ["add"] })).toContain('"task add" needs "work"');
    expect(grantRefusal(g("work"), "task", { _: ["done", "t1"] })).toBeUndefined();
    expect(grantRefusal(g("notify"), "task", { _: ["list"] })).toContain('"task list" needs "ask"');
    expect(AGENT_VERBS).toContain("task");
  });
});

describe("store, backfill, verbs and routes", () => {
  let pg: TestDb;
  let stateDir: string;
  let prev: Record<string, string | undefined> = {};

  beforeEach(async () => {
    prev = { ORCA_DATABASE_URL: process.env.ORCA_DATABASE_URL, ORCA_STATE_DIR: process.env.ORCA_STATE_DIR };
    stateDir = await mkdtemp(join(tmpdir(), "orca-tasks-"));
    process.env.ORCA_STATE_DIR = stateDir;
    pg = await freshSchema("tasks");
    process.env.ORCA_DATABASE_URL = pg.url;
    await db.close();
  });
  afterEach(async () => {
    await db.close();
    await pg.drop();
    await rm(stateDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const pr = (number: number, branch: string, state: string, extra: Partial<db.PrStateRow> = {}): db.PrStateRow => ({
    repo: "r", number, branch, state, isDraft: false, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, data: {}, syncedAt: Date.now(), ...extra,
  });
  const rerunStep = async () => {
    const step = db.MIGRATIONS.find((s) => s.name === "20261213-task");
    expect(step?.idempotent).toBe(true);
    await db.withRetry((sql) => sql.begin(async (tx: Bun.SQL) => { await tx.unsafe(step!.sql); }));
  };
  const tool = (words: string[], args: Record<string, unknown> = {}) => orchestrator.tool(cfg, "task", { _: words, ...args });

  test("T1: the backfill gives each workstream one task with its agent and its PRs; a rerun adds nothing", async () => {
    await db.workstreamId("r", "feat-a");
    await db.patchEnrichment("r", "feat-a", { title: "Add cache", prompt: "Add a response cache", orchestrated: true });
    await db.workstreamId("r", "feat-b");
    await db.patchEnrichment("r", "feat-b", { title: "Fix login" });
    await db.archive("r", "feat-b");
    await db.workstreamId("r", "feat-c");
    await db.workstreamId("r", "feat-d"); // closed, then the branch name is reused by new work
    await db.archive("r", "feat-d");
    await new Promise((res) => setTimeout(res, 5));
    await db.workstreamId("r", "feat-d");
    await db.workstreamId(ORCHESTRATOR_REPO, ORCHESTRATOR_BRANCH); // a named agent: no task
    await db.upsertPrStates([pr(5, "feat-a", "OPEN"), pr(6, "feat-b", "MERGED", { mergedAt: Date.now() }), pr(7, "feat-d", "OPEN")]);

    await rerunStep();
    const all = await tasks.list({ all: true });
    expect(all.length).toBe(5);
    const byBranch = (b: string) => all.filter((t) => t.agents.some((a) => a.branch === b));
    const [a] = byBranch("feat-a");
    expect(a).toMatchObject({ title: "Add cache", text: "Add a response cache", kind: "code", repo: "r", status: "in_progress", owner: "chief", origin: "backfill", shown: "in progress" });
    expect(a!.prs.map((p) => [p.number, p.state, p.via])).toEqual([[5, "OPEN", "link"]]);
    const [b] = byBranch("feat-b");
    expect(b).toMatchObject({ title: "Fix login", status: "done", shown: "done" });
    expect(b!.owner).toBeUndefined();
    expect(b!.agents[0]!.archived).toBe(true);
    const [c] = byBranch("feat-c");
    expect(c).toMatchObject({ title: "feat-c", status: "in_progress", prs: [] });
    const d = byBranch("feat-d");
    expect(d.length).toBe(2);
    expect(d.find((t) => t.status === "done")!.prs).toEqual([]); // the old, closed workstream
    expect(d.find((t) => t.status === "in_progress")!.prs.map((p) => p.number)).toEqual([7]);
    // The agent → PR link: one PR may belong to many agents; the backfill links the branch's own.
    expect((await tasks.forAgent("r", "feat-a")).prs.map((p) => [p.number, p.via])).toEqual([[5, "link"]]);

    await rerunStep();
    expect((await tasks.list({ all: true })).length).toBe(5);
  });

  test("T2: orca task add, list, show, status, link, done and assign", async () => {
    const added = await tool(["add"], { title: "Research caches", kind: "research", text: "Compare three caches" });
    expect(added).toContain('Added t1 "Research caches" (research, pending)');
    expect(await tool(["list"])).toContain('t1 · pending · research · no repo · owner: user · "Research caches" · no agent');
    await expect(tool(["add"], { title: "x", kind: "art" })).rejects.toThrow("--kind must be one of");
    await expect(tool(["add"], { title: "x", repo: "nope" })).rejects.toThrow("--repo must be one of: r");

    expect(await tool(["status", "t1", "in_progress"], { note: "reading docs" })).toContain("Note: reading docs");
    await expect(tool(["status", "t1", "done"])).rejects.toThrow("use orca task done");

    // A named agent and a worker branch both link; a PR links to the task and to each named agent.
    await db.workstreamId("r", "orca/cache-1");
    await db.upsertPrStates([pr(9, "other-branch", "OPEN"), pr(10, "orca/cache-1", "OPEN")]);
    expect(await tool(["link", "t1"], { agent: ["research", "r/orca/cache-1"], pr: "r#9" })).toContain("Linked. t1");
    await expect(tool(["link", "t1"], { agent: "r/no-such-branch" })).rejects.toThrow("no agent session r/no-such-branch");
    await expect(tool(["link", "t1"], { agent: "ghost" })).rejects.toThrow('"ghost" is not a named agent');
    const t = (await tasks.get(1))!;
    expect(t.agents.map((a) => `${a.repo}/${a.branch}`).sort()).toEqual([`${ORCHESTRATOR_REPO}/research`, "r/orca/cache-1"]);
    // #9 by the explicit link; #10 because it is the open PR of a linked agent's branch.
    expect(t.prs.map((p) => [p.number, p.via])).toEqual([[9, "link"], [10, "branch"]]);
    expect((await tasks.forAgent("r", "orca/cache-1")).prs.map((p) => [p.number, p.via])).toEqual([[9, "link"], [10, "branch"]]);
    expect((await tasks.forAgent("r", "orca/cache-1")).tasks.map((x) => x.id)).toEqual([1]);
    const shown = await tool(["show", "t1"]);
    expect(shown).toContain("note: reading docs");
    expect(shown).toContain("r/orca/cache-1 · chat ");
    expect(shown).toContain('r#9 (open) "PR 9"');

    // Done with open PRs: stored done, shown awaiting delivery; merged and none open: done.
    expect(await tool(["done", "t1"])).toContain('shown state is "awaiting delivery"');
    await db.upsertPrStates([pr(9, "other-branch", "MERGED", { mergedAt: Date.now() }), pr(10, "orca/cache-1", "CLOSED", { closedAt: Date.now() })]);
    expect((await tasks.get(1))!.shown).toBe("done");

    // No delivery record: refused. `--no-pr` as a switch before the id still finds the id.
    await tool(["add"], { title: "Check deploy", kind: "deploy" });
    await expect(tool(["done", "t2"])).rejects.toThrow("needs a delivery record");
    expect(await tool(["done"], { "no-pr": "t2" })).toContain("Done: t2");
    await tool(["add"], { title: "Review PR" });
    expect(await tool(["done", "t3"], { report: "Two comments left on r#9." })).toContain("Done: t3");
    expect((await tasks.get(3))!.report).toBe("Two comments left on r#9.");

    expect(await tool(["assign", "t3"], { to: "chief" })).toContain("owner chief");
    await expect(tool(["assign", "t3"], { to: "ghost" })).rejects.toThrow('"ghost" is not a named agent');
    expect(await tool(["list"])).toBe("No open tasks.");
    expect((await tool(["list"], { all: "" })).split("\n").length).toBe(3);
    expect(await tool(["list"], { status: "done", kind: "deploy" })).toContain("t2 · done · deploy");

    expect(await tool(["link", "t1"], { agent: "research", remove: "" })).toContain("Unlinked. t1");
    expect((await tasks.get(1))!.agents.map((a) => a.branch)).toEqual(["orca/cache-1"]);
    await expect(tool(["nope"])).rejects.toThrow("usage: orca task");
  });

  test("T3: the /api/tasks routes list, make, change and link", async () => {
    const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
      const url = new URL(`http://x${path}`);
      const res = await handleTasks(new Request(url, { method }), url, body);
      return { status: res!.status, body: await res!.json() as Record<string, any> };
    };
    expect(await handleTasks(new Request("http://x/api/other"), new URL("http://x/api/other"), {})).toBeUndefined();
    const made = await call("POST", "/api/tasks", { title: "Ship the cache", repo: "r", kind: "code" });
    expect(made.body.task).toMatchObject({ id: 1, title: "Ship the cache", repo: "r", status: "pending", origin: "user", shown: "pending" });
    expect((await call("POST", "/api/tasks", { title: "" })).status).toBe(400);
    expect((await call("GET", "/api/tasks/t1")).body.task.title).toBe("Ship the cache");
    expect((await call("GET", "/api/tasks/99")).status).toBe(404);

    await db.workstreamId("r", "ship-cache");
    const linked = await call("POST", "/api/tasks/1/link", { agents: ["r/ship-cache"], prs: ["r#3"] });
    expect(linked.body.task.agents.map((a: { branch: string }) => a.branch)).toEqual(["ship-cache"]);
    expect(linked.body.task.prs).toEqual([{ repo: "r", number: 3, via: "link" }]); // not synced yet: no state

    expect((await call("POST", "/api/tasks/1", { status: "done" })).body.task).toMatchObject({ status: "done", shown: "checking delivery" });
    expect((await call("POST", "/api/tasks/1", { status: "in_progress", note: "more to do" })).body.task).toMatchObject({ status: "in_progress", note: "more to do" });
    expect((await call("GET", "/api/tasks")).body.tasks.length).toBe(1);
    expect((await call("GET", "/api/tasks?status=done")).body.tasks.length).toBe(0);
    expect((await call("GET", "/api/tasks?kind=art")).status).toBe(400);
    expect((await call("GET", "/api/tasks/agent?repo=r&branch=ship-cache")).body.tasks.map((t: { id: number }) => t.id)).toEqual([1]);

    // /reports: each linked worker's newest turns by workstream id, so an archived worker answers.
    // No prompt and no steps; a named agent is left out.
    const report = "## Outcome\nWhat: no cache.\nWhy: never built.\nHow: added one.";
    await db.startTurn({ repo: "r", branch: "ship-cache", runId: "run-rep-1", provider: "claude", instruction: `Ship the cache. ${"x".repeat(400)}`, prompt: "secret prompt", startedAt: 1 });
    await db.finishTurn("run-rep-1", { status: "done", response: report, structured: parseAgentOutcome(report), finishedAt: 2 });
    await db.archive("r", "ship-cache");
    await call("POST", "/api/tasks/1/link", { agents: ["chief"] });
    const reports = (await call("GET", "/api/tasks/t1/reports")).body.reports;
    expect(reports.map((r: { branch: string }) => r.branch)).toEqual(["ship-cache"]);
    // The start of the instruction rides along (cut to 300 characters), so the page can skip a fix run.
    expect(reports[0].turns).toEqual([{ startedAt: 1, finishedAt: 2, response: report, instruction: `Ship the cache. ${"x".repeat(284)}`, structured: expect.objectContaining({ summary: { what: "no cache.", why: "never built.", how: "added one." } }) }]);
    expect((await call("GET", "/api/tasks/99/reports")).status).toBe(404);
    expect((await call("POST", "/api/tasks/1/reports")).status).toBe(405);
  });

  test("T4: linkPrToTasks links a new PR to the workstream's task, and the link survives archiving", async () => {
    const added = await tool(["add"], { title: "Add cache" });
    expect(added).toContain('Added t1');
    await db.workstreamId("r", "feat-x");
    await tasks.linkWorkstream([1], "r", "feat-x", "agent:chief");
    expect((await tasks.get(1))!.prs).toEqual([]); // no PR yet

    // Orca opens the PR (autoPr), or the board first sees one on the branch (prSync): link it.
    await db.upsertPrStates([pr(11, "feat-x", "OPEN")]);
    await tasks.linkPrToTasks("r", "feat-x", 11, "orca:autopr");
    expect((await tasks.get(1))!.prs.map((p) => [p.number, p.via])).toEqual([[11, "link"]]);
    expect((await tasks.forAgent("r", "feat-x")).prs.map((p) => [p.number, p.via])).toEqual([[11, "link"]]);

    // The PR merges and the workstream archives: the live branch-join is gone, the explicit link stays.
    await db.upsertPrStates([pr(11, "feat-x", "MERGED", { mergedAt: Date.now() })]);
    await db.archive("r", "feat-x");
    expect((await tasks.get(1))!.shown).toBe("done");

    // Seeing the same PR again (a later sync) adds no duplicate.
    await tasks.linkPrToTasks("r", "feat-x", 11, "orca:autopr");
    expect((await tasks.get(1))!.prs.length).toBe(1);

    // A branch nothing is linked to: a no-op, not an error.
    await tasks.linkPrToTasks("r", "no-such-branch", 99, "orca:autopr");
  });

  test("T5: sweepPrLinks catches up a task whose workstream's PR was never linked, once", async () => {
    await tool(["add"], { title: "Fix login" });
    await db.workstreamId("r", "feat-y");
    await tasks.linkWorkstream([1], "r", "feat-y", "agent:chief");
    await db.upsertPrStates([pr(12, "feat-y", "MERGED", { mergedAt: Date.now() })]);
    await db.archive("r", "feat-y"); // archived before the fix ever ran: the bug this covers
    expect((await tasks.get(1))!.prs).toEqual([]); // the live branch-join can no longer see it

    expect(await tasks.sweepPrLinks("orca:sweep")).toBe(1);
    expect((await tasks.get(1))!.prs.map((p) => [p.number, p.via])).toEqual([[12, "link"]]);
    expect((await tasks.get(1))!.shown).toBe("done");
    expect((await tasks.forAgent("r", "feat-y")).prs.map((p) => [p.number, p.via])).toEqual([[12, "link"]]);

    // A rerun finds nothing left to link.
    expect(await tasks.sweepPrLinks("orca:sweep")).toBe(0);
  });

  test("T6: the default list, and a status filter, match the shown state, not the stored status", async () => {
    // Stored in_progress, but its PR merged: it really is done, so the open (default) list hides it.
    const merged = await tasks.create({ title: "Add cache", repo: "r" });
    await db.workstreamId("r", "feat-cache");
    await tasks.linkWorkstream([merged.id], "r", "feat-cache", "agent:chief");
    await db.upsertPrStates([pr(20, "feat-cache", "MERGED", { mergedAt: Date.now() })]);
    expect((await tasks.get(merged.id))!).toMatchObject({ status: "in_progress", shown: "done" });

    // Stored done, but its linked PR is still open: it still awaits delivery, so it stays in the open list.
    const awaiting = await tasks.create({ title: "Ship login", repo: "r" });
    await db.workstreamId("r", "feat-login");
    await tasks.linkWorkstream([awaiting.id], "r", "feat-login", "agent:chief");
    await db.upsertPrStates([pr(21, "feat-login", "OPEN")]);
    await tasks.update(awaiting.id, { status: "done" });
    expect((await tasks.get(awaiting.id))!).toMatchObject({ status: "done", shown: "awaiting delivery" });

    // Stored done with a report AND an open linked PR: the open PR still wins, even with a report.
    const reported = await tasks.create({ title: "Fix the flake", repo: "r" });
    await db.workstreamId("r", "feat-flake");
    await tasks.linkWorkstream([reported.id], "r", "feat-flake", "agent:chief");
    await db.upsertPrStates([pr(22, "feat-flake", "OPEN")]);
    await tasks.update(reported.id, { status: "done", report: "Report /home/orca/research/flake.md" });
    expect((await tasks.get(reported.id))!).toMatchObject({ status: "done", shown: "awaiting delivery" });

    // Stored done, its only linked PR closed with no merge and no report: closed without delivery.
    // This is finished work too, so the open (default) list must hide it just like "done".
    const abandoned = await tasks.create({ title: "Drop the old cache", repo: "r" });
    await tasks.link(abandoned.id, { prs: ["r#23"], by: "user" });
    await db.upsertPrStates([pr(23, "feat-drop-cache", "CLOSED")]);
    await tasks.update(abandoned.id, { status: "done" });
    expect((await tasks.get(abandoned.id))!).toMatchObject({ status: "done", shown: "closed without delivery" });

    const open = (await tasks.list({})).map((t) => t.id);
    expect(open).toContain(awaiting.id); // shown "awaiting delivery": still open work
    expect(open).toContain(reported.id); // a report does not deliver while its PR is open
    expect(open).not.toContain(merged.id); // shown "done": no longer open work
    expect(open).not.toContain(abandoned.id); // shown "closed without delivery": no longer open work either

    const done = (await tasks.list({ status: "done" })).map((t) => t.id);
    expect(done).toContain(merged.id); // shown "done", even though stored status is in_progress
    expect(done).not.toContain(awaiting.id); // stored "done", but shown "awaiting delivery": not really done
    expect(done).not.toContain(reported.id); // stored "done" with a report, but its PR is still open
    expect(done).not.toContain(abandoned.id); // shown "closed without delivery", not "done"

    const all = (await tasks.list({ all: true })).map((t) => t.id);
    expect(all).toEqual(expect.arrayContaining([merged.id, awaiting.id, abandoned.id]));
  });

  test("T7: orca task link --pr refuses a second PR and names the new-task path; --force links it", async () => {
    await tool(["add"], { title: "Add cache", repo: "r" });
    await db.upsertPrStates([pr(11, "feat-a", "MERGED", { mergedAt: Date.now() }), pr(12, "feat-b", "OPEN"), pr(13, "feat-c", "CLOSED")]);
    // Two new PRs at once: refused, even on a task with none.
    await expect(tool(["link", "t1"], { pr: ["r#11", "r#12"] })).rejects.toThrow("refused: one PR per task, and r#11, r#12 are 2 PRs");
    expect(await tool(["link", "t1"], { pr: "r#11" })).toContain("1 PR.");
    // Linking the same PR again is not a second PR.
    expect(await tool(["link", "t1"], { pr: "r#11" })).toContain("1 PR.");
    await expect(tool(["link", "t1"], { pr: "r#12" })).rejects.toThrow("refused: t1 already has PR r#11 (merged). One PR per task: make a new task for r#12 (orca task add");
    expect((await tasks.get(1))!.prs.map((p) => p.number)).toEqual([11]);
    // --force is the takeover; as a switch before the id it still finds the id.
    expect(await tool(["link"], { pr: "r#12", force: "t1" })).toContain("2 PRs.");
    // The API refuses too (400), and takes force.
    const call = async (body: Record<string, unknown>) => {
      const url = new URL("http://x/api/tasks/2/link");
      const res = await handleTasks(new Request(url, { method: "POST" }), url, body);
      return { status: res!.status, body: await res!.json() as Record<string, any> };
    };
    await tool(["add"], { title: "Fix login", repo: "r" });
    await tool(["link", "t2"], { pr: "r#12" });
    // A closed PR does not hold the task: a replacement PR links.
    await tool(["add"], { title: "Fix flake", repo: "r" });
    await tool(["link", "t3"], { pr: "r#13" });
    expect(await tool(["link", "t3"], { pr: "r#11" })).toContain("2 PRs.");
    expect((await call({ prs: ["r#11"] })).status).toBe(400);
    expect((await call({ prs: ["r#11"], force: true })).body.task.prs.map((p: { number: number }) => p.number)).toEqual([12, 11]);
  });

  test("T8: a second PR on a worker's branch gets its own task, once; old multi-PR tasks still read", async () => {
    const first = await tasks.create({ title: "Add cache", repo: "r", owner: "chief", kind: "code", source: { messageIds: [41] } });
    await db.workstreamId("r", "feat-x");
    await tasks.linkWorkstream([first.id], "r", "feat-x", "agent:chief");
    await db.upsertPrStates([pr(11, "feat-x", "MERGED", { mergedAt: Date.now() })]);
    expect(await tasks.linkPrToTasks("r", "feat-x", 11, "orca:autopr")).toEqual({ linked: [first.id] });

    // The branch opens a second PR: Orca makes a new task for it and links the PR there.
    await db.upsertPrStates([pr(12, "feat-x", "OPEN", { title: "Cache: evict on write" })]);
    const placed = await tasks.linkPrToTasks("r", "feat-x", 12, "orca:pr-sync");
    expect(placed.split).toEqual({ id: placed.linked[0]!, from: first.id });
    const made = (await tasks.get(placed.split!.id))!;
    expect(made).toMatchObject({ title: "Cache: evict on write", kind: "code", repo: "r", owner: "chief", status: "in_progress", origin: "agent" });
    expect(made.text).toBe(`Split from t${first.id} "Add cache": one PR per task, so r#12 has its own task.`);
    expect(made.source?.messageIds).toEqual([41]);
    expect(made.prs.map((p) => p.number)).toEqual([12]);
    // The first task keeps only its own PR: the branch join leaves out a PR another task links.
    expect((await tasks.get(first.id))!.prs.map((p) => p.number)).toEqual([11]);

    // The other path sees the same PR (autoPr after prSync): no second split.
    expect(await tasks.linkPrToTasks("r", "feat-x", 12, "orca:autopr")).toEqual({ linked: [] });
    expect((await tasks.list({ all: true })).length).toBe(2);

    // An old multi-PR task (two explicit links from before the rule) still reads both PRs.
    const old = await tasks.create({ title: "Old work", repo: "r" });
    await tasks.link(old.id, { prs: ["r#21", "r#22"], force: true, by: "user" });
    expect((await tasks.get(old.id))!.prs.map((p) => p.number)).toEqual([21, 22]);
  });

  test("T9: the startup sweep keeps one PR per task too, and a rerun adds nothing", async () => {
    const first = await tasks.create({ title: "Fix login", repo: "r" });
    await db.workstreamId("r", "feat-y");
    await tasks.linkWorkstream([first.id], "r", "feat-y", "agent:chief");
    await tasks.link(first.id, { prs: ["r#30"], by: "user" });
    await db.upsertPrStates([pr(30, "other", "MERGED", { mergedAt: Date.now() }), pr(31, "feat-y", "OPEN")]);
    await db.archive("r", "feat-y");
    expect(await tasks.sweepPrLinks("orca:sweep")).toBe(1); // the new task
    const all = await tasks.list({ all: true });
    expect(all.map((t) => [t.title, t.prs.map((p) => p.number)])).toEqual(expect.arrayContaining([["Fix login", [30]], ["PR 31", [31]]]));
    expect(await tasks.sweepPrLinks("orca:sweep")).toBe(0);
    expect((await tasks.list({ all: true })).length).toBe(2);
  });

  test("T10: a second agent on a task is allowed, and the verb answer says so", async () => {
    const t = await tasks.create({ title: "Add cache", repo: "r" });
    await db.workstreamId("r", "feat-a");
    await db.workstreamId("r", "feat-b");
    expect(await tasks.linkWorkstream([t.id], "r", "feat-a", "agent:chief")).toBe("");
    expect(await tasks.linkWorkstream([t.id], "r", "feat-b", "agent:chief")).toBe(` Note: t${t.id} now has 2 agents (also r/feat-a); the aim is one agent per task.`);
    expect((await tasks.get(t.id))!.agents.length).toBe(2);
    expect(await tool(["link", `t${t.id}`], { agent: "research" })).toContain(`Note: t${t.id} has 3 agents; the aim is one agent per task.`);
    // An archived agent does not count.
    const u = await tasks.create({ title: "Fix login", repo: "r" });
    await db.workstreamId("r", "feat-d");
    await tasks.linkWorkstream([u.id], "r", "feat-d", "agent:chief");
    await db.archive("r", "feat-d");
    await db.workstreamId("r", "feat-c");
    expect(await tasks.linkWorkstream([u.id], "r", "feat-c", "agent:chief")).toBe("");
  });
});
