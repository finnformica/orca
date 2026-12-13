// `orca spawn` and `orca send` with tasks (docs/design/task-first.md §10): a spawn with no --task makes
// a task for its worker; --task links the worker to existing tasks and starts them; an unknown task
// stops the spawn before anything launches. Same harness as orchestrator.test.ts: a real git scratch
// repo, a fake `claude` on PATH, real Postgres and the fake `gh`.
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
import type { OrcaConfig } from "../server/config";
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
