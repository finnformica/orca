// Steer a user message into a busy run (shared/yield.ts): the rules, and a real run on the compact
// test's harness — a scratch git repo, a fake `claude` on PATH that holds while a file exists, real
// Postgres. The hook is driven by calling `yieldCheck` as `POST /api/agent/yield` does.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as agent from "../server/agent";
import * as git from "../server/git";
import * as verbs from "../server/verbs";
import type { OrcaConfig } from "../server/config";
import { activityLines, type AgentStep, type AgentTurn } from "../shared/agent";
import { steerContext, steerHookOutput, steerSegments, steerStep, steerableIndex, userMessageMode, type QueuedLike } from "../shared/yield";
import { SCHEDULED_WAKE_MARKER } from "../shared/scheduledWake";
import { chatItems } from "../web/src/workstream";
import { installFakeGh, makeScratchRepo, setPrListFixture } from "./helpers";
import { freshSchema, type TestDb } from "./pg";

const worker = (instruction: string, extra: Partial<QueuedLike> = {}) => ({ repo: "web", branch: "feat-x", instruction, ...extra });
const chief = (instruction: string, extra: Partial<QueuedLike> = {}) => ({ repo: "@orca", branch: "orchestrator", instruction, ...extra });

describe("the steer rules", () => {
  test("userMessageMode: steer by default, stop on request, off by the old switch", () => {
    expect(userMessageMode({})).toBe("steer");
    expect(userMessageMode({ userMessageMode: "stop" })).toBe("stop");
    expect(userMessageMode({ yieldOnHumanMessage: false, userMessageMode: "stop" })).toBe("off");
  });
  test("steerableIndex: the oldest user message the turn can take as it is", () => {
    const run = { toAgent: false };
    expect(steerableIndex(run, [worker("x", { sender: { kind: "agent", id: "chief" } }), worker("also the footer")])).toBe(1);
    // Files and secrets are made ready at launch; a channel message answers on its channel: they wait.
    expect(steerableIndex(run, [worker("see this", { attachments: ["orca-attachment://1/a.png"] })])).toBe(-1);
    expect(steerableIndex(run, [worker("use it", { secrets: ["KEY"] })])).toBe(-1);
    expect(steerableIndex({ toAgent: true }, [chief("hi", { replyTo: { link: "l1" } })])).toBe(-1);
    expect(steerableIndex({ toAgent: true }, [chief("[worker finished] web/x — done"), chief("how is #12?")])).toBe(1);
    // No one to take it otherwise: a compact, or a one-off worker run with no queue.
    expect(steerableIndex({ toAgent: false, action: "compact" }, [worker("hi")])).toBe(-1);
    expect(steerableIndex({ toAgent: false, queue: false }, [worker("hi")])).toBe(-1);
  });
  test("the hook output is PostToolUse additionalContext with the message, and no stop", () => {
    const out = steerHookOutput("what is 2+2?") as { continue?: boolean; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.continue).toBeUndefined();
    expect(out.hookSpecificOutput).toEqual({ hookEventName: "PostToolUse", additionalContext: steerContext("what is 2+2?") });
    expect(out.hookSpecificOutput.additionalContext).toContain("<user-message>\nwhat is 2+2?\n</user-message>");
    expect(out.hookSpecificOutput.additionalContext).not.toContain("Message id");
  });
  test("the hook output names the message's id (for --source), when it has one", () => {
    const out = steerHookOutput("show a diagram", 42) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).toContain("Message id of this user message (for --source): #42.");
    expect(out.hookSpecificOutput.additionalContext).toBe(steerContext("show a diagram", 42));
  });
  test("steerSegments: the work before, the message and its short answer, then the rest", () => {
    const tool: AgentStep = { at: 1, kind: "tool", name: "Bash", input: { command: "ls" } };
    const steps: AgentStep[] = [tool, steerStep("2+2?", 7, 2), { at: 3, kind: "text", text: "4." }, { ...tool, at: 4 }, { at: 5, kind: "text", text: "Done." }];
    expect(steerSegments(steps)).toEqual([
      { work: [tool], message: "2+2?", at: 2, reply: "4." },
      { work: [{ ...tool, at: 4 }, { at: 5, kind: "text", text: "Done." }] },
    ]);
    expect(steerSegments([tool])).toEqual([{ work: [tool] }]);
    expect(steerStep("2+2?", 7, 2)).toMatchObject({ at: 2, kind: "message", text: "2+2?", messageId: 7 });
    expect(steerStep("no id", undefined, 2).messageId).toBeUndefined();
  });
  test("the orchestrator's chat keeps a worker-woken turn with a steered message in the open", () => {
    const report = { source: "agents" as const, instruction: "[worker finished] web/x — done", startedAt: 1 };
    expect(chatItems([report]).map((i) => i.kind)).toEqual(["agents"]);
    expect(chatItems([{ ...report, steps: [steerStep("how is #12?")] }]).map((i) => i.kind)).toEqual(["turn"]);
  });
  // A steered message must never end up inside a collapsed card (#steered-message-never-folds):
  // a scheduled wake or an outside message's wake is still its own collapsed row with nothing of
  // yours in it, but the moment it carries a steered message it has to render in the open.
  test("a scheduled wake stays 'fired' alone, but a steered message inside it opens as 'turn'", () => {
    const fired = { instruction: `${SCHEDULED_WAKE_MARKER} w1 · at 2026-12-15 06:00 UTC\nCheck PR #12 CI`, startedAt: 1 };
    expect(chatItems([fired]).map((i) => i.kind)).toEqual(["fired"]);
    expect(chatItems([{ ...fired, steps: [steerStep("Automerging, please verify...")] }]).map((i) => i.kind)).toEqual(["turn"]);
  });
  test("an outside message stays 'integration' alone, but a steered message inside it opens as 'turn'", () => {
    const outside = { instruction: "[external message] via discord · from Ana · grant: ask\n~~~external\nadd a cache\n~~~", startedAt: 1 };
    expect(chatItems([outside]).map((i) => i.kind)).toEqual(["integration"]);
    expect(chatItems([{ ...outside, steps: [steerStep("I want to add another dashboard...")] }]).map((i) => i.kind)).toEqual(["turn"]);
  });
  test("the portable transcript keeps a steered message", () => {
    expect(activityLines([steerStep("also fix the footer")])).toEqual(["User message mid-turn: also fix the footer"]);
  });
});

let state: string, shim: string, repo: string, worktrees: string, hold: string;
let pg: TestDb;
let prev: Record<string, string | undefined> = {};
const cfg = (): OrcaConfig => ({
  repos: [{ name: "r", repoPath: repo, worktreeRoot: worktrees, baseBranch: "main", previewServices: [], providers: ["claude"] }],
  portRange: [30000, 40000], staleHours: 24,
});

describe("a steer on a real run", () => {
  beforeEach(async () => {
    prev = Object.fromEntries(["ORCA_STATE_DIR", "ORCA_DATABASE_URL", "PATH", "ORCA_FAKE_HOLD"].map((k) => [k, process.env[k]]));
    [state, shim, worktrees] = await Promise.all(["state", "claude", "wt"].map(async (n) => realpathSync(await mkdtemp(join(tmpdir(), `orca-steer-${n}-`))))) as [string, string, string];
    repo = await makeScratchRepo();
    hold = join(state, "hold");
    process.env.ORCA_STATE_DIR = state;
    process.env.ORCA_FAKE_HOLD = hold;
    process.env.PATH = `${shim}:${prev.PATH}`;
    await installFakeGh();
    await setPrListFixture([]);
    await writeFile(join(shim, "claude"), `#!/bin/sh
while [ -f "$ORCA_FAKE_HOLD" ]; do sleep 0.02; done
printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"## Outcome\\\\nDone.","usage":{"input_tokens":10,"output_tokens":10}}'
`);
    await chmod(join(shim, "claude"), 0o755);
    pg = await freshSchema("steer");
    process.env.ORCA_DATABASE_URL = pg.url;
    await db.close();
    // index.ts's relay, with the real launcher behind it: a message left in the queue runs next.
    agent.onQueuedMessage((m) => verbs.launchQueued(cfg(), cfg().repos[0]!, m));
  });
  afterEach(async () => {
    await rm(hold, { force: true });
    for (let i = 0; i < 200 && (await anyRunning()); i++) await new Promise((r) => setTimeout(r, 25));
    agent.onQueuedMessage(async () => {});
    await agent.flushHistory();
    await db.close();
    await pg.drop();
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const d of [state, shim, repo, worktrees]) await rm(d, { recursive: true, force: true });
  });
  const anyRunning = async () => (await git.listWorktrees(repo, worktrees).catch(() => [])).some((w) => agent.isRunning(w.worktreePath));
  async function settled(branch: string, n: number): Promise<AgentTurn[]> {
    for (let i = 0; i < 400; i++) {
      const turns = await db.turns("r", branch);
      if (turns.length >= n && turns.every((t) => t.finishedAt) && !(await anyRunning())) return turns;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never settled at ${n} turn(s)`);
  }

  test("S1: the message goes into the running turn, leaves the queue, and no second run or stop follows", async () => {
    await writeFile(hold, "");
    const { branch, worktreePath } = await verbs.createWorkstream(cfg(), cfg().repos[0]!, { prompt: "add a cache", model: "claude-opus-5-5" });
    const runId = agent.status(worktreePath).runId!;
    const queued = await db.queueMessage({ repo: "r", branch, worktreePath, instruction: "what is 2+2?", attachments: [] });
    // A PreToolUse does nothing in steer mode: the tool goes ahead and the message waits.
    expect(await agent.yieldCheck(runId, "PreToolUse", "steer")).toEqual({});
    expect(await db.queuedMessages("r", branch)).toHaveLength(1);
    // The PostToolUse delivers it: the hook output carries it (with its message id, for --source) and
    // the queue row is claimed.
    expect(await agent.yieldCheck(runId, "PostToolUse", "steer")).toEqual(steerHookOutput("what is 2+2?", queued.id));
    expect(await db.queuedMessages("r", branch)).toEqual([]);
    expect((await agent.runSteps(runId)).filter((s) => s.kind === "message")).toEqual([expect.objectContaining({ text: "what is 2+2?", messageId: queued.id })]);
    // Nothing else waits: the next tool call gets {}.
    expect(await agent.yieldCheck(runId, "PostToolUse", "steer")).toEqual({});
    await rm(hold);
    const turns = await settled(branch, 1);
    await new Promise((r) => setTimeout(r, 200)); // a queue drain, if any, has had its chance
    expect(await db.turns("r", branch)).toHaveLength(1);
    expect(turns[0]!.stopped).toBeFalsy();
    expect(turns[0]!.response).not.toContain("stopped at a tool call");
  });

  test("S2: a message with a file waits and runs next, as before", async () => {
    await writeFile(hold, "");
    const { branch, worktreePath } = await verbs.createWorkstream(cfg(), cfg().repos[0]!, { prompt: "add a cache", model: "claude-opus-5-5" });
    const runId = agent.status(worktreePath).runId!;
    await db.queueMessage({ repo: "r", branch, worktreePath, instruction: "see this", attachments: ["orca-attachment://9/a.png"] });
    expect(await agent.yieldCheck(runId, "PostToolUse", "steer")).toEqual({});
    expect(await db.queuedMessages("r", branch)).toHaveLength(1);
    await rm(hold);
    const turns = await settled(branch, 2);
    expect(turns[1]!.instruction).toContain("see this");
  });

  test("S3: the stop mode keeps the old behaviour", async () => {
    await writeFile(hold, "");
    const { branch, worktreePath } = await verbs.createWorkstream(cfg(), cfg().repos[0]!, { prompt: "add a cache", model: "claude-opus-5-5" });
    const runId = agent.status(worktreePath).runId!;
    await db.queueMessage({ repo: "r", branch, worktreePath, instruction: "stop and do this", attachments: [] });
    expect(await agent.yieldCheck(runId, "PreToolUse", "stop")).toMatchObject({ continue: false });
    expect(await db.queuedMessages("r", branch)).toHaveLength(1);
    expect(await agent.yieldCheck(runId, "PostToolUse", "off")).toEqual({});
  });
});
