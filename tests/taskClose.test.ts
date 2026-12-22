// Close a task (server/taskClose.ts): the user's Close closes the task's open PRs on GitHub (the gh
// calls are the injected `io`, recorded here), archives its open cards and marks it closed; a linked
// PR closed unmerged on GitHub closes its task; a merged PR still gives done. The closed mark is a
// hidden line in task.text (shared/tasks.ts `closedMark`), read into the one shown state.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as tasks from "../server/tasks";
import { closeTask, closeTasksForPr, type CloseIo } from "../server/taskClose";
import type { OrcaConfig } from "../server/config";
import { closedMark, closesOnPrClosed, taskShownState, type TaskView } from "../shared/tasks";
import { withSource, splitSource } from "../shared/taskSource";
import { prEvents } from "../shared/prState";
import { taskClosePlan } from "../web/src/lib/taskView";
import { freshSchema, type TestDb } from "./pg";

const cfg = { repos: [{ name: "r", repoPath: "/nope", worktreeRoot: "/nope", baseBranch: "main", previewServices: [] }] } as unknown as OrcaConfig;

describe("pure rules", () => {
  test("the closed mark rides after the source marker and reads back", () => {
    const stored = closedMark.with(withSource("Fix it", { messageIds: [4] }), true);
    expect(stored.endsWith("<!-- orca:closed -->")).toBe(true);
    const c = closedMark.split(stored);
    expect(c.closed).toBe(true);
    expect(splitSource(c.stored)).toEqual({ text: "Fix it", source: { messageIds: [4] } });
    expect(closedMark.with(stored, false)).toBe(withSource("Fix it", { messageIds: [4] }));
    expect(closedMark.split("Fix it")).toEqual({ stored: "Fix it", closed: false });
  });

  test("a closed task shows done with a merged PR or a report, else closed without delivery", () => {
    const closed = { status: "done" as const, closed: true };
    expect(taskShownState(closed, [])).toBe("closed without delivery");
    expect(taskShownState(closed, [{ state: "OPEN" }])).toBe("closed without delivery");
    expect(taskShownState(closed, [{ state: "CLOSED" }, { state: "MERGED" }])).toBe("done");
    expect(taskShownState({ ...closed, report: "Findings" }, [])).toBe("done");
    expect(taskShownState({ status: "done" as const }, [])).toBe("done"); // done --no-pr is not closed
  });

  test("a PR closed unmerged closes a task only when no linked PR is open, merged or not synced", () => {
    const t = (prs: { state?: string }[], o: Partial<TaskView> = {}) => ({ status: "in_progress" as const, prs: prs.map((p, i) => ({ repo: "r", number: i, via: "link" as const, ...p })), ...o });
    expect(closesOnPrClosed(t([{ state: "CLOSED" }]))).toBe(true);
    expect(closesOnPrClosed(t([{ state: "CLOSED" }, { state: "OPEN" }]))).toBe(false);
    expect(closesOnPrClosed(t([{ state: "CLOSED" }, { state: "MERGED" }]))).toBe(false);
    expect(closesOnPrClosed(t([{ state: "CLOSED" }, {}]))).toBe(false);
    expect(closesOnPrClosed(t([{ state: "CLOSED" }], { closed: true }))).toBe(false);
    expect(closesOnPrClosed(t([{ state: "CLOSED" }], { status: "done" }))).toBe(false);
  });

  test("prEvents: closed once, only for a PR seen open; a merge stays merged", () => {
    const now = Date.now();
    const open = { number: 1, state: "OPEN" };
    expect(prEvents(open, { number: 1, state: "CLOSED" }, now)).toEqual(["closed"]);
    expect(prEvents(undefined, { number: 1, state: "CLOSED" }, now)).toEqual([]);
    expect(prEvents({ number: 1, state: "CLOSED" }, { number: 1, state: "CLOSED" }, now)).toEqual([]);
    expect(prEvents(open, { number: 1, state: "MERGED", mergedAt: now }, now)).toEqual(["merged"]);
  });

  test("taskClosePlan: the open PRs, the live worker cards, the state after", () => {
    const a = (repo: string, archived = false) => ({ workstreamId: 1, repo, branch: "b", archived, linkedAt: 0, linkedBy: "user" });
    const plan = taskClosePlan({ shown: "in progress", prs: [{ repo: "r", number: 1, state: "OPEN", via: "link" }, { repo: "r", number: 2, state: "CLOSED", via: "link" }], agents: [a("r"), a("r", true), a("@orca"), a("@errand")] });
    expect([plan.canClose, plan.prs.map((p) => p.number), plan.cards.length, plan.after]).toEqual([true, [1], 1, "closed without delivery"]);
    expect(taskClosePlan({ shown: "done", prs: [], agents: [] }).canClose).toBe(false);
    expect(taskClosePlan({ shown: "closed without delivery", closed: true, prs: [], agents: [] }).canClose).toBe(false);
    expect(taskClosePlan({ shown: "awaiting delivery", prs: [{ repo: "r", number: 1, state: "MERGED", via: "link" }], agents: [] }).after).toBe("done");
  });
});

describe("closing against Postgres", () => {
  let pg: TestDb;
  let stateDir: string;
  let prev: Record<string, string | undefined> = {};
  beforeEach(async () => {
    prev = { ORCA_DATABASE_URL: process.env.ORCA_DATABASE_URL, ORCA_STATE_DIR: process.env.ORCA_STATE_DIR };
    stateDir = await mkdtemp(join(tmpdir(), "orca-task-close-"));
    process.env.ORCA_STATE_DIR = stateDir;
    pg = await freshSchema("task_close");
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
  /** The gh calls and archives, recorded: no GitHub, no worktree. */
  const fakeIo = (fail?: number) => {
    const calls: string[] = [];
    const io: CloseIo = {
      closePr: async (repo, n, comment) => { if (n === fail) throw new Error("HTTP 403"); calls.push(`close ${repo.name}#${n}: ${comment}`); },
      archive: async (_cfg, repo, branch) => { calls.push(`archive ${repo.name}/${branch}`); },
    };
    return { io, calls };
  };
  const taskOn = async (title: string, branch: string) => {
    const t = await tasks.create({ title, repo: "r", status: "in_progress" });
    await db.workstreamId("r", branch);
    await tasks.linkWorkstream([t.id], "r", branch, "agent:chief");
    return t.id;
  };

  test("TC1: Close closes every open PR on GitHub with a comment, archives the card, and closes the task", async () => {
    const id = await taskOn("Add cache", "feat-a");
    await db.upsertPrStates([pr(5, "feat-a", "OPEN"), pr(7, "other", "OPEN"), pr(8, "old", "CLOSED", { closedAt: Date.now() })]);
    await tasks.link(id, { prs: ["r#7", "r#8"], force: true, by: "user" });
    const { io, calls } = fakeIo();
    const r = await closeTask(cfg, id, { closePrs: true }, io);
    // The explicit links first, then the branch's PR; a closed PR is left alone; then the card.
    expect(calls).toEqual([
      'close r#7: Closed by Orca: the task t1 "Add cache" was closed.',
      'close r#5: Closed by Orca: the task t1 "Add cache" was closed.',
      "archive r/feat-a",
    ]);
    expect(r.closedPrs).toEqual(["r#7", "r#5"]);
    expect([r.task.status, r.task.closed, r.task.shown, r.task.text]).toEqual(["done", true, "closed without delivery", ""]);
    // Reopen clears the mark.
    const back = await tasks.update(id, { status: "in_progress" });
    expect([back.closed, back.shown]).toEqual([undefined, "in progress"]);
  });

  test("TC2: a PR that does not close stops the close before the task changes", async () => {
    const id = await taskOn("Fix login", "feat-b");
    await db.upsertPrStates([pr(6, "feat-b", "OPEN")]);
    const { io, calls } = fakeIo(6);
    await expect(closeTask(cfg, id, { closePrs: true }, io)).rejects.toThrow("PR r#6 did not close: HTTP 403");
    expect(calls).toEqual([]);
    expect((await tasks.get(id))!.status).toBe("in_progress");
  });

  test("TC3: a linked PR closed unmerged on GitHub closes its task; a task with another open PR stays", async () => {
    const id = await taskOn("Try a cache", "feat-c");
    const other = await taskOn("Two PRs", "feat-d");
    await db.upsertPrStates([pr(9, "feat-c", "CLOSED", { closedAt: Date.now() }), pr(10, "feat-d", "CLOSED", { closedAt: Date.now() }), pr(11, "feat-e", "OPEN")]);
    await tasks.link(other, { prs: ["r#11"], force: true, by: "user" });
    const { io, calls } = fakeIo();
    expect(await closeTasksForPr(cfg, "r", { number: 9, branch: "feat-c" }, io)).toEqual([id]);
    expect(await closeTasksForPr(cfg, "r", { number: 10, branch: "feat-d" }, io)).toEqual([]);
    expect(calls).toEqual(["archive r/feat-c"]); // no gh call: the PR is already closed
    expect((await tasks.get(id))!.shown).toBe("closed without delivery");
    expect((await tasks.get(other))!.shown).toBe("in progress");
    // A second close event is a no-op.
    expect(await closeTasksForPr(cfg, "r", { number: 9, branch: "feat-c" }, io)).toEqual([]);
  });

  test("TC4: a merged PR still gives done; a close event does not touch it, and a user Close keeps done", async () => {
    const id = await taskOn("Ship it", "feat-f");
    await db.upsertPrStates([pr(12, "feat-f", "MERGED", { mergedAt: Date.now() })]);
    expect((await tasks.get(id))!.shown).toBe("done");
    const { io, calls } = fakeIo();
    expect(await closeTasksForPr(cfg, "r", { number: 12, branch: "feat-f" }, io)).toEqual([]);
    const r = await closeTask(cfg, id, { closePrs: true }, io);
    expect(calls).toEqual(["archive r/feat-f"]);
    expect([r.task.closed, r.task.shown]).toEqual([true, "done"]);
  });
});
