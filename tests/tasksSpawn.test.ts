// `orca spawn` and `orca send` with tasks (docs/design/task-first.md §10): a spawn with no --task makes
// a task for its worker; --task links the worker to existing tasks and starts them; an unknown task
// stops the spawn before anything launches. TS3–TS6 (§13): a task made in a wake that a user message
// started links to that message, and a spawn's brief carries the user's own words. TS7: a message
// steered into the running wake (shared/yield.ts `steer`) counts as that wake's own user message too.
// Same harness as orchestrator.test.ts: a real git scratch repo, a fake `claude` on PATH, real
// Postgres and the fake `gh`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as agent from "../server/agent";
import * as git from "../server/git";
import * as orchestrator from "../server/orchestrator";
import * as tasks from "../server/tasks";
import * as transcript from "../server/transcript";
import { taskTool } from "../server/taskTool";
import type { TaskView } from "../shared/tasks";
import type { OrcaConfig } from "../server/config";
import { steerStep } from "../shared/yield";
import { ORCHESTRATOR_BRANCH, ORCHESTRATOR_REPO, WORKER_EVENT_MARKER } from "../web/src/workstream";
import { installFakeGh, makeScratchRepo, setPrListFixture } from "./helpers";
import { freshSchema, type TestDb } from "./pg";

let state: string, shim: string, repo: string, worktrees: string;
let pg: TestDb;
let prev: Record<string, string | undefined> = {};

const cfg = (): OrcaConfig => ({
  repos: [{ name: "r", repoPath: repo, worktreeRoot: worktrees, baseBranch: "main", previewServices: [], providers: ["claude"] }],
  portRange: [30000, 40000], staleHours: 24,
});

beforeEach(async () => {
  prev = Object.fromEntries(["ORCA_STATE_DIR", "ORCA_DATABASE_URL", "PATH"].map((k) => [k, process.env[k]]));
  [state, shim, worktrees] = await Promise.all(["state", "claude", "wt"].map(async (n) => realpathSync(await mkdtemp(join(tmpdir(), `orca-task-${n}-`))))) as [string, string, string];
  repo = await makeScratchRepo();
  process.env.ORCA_STATE_DIR = state;
  process.env.PATH = `${shim}:${prev.PATH}`;
  await installFakeGh();
  await setPrListFixture([]);
  await writeFile(join(shim, "claude"), `#!/bin/sh
printf '{"type":"result","subtype":"success","result":"## Outcome\\\\nDone.","is_error":false}'
`);
  await chmod(join(shim, "claude"), 0o755);
  pg = await freshSchema("taskspawn");
  process.env.ORCA_DATABASE_URL = pg.url;
  await db.close();
});
afterEach(async () => {
  for (let i = 0; i < 200 && (await anyRunning()); i++) await new Promise((r) => setTimeout(r, 25));
  await agent.afterRunsSettled();
  await agent.flushHistory();
  await db.close();
  await pg.drop();
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const d of [state, shim, repo, worktrees]) await rm(d, { recursive: true, force: true });
});

const anyRunning = async () => existsSync(repo) ? (await git.listWorktrees(repo, worktrees)).some((w) => agent.isRunning(w.worktreePath)) : false;
async function idle(): Promise<void> {
  for (let i = 0; i < 400 && (await anyRunning()); i++) await new Promise((r) => setTimeout(r, 25));
  await agent.afterRunsSettled();
}
const brief = { repo: "r", title: "Add cache", model: "claude-sonnet-5", objective: "Add a response cache", output: "One commit", boundaries: "Only touch src/cache" };
const branchOf = (out: string) => out.match(/Spawned r\/(\S+) "/)![1]!;

test("TS1: a spawn with no --task makes a task for its worker, owned by the caller and in progress", async () => {
  const out = await orchestrator.tool(cfg(), "spawn", brief);
  expect(out).toContain("New task t1.");
  const branch = branchOf(out);
  const t = (await tasks.get(1))!;
  expect(t).toMatchObject({ title: "Add cache", text: "Add a response cache", kind: "code", repo: "r", status: "in_progress", origin: "agent", owner: "chief" });
  expect(t.agents.map((a) => `${a.repo}/${a.branch}`)).toEqual([`r/${branch}`]);
  await idle();
});

test("TS2: spawn --task links the new worker to existing tasks and starts them; an unknown task stops the spawn", async () => {
  const a = await tasks.create({ title: "Speed up reads" });
  const b = await tasks.create({ title: "Cut API cost" });
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, task: "t99" })).rejects.toThrow("no task t99");
  expect(Object.keys(await db.enrichment("r"))).toEqual([]); // nothing launched

  const out = await orchestrator.tool(cfg(), "spawn", { ...brief, task: [`t${a.id}`, `t${b.id}`] });
  expect(out).toContain(`Linked to t${a.id}, t${b.id}.`);
  expect(out).not.toContain("New task");
  const branch = branchOf(out);
  for (const id of [a.id, b.id]) {
    const t = (await tasks.get(id))!;
    expect(t.status).toBe("in_progress");
    expect(t.agents.map((x) => x.branch)).toEqual([branch]);
  }
  expect((await tasks.list({ all: true })).length).toBe(2);
  await idle();

  // send --task: one more task for the same worker. A send with no --task links nothing.
  const c = await tasks.create({ title: "Document the cache" });
  const sent = await orchestrator.tool(cfg(), "send", { repo: "r", branch, task: `t${c.id}`, _: ["Also write the README section."] });
  expect(sent).toContain(`Linked to t${c.id}.`);
  expect((await tasks.get(c.id))!.agents.map((x) => x.branch)).toEqual([branch]);
  expect((await tasks.forAgent("r", branch)).tasks.map((t) => t.id).sort()).toEqual([a.id, b.id, c.id]);
  await idle();
  await expect(orchestrator.tool(cfg(), "send", { repo: "r", branch, task: "t99", _: ["x"] })).rejects.toThrow("no task t99");
});

// A message in the orchestrator's queue, as the user's chat writes it, and a wake in flight over rows.
const queued = async (instruction: string) =>
  (await db.queueMessage({ repo: ORCHESTRATOR_REPO, branch: ORCHESTRATOR_BRANCH, worktreePath: "", instruction, attachments: [] })).id;
const inWake = (messages: string[], ids: number[]) =>
  db.patchEnrichment(ORCHESTRATOR_REPO, ORCHESTRATOR_BRANCH, { handling: { runId: "wake-1", instance: db.instanceName(), messages, ids } });

test("TS3: a spawn in a wake the user's message started links the new task to it, and the brief carries the user's words", async () => {
  const report = `${WORKER_EVENT_MARKER} r/other "Other" — done\nOutcome: Done.`;
  const ask = "the cache is too slow, can you add a response cache? keep it small";
  const id = await queued(ask);
  await inWake([report, ask], [999, id]);
  const out = await orchestrator.tool(cfg(), "spawn", brief);
  expect(out).toContain(`New task t1 from the user's message #${id}.`);
  const t = (await tasks.get(1))!;
  expect(t.text).toBe("Add a response cache"); // the marker never shows in the text
  expect(t.source).toEqual({
    messageIds: [id], wakeRunId: "wake-1", agent: "chief",
    link: `/orchestrator?agent=chief&turn=wake-1&message=${id}`,
    messages: [{ id, at: expect.any(Number), text: ask }],
  });
  const [card] = Object.values(await db.enrichment("r")) as db.Fields[];
  expect(card!.prompt).toContain("## Expected output\nOne commit"); // the orchestrator's brief first
  expect(card!.prompt).toContain(`## The user's words\n`);
  expect(card!.prompt).toContain(`> ${ask}`);
  expect(card!.prompt).not.toContain('r/other "Other"'); // the worker report is not the user's words

  // orca task show and an update keep the source; a text change keeps it too.
  const shown = await taskTool(cfg(), "chief", ["show", "t1"], {});
  expect(shown).toContain(`from the user's message #${id} (/orchestrator?agent=chief&turn=wake-1&message=${id}):\n> ${ask}`);
  const changed = await tasks.update(1, { text: "Add a small response cache" });
  expect(changed.text).toBe("Add a small response cache");
  expect(changed.source?.messageIds).toEqual([id]);
  await idle();
});

test("TS4: task add in a user wake links to the message; the API shows it", async () => {
  const ask = "look into why previews boot slowly";
  const id = await queued(`[new draft] repo: r\n\n${ask}`);
  await inWake([`[new draft] repo: r\n\n${ask}`], [id]);
  const out = await orchestrator.tool(cfg(), "task", { _: ["add"], title: "Slow preview boot", kind: "research" });
  expect(out).toContain(`From the user's message #${id}.`);
  const { handleTasks } = await import("../server/taskRoutes");
  const res = await handleTasks(new Request("http://x/api/tasks/1"), new URL("http://x/api/tasks/1"), {});
  const { task } = await res!.json() as { task: TaskView };
  expect(task.text).toBe("");
  expect(task.source).toMatchObject({ messageIds: [id], wakeRunId: "wake-1", link: `/orchestrator?agent=chief&turn=wake-1&message=${id}` });
  expect(task.source!.messages![0]!.text).toBe(ask); // the New-draft header is not the user's words
});

test("TS5: a wake of worker reports or another agent's message gives no source; outside a wake, none either", async () => {
  const report = `${WORKER_EVENT_MARKER} r/other "Other" — failed\nOutcome: Broke.`;
  await inWake([report, "[from assistant] Ana asks for a cache"], [await queued(report), await queued("[from assistant] Ana asks for a cache")]);
  const out = await orchestrator.tool(cfg(), "spawn", brief);
  expect(out).toContain("New task t1.");
  expect((await tasks.get(1))!.source).toBeUndefined();
  const [card] = Object.values(await db.enrichment("r")) as db.Fields[];
  expect(card!.prompt).not.toContain("## The user's words");
  await idle();

  await db.patchEnrichment(ORCHESTRATOR_REPO, ORCHESTRATOR_BRANCH, { handling: null });
  await taskTool(cfg(), "chief", ["add"], { title: "No wake" });
  expect((await tasks.get(2))!.source).toBeUndefined();
});

test("TS6: --source names another message, --source none and --no-source turn it off, a bad id is refused", async () => {
  const older = await queued("also: the README needs the cache section");
  const now = await queued("add a response cache");
  await inWake(["add a response cache"], [now]);

  await orchestrator.tool(cfg(), "task", { _: ["add"], title: "Cache docs", source: String(older) });
  expect((await tasks.get(1))!.source).toMatchObject({ messageIds: [older], agent: "chief", link: `/orchestrator?agent=chief&message=${older}` });
  expect((await tasks.get(1))!.source!.wakeRunId).toBeUndefined(); // not this wake's message

  await orchestrator.tool(cfg(), "task", { _: ["add"], title: "Off", source: "none" });
  expect((await tasks.get(2))!.source).toBeUndefined();
  await orchestrator.tool(cfg(), "task", { _: ["add"], title: "Off too", "no-source": "" });
  expect((await tasks.get(3))!.source).toBeUndefined();

  await expect(orchestrator.tool(cfg(), "task", { _: ["add"], title: "x", source: "99999" })).rejects.toThrow("--source 99999: no such message");
  const report = await queued(`${WORKER_EVENT_MARKER} r/x "X" — done`);
  await expect(orchestrator.tool(cfg(), "task", { _: ["add"], title: "x", source: `m${report}` })).rejects.toThrow("not a message the user wrote");
  await expect(orchestrator.tool(cfg(), "spawn", { ...brief, source: "abc" })).rejects.toThrow("--source must be a message id");
  expect(Object.keys(await db.enrichment("r"))).toEqual([]); // a refused source stops the spawn before launch

  const out = await orchestrator.tool(cfg(), "spawn", { ...brief, source: `#${now}` });
  expect(out).toContain(`from the user's message #${now}`);
  expect((await tasks.get(4))!.source).toMatchObject({ messageIds: [now], wakeRunId: "wake-1" });
  await idle();
});

test("TS7: a message steered into the running wake is this wake's source too, named or not", async () => {
  // The wake's own messages are a worker report only (not the user's words) — as a message steered
  // in mid-turn (shared/yield.ts `steer`) finds it: it never was in `handling` at launch.
  const report = `${WORKER_EVENT_MARKER} r/other "Other" — done\nOutcome: Done.`;
  await inWake([report], [await queued(report)]);
  const ask = "show me a diagram of the merge queue";
  const id = await queued(ask);
  // The hook claims it off the queue and records it as a `message` step carrying its id
  // (server/agent.ts `steer`, shared/yield.ts `steerStep`) — simulated here with no live agent.
  await transcript.append("wake-1", [steerStep(ask, id)]);

  // No --source: the steered message is read back as this wake's own user message.
  const out = await orchestrator.tool(cfg(), "spawn", brief);
  expect(out).toContain(`New task t1 from the user's message #${id}.`);
  expect((await tasks.get(1))!.source).toMatchObject({ messageIds: [id], wakeRunId: "wake-1", agent: "chief" });
  await idle();

  // --source names it explicitly, as the agent reads its id from the hook's injected context.
  await orchestrator.tool(cfg(), "task", { _: ["add"], title: "Named by id", source: String(id) });
  expect((await tasks.get(2))!.source).toMatchObject({ messageIds: [id], wakeRunId: "wake-1" });
});
