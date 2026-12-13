// Errands (shared/errands.ts, docs/design/task-first.md phase 3): a task's agent session with no repo,
// branch or PR. `orca spawn` with no --repo starts one in its own directory under the state dir; `orca
// send --task` resumes the same conversation (queued behind a run in flight); the board and the task
// API list it with its chat; `orca task assign --new` starts one from the task's text; its report
// reaches the chief like a worker's, with no PR and no push. Same harness as tasksSpawn.test.ts: real
// Postgres, a fake `claude` on PATH, a scratch repo (which must stay untouched).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as agent from "../server/agent";
import * as git from "../server/git";
import * as orchestrator from "../server/orchestrator";
import * as errands from "../server/errands";
import * as tasks from "../server/tasks";
import type { OrcaConfig } from "../server/config";
import { ERRAND_REPO, errandBriefFromTask, errandRefusal, errandTaskId } from "../shared/errands";
import { taskAgentChat, taskLine } from "../shared/tasks";
import { ORCHESTRATOR_BRANCH, ORCHESTRATOR_REPO } from "../web/src/workstream";
import { installFakeGh, makeScratchRepo, setPrListFixture } from "./helpers";
import { freshSchema, type TestDb } from "./pg";

let state: string, shim: string, repo: string, worktrees: string, hold: string, argvLog: string;
let pg: TestDb;
let prev: Record<string, string | undefined> = {};

const cfg = (): OrcaConfig => ({
  repos: [{ name: "r", repoPath: repo, worktreeRoot: worktrees, baseBranch: "main", previewServices: [], providers: ["claude"] }],
  portRange: [30000, 40000], staleHours: 24,
});

beforeEach(async () => {
  prev = Object.fromEntries(["ORCA_STATE_DIR", "ORCA_DATABASE_URL", "PATH"].map((k) => [k, process.env[k]]));
  [state, shim, worktrees] = await Promise.all(["state", "claude", "wt"].map(async (n) => realpathSync(await mkdtemp(join(tmpdir(), `orca-errand-${n}-`))))) as [string, string, string];
  repo = await makeScratchRepo();
  hold = join(shim, "hold");
  argvLog = join(shim, "argv.log");
  process.env.ORCA_STATE_DIR = state;
  process.env.PATH = `${shim}:${prev.PATH}`;
  await installFakeGh();
  await setPrListFixture([]);
  // Logs the session flags and the cwd of every run; waits while the hold file exists.
  await writeFile(join(shim, "claude"), `#!/bin/sh
for a in "$@"; do case "$a" in --resume|--session-id) echo "$a $(pwd)" >> "${argvLog}";; esac; done
while [ -f "${hold}" ]; do sleep 0.05; done
printf '{"type":"result","subtype":"success","result":"## Outcome\\\\nFound it.","is_error":false}'
`);
  await chmod(join(shim, "claude"), 0o755);
  pg = await freshSchema("errand");
  process.env.ORCA_DATABASE_URL = pg.url;
  await db.close();
});
afterEach(async () => {
  await rm(hold, { force: true });
  await idle();
  agent.onRunFinished(undefined);
  agent.onQueuedMessage(async () => {});
  await agent.flushHistory();
  await db.close();
  await pg.drop();
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const d of [state, shim, repo, worktrees]) await rm(d, { recursive: true, force: true });
});

const errandRunning = () => [1, 2, 3].some((id) => agent.isRunning(errands.dir(id))) || agent.isRunning(orchestrator.dir());
async function idle(): Promise<void> {
  for (let i = 0; i < 400 && errandRunning(); i++) await new Promise((r) => setTimeout(r, 25));
  await agent.afterRunsSettled();
}
const brief = { title: "Find the cause", model: "claude-sonnet-5", objective: "Find why the deploy is slow", output: "A report", boundaries: "Read only" };
const turnsOf = (id: number) => db.turns(ERRAND_REPO, `t${id}`);

test("E1: pure rules: the branch is the task id, a code task gets no errand, a brief comes from the task", () => {
  expect(errandTaskId("t12")).toBe(12);
  expect(errandTaskId("feat-t12")).toBeUndefined();
  expect(errandTaskId(undefined)).toBeUndefined();
  expect(errandRefusal({ id: 3, kind: "code", status: "pending" })).toContain("t3 is a code task");
  expect(errandRefusal({ id: 3, kind: "research", status: "done" })).toContain("t3 is done");
  expect(errandRefusal({ id: 3, kind: "ops", status: "in_progress" })).toBeUndefined();
  const b = errandBriefFromTask({ id: 4, title: "Check the deploy", text: "", kind: "deploy" });
  expect(b.objective).toBe("Check the deploy");
  expect(b.output).toContain("deploy");
  expect(b.boundaries).toContain("no branch, no PR");
  expect(taskAgentChat({ repo: ERRAND_REPO, branch: "t4" })).toBe("/api/turns?repo=%40errand&branch=t4");
});

test("E2: spawn --task with no --repo starts an errand in its own directory: no worktree, linked to the task, on the board", async () => {
  const t = await tasks.create({ title: "Deploy is slow", kind: "research" });
  const out = await orchestrator.tool(cfg(), "spawn", { ...brief, task: `t${t.id}` });
  expect(out).toContain(`Spawned errand ${ERRAND_REPO}/t${t.id} "Find the cause" for t${t.id}`);
  expect(out).toContain(`orca send --task t${t.id}`);
  await idle();
  const cwd = errands.dir(t.id);
  expect(cwd).toBe(join(state, "errands", `t${t.id}`));
  expect(existsSync(cwd)).toBe(true);
  expect((await readFile(argvLog, "utf8")).trim()).toBe(`--session-id ${cwd}`);
  // No worktree, no branch in the repo.
  expect(await git.listWorktrees(repo, worktrees)).toEqual([]);
  expect(Object.keys(await db.enrichment("r"))).toEqual([]);
  // The turn is the errand's conversation.
  const turns = await turnsOf(t.id);
  expect(turns).toHaveLength(1);
  expect(turns[0]!.response).toContain("Found it.");
  expect(turns[0]!.prompt).toContain("no repo, branch or PR");
  // The task lists it as an agent with its chat; the text names it as an errand.
  const view = (await tasks.get(t.id))!;
  expect(view.status).toBe("in_progress");
  expect(view.agents.map((a) => [a.repo, a.branch, a.chat])).toEqual([[ERRAND_REPO, `t${t.id}`, `/api/turns?repo=%40errand&branch=t${t.id}`]]);
  expect(view.prs).toEqual([]);
  expect(taskLine(view)).toContain(`agents: errand t${t.id}`);
  // The board lists it, with no PR.
  const board = await orchestrator.tool(cfg(), "board", {});
  expect(board).toContain(`${ERRAND_REPO}/t${t.id} "Find the cause" | no PR | agent:done`);
  // One errand per task: a second spawn is refused and says how to continue.
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, task: `t${t.id}` })).rejects.toThrow(`orca send --task t${t.id}`);
});

test("E3: spawn --kind with no --task makes the task; no repo, task or kind keeps the old refusal; a code task is refused", async () => {
  await expect(orchestrator.tool(cfg(), "spawn", brief)).rejects.toThrow("--repo must be one of: r");
  const code = await tasks.create({ title: "Add cache" });
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, task: `t${code.id}` })).rejects.toThrow("is a code task");
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, kind: "code" })).rejects.toThrow("a code task needs a repo");
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, kind: "ops", on: "elsewhere" })).rejects.toThrow("leave out --on");
  expect(await tasks.list({ all: true })).toHaveLength(1); // nothing made by a refused spawn

  const out = await orchestrator.tool(cfg(), "spawn", { ...brief, kind: "ops" });
  expect(out).toContain("(new task)");
  const made = (await tasks.list({ kind: "ops" }))[0]!;
  expect(made).toMatchObject({ title: "Find the cause", kind: "ops", owner: "chief", status: "in_progress" });
  expect(made.repo).toBeUndefined();
  expect(made.agents.map((a) => a.repo)).toEqual([ERRAND_REPO]);
  await idle();
});

test("E4: send --task resumes the same session; a send while it runs queues and goes when the run ends", async () => {
  agent.onQueuedMessage((m) => errands.launchQueued(cfg(), m));
  const t = await tasks.create({ title: "Review the plan", kind: "review" });
  await orchestrator.tool(cfg(), "spawn", { ...brief, task: `t${t.id}` });
  await idle();
  const session = (await errands.live(t.id))!.sessionId as string;
  expect(session).toBeTruthy();

  const sent = await orchestrator.tool(cfg(), "send", { task: `t${t.id}`, _: ["Also check the rollback."] });
  expect(sent).toContain(`Sent to t${t.id}'s errand`);
  await idle();
  const turns = await turnsOf(t.id);
  expect(turns.map((x) => x.instruction)).toEqual([expect.stringContaining("Find why the deploy is slow"), "Also check the rollback."]);
  const log = (await readFile(argvLog, "utf8")).trim().split("\n");
  expect(log[1]).toBe(`--resume ${errands.dir(t.id)}`);

  // While a run is in flight the message queues, and the queue sends it after.
  await writeFile(hold, "");
  await orchestrator.tool(cfg(), "send", { task: `t${t.id}`, _: ["First."] });
  const queued = await orchestrator.tool(cfg(), "send", { task: `t${t.id}`, _: ["Second."] });
  expect(queued).toContain("Queued as message #");
  expect(await orchestrator.tool(cfg(), "queue", { task: `t${t.id}` })).toContain("Second.");
  await rm(hold);
  for (let i = 0; i < 400 && (await turnsOf(t.id)).length < 4; i++) await new Promise((r) => setTimeout(r, 25));
  await idle();
  expect((await turnsOf(t.id)).map((x) => x.instruction).slice(2)).toEqual(["First.", "Second."]);

  // A task with no errand, two tasks, or an unknown one: refused before anything is sent.
  const other = await tasks.create({ title: "Other", kind: "ops" });
  await expect(orchestrator.tool(cfg(), "send", { task: `t${other.id}`, _: ["x"] })).rejects.toThrow("has no errand session");
  await expect(orchestrator.tool(cfg(), "send", { task: [`t${t.id}`, `t${other.id}`], _: ["x"] })).rejects.toThrow("ONE task");
  await expect(orchestrator.tool(cfg(), "send", { task: "t99", _: ["x"] })).rejects.toThrow("no task t99");
});

test("E5: task assign --new starts an errand from the task's text and sets the owner", async () => {
  const t = await tasks.create({ title: "Check prod", text: "Check that the deploy of #12 is healthy", kind: "deploy" });
  const out = await orchestrator.tool(cfg(), "task", { _: ["assign", `t${t.id}`], new: "" });
  expect(out).toContain(`Assigned t${t.id} "Check prod" to a new errand ${ERRAND_REPO}/t${t.id} on claude-opus-5-5`);
  await idle();
  const view = (await tasks.get(t.id))!;
  expect(view.owner).toBe("chief");
  expect(view.agents.map((a) => a.branch)).toEqual([`t${t.id}`]);
  const [turn] = await turnsOf(t.id);
  expect(turn!.instruction).toContain("Check that the deploy of #12 is healthy");
  expect(turn!.instruction).toContain("## Boundaries");
  // `assign --new t<id>` (the id as the switch's value) works too; a code task is refused.
  const code = await tasks.create({ title: "Add cache" });
  await expect(orchestrator.tool(cfg(), "task", { _: ["assign"], new: `t${code.id}` })).rejects.toThrow("is a code task");
  expect((await tasks.get(code.id))!.owner).toBeUndefined();
});

test("E6: the errand's report reaches the chief like a worker's, with no PR and no push", async () => {
  agent.onRunFinished((run) => orchestrator.onRunFinished(cfg(), run));
  const t = await tasks.create({ title: "Research caching", kind: "research" });
  await orchestrator.tool(cfg(), "spawn", { ...brief, task: `t${t.id}` });
  let wake: Awaited<ReturnType<typeof db.turns>>[number] | undefined;
  for (let i = 0; i < 400 && !wake?.finishedAt; i++) {
    wake = (await db.turns(ORCHESTRATOR_REPO, ORCHESTRATOR_BRANCH))[0];
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(wake!.instruction).toContain(`[worker finished] ${ERRAND_REPO}/t${t.id} "Find the cause" — done`);
  expect(wake!.instruction).toContain("Found it.");
  expect(wake!.instruction).not.toContain("Orca opened PR");
  expect(wake!.instruction).not.toContain("not pushed");
  await idle();
});

test("E7: an errand spawned in a user wake links its new task to the message and its brief carries the user's words", async () => {
  const ask = "why is the deploy so slow? look into it";
  const id = (await db.queueMessage({ repo: ORCHESTRATOR_REPO, branch: ORCHESTRATOR_BRANCH, worktreePath: "", instruction: ask, attachments: [] })).id;
  await db.patchEnrichment(ORCHESTRATOR_REPO, ORCHESTRATOR_BRANCH, { handling: { runId: "wake-e7", instance: db.instanceName(), messages: [ask], ids: [id] } });
  const out = await orchestrator.tool(cfg(), "spawn", { ...brief, kind: "research" });
  expect(out).toContain(`(new task from the user's message #${id})`);
  const made = (await tasks.list({ kind: "research" }))[0]!;
  expect(made.text).toBe("Find why the deploy is slow");
  expect(made.source).toMatchObject({ messageIds: [id], wakeRunId: "wake-e7" });
  await idle();
  const [turn] = await turnsOf(made.id);
  expect(turn!.instruction).toContain(`## The user's words`);
  expect(turn!.instruction).toContain(`> ${ask}`);

  // task assign --new on a task with a source hands the errand the same words.
  const t = await tasks.create({ title: "Check prod", text: "Check the deploy", kind: "deploy", source: { messageIds: [id] } });
  await orchestrator.tool(cfg(), "task", { _: ["assign", `t${t.id}`], new: "" });
  await idle();
  const [assigned] = await turnsOf(t.id);
  expect(assigned!.instruction).toContain(`> ${ask}`);
});
