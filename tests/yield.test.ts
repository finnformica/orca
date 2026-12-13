// Yield on a human message (shared/yield.ts): the rules, the hook's argv in a Claude launch, and the
// hook script against a fake bridge. No database: an unknown run answers `{}` before any query.
import { afterAll, describe, expect, test } from "bun:test";
import { agentCommand, YIELD_HOOK, yieldCheck, yieldHookCommand } from "../server/agent";
import { AUTOFIX_MARKER } from "../shared/agent";
import { humanFirstIndex, isHumanQueued, shouldYield, YIELD_INSTRUCTION, YIELD_STOP_REASON, yieldHookOutput, yieldHookSettings, type QueuedLike } from "../shared/yield";
import { native } from "./happydom";

const worker = (instruction: string, extra: Partial<QueuedLike> = {}) => ({ repo: "web", branch: "feat-x", instruction, ...extra });
const chief = (instruction: string, extra: Partial<QueuedLike> = {}) => ({ repo: "@orca", branch: "orchestrator", instruction, ...extra });

describe("isHumanQueued", () => {
  test("a worker's queue: a typed message is the user's", () => {
    expect(isHumanQueued(worker("also fix the footer"), false)).toBe(true);
  });
  test("a worker's queue: an agent's send, an origin, an autofix or Orca's sender is not", () => {
    expect(isHumanQueued(worker("do X", { sender: { kind: "agent", id: "chief" } }), false)).toBe(false);
    expect(isHumanQueued(worker("do X", { origin: { wakeRunId: "w1", messageIds: [], otherCount: 0 } }), false)).toBe(false);
    expect(isHumanQueued(worker(`${AUTOFIX_MARKER}\n\nout`), false)).toBe(false);
    expect(isHumanQueued(worker("Address the PR", { sender: { kind: "orca", id: "upkeep" } }), false)).toBe(false);
  });
  test("an outside sender's message (a grant below full) is not the user's", () => {
    expect(isHumanQueued(chief("hi", { grant: { level: "work", repos: ["web"] } }), true)).toBe(false);
    expect(isHumanQueued(chief("hi", { grant: { level: "full", repos: [] } }), true)).toBe(true);
  });
  test("an agent's queue: a worker report or another agent's message is not the user's", () => {
    expect(isHumanQueued(chief("what is the state of #12?"), true)).toBe(true);
    expect(isHumanQueued(chief("[worker finished] web/feat-x — done\nOutcome: ok"), true)).toBe(false);
    expect(isHumanQueued(chief("[from assistant] Finn asked about the deploy"), true)).toBe(false);
  });
});

describe("humanFirstIndex", () => {
  const human = (m: string) => m.startsWith("h");
  test("the oldest user message goes first, else the oldest message", () => {
    expect(humanFirstIndex(["a1", "a2", "h1", "h2"], human)).toBe(2);
    expect(humanFirstIndex(["h1", "a1"], human)).toBe(0);
    expect(humanFirstIndex(["a1", "a2"], human)).toBe(0);
    expect(humanFirstIndex([], human)).toBe(-1);
  });
});

describe("shouldYield", () => {
  const typed = [worker("stop and look at this")];
  test("a worker run yields for a user message, not for an automated one", () => {
    expect(shouldYield({ toAgent: false }, typed)).toBe(true);
    expect(shouldYield({ toAgent: false }, [worker("do X", { sender: { kind: "agent", id: "chief" } })])).toBe(false);
    expect(shouldYield({ toAgent: false }, [])).toBe(false);
  });
  test("a compact never yields, and a run nobody drains does not either", () => {
    expect(shouldYield({ action: "compact", toAgent: false }, typed)).toBe(false);
    expect(shouldYield({ queue: false, toAgent: false }, typed)).toBe(false);
  });
  test("an agent's wake (queue: false, its own drain) yields for a user message", () => {
    expect(shouldYield({ queue: false, toAgent: true }, [chief("hi")])).toBe(true);
    expect(shouldYield({ queue: false, toAgent: true }, [chief("[worker finished] web/feat-x — done")])).toBe(false);
  });
});

describe("yieldHookOutput", () => {
  test("no user message: the tool goes ahead", () => {
    expect(yieldHookOutput("PreToolUse", false)).toEqual({});
  });
  test("PreToolUse: continue false with a stop reason, and the tool denied with the instruction", () => {
    expect(yieldHookOutput("PreToolUse", true)).toEqual({
      continue: false, stopReason: YIELD_STOP_REASON,
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: YIELD_INSTRUCTION },
    });
  });
  test("PostToolUse: continue false with a stop reason", () => {
    const out = yieldHookOutput("PostToolUse", true);
    expect(out.continue).toBe(false);
    expect(out.stopReason).toBe(YIELD_STOP_REASON);
    expect((out.hookSpecificOutput as { hookEventName: string }).hookEventName).toBe("PostToolUse");
  });
});

describe("the hook in a Claude launch", () => {
  const hook = yieldHookCommand("run-1");
  const settingsOf = (argv: string[]) => argv.flatMap((a, i) => (a === "--settings" ? [JSON.parse(argv[i + 1]!)] : []));
  test("the hook argv: this bridge's bun, the script, loopback and the run id", () => {
    expect(hook[0]).toBe(process.execPath);
    expect(hook[1]).toBe(YIELD_HOOK);
    expect(hook[2]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(hook[3]).toBe("run-1");
  });
  test("a bypass run gets ONE --settings with the PreToolUse and PostToolUse hooks", () => {
    const argv = agentCommand("claude", "/wt/x", "go", undefined, "s-1", undefined, "bypass", undefined, undefined, undefined, undefined, hook);
    const all = settingsOf(argv);
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual(yieldHookSettings(hook));
    const command = all[0].hooks.PreToolUse[0].hooks[0].command as string;
    expect(command).toContain(`'${YIELD_HOOK}'`);
    expect(command).toContain("'run-1'");
    expect(all[0].hooks.PostToolUse[0].matcher).toBe("*");
  });
  test("a scoped run keeps its rules and the hooks in the same --settings", () => {
    const argv = agentCommand("claude", "/wt/x", "go", undefined, "s-1", undefined, "scoped", undefined, undefined, { allow: ["Read"], deny: [], addDirs: [] }, undefined, hook);
    const all = settingsOf(argv);
    expect(all).toHaveLength(1);
    expect(all[0].permissions).toEqual({ blockReadsOutsideWorkingDirectories: true });
    expect(all[0].hooks.PreToolUse).toBeDefined();
  });
  test("--strict-mcp-config stays", () => {
    const argv = agentCommand("claude", "/wt/x", "go", undefined, "s-1", undefined, "bypass", undefined, undefined, undefined, { config: { mcpServers: {} }, deny: [] }, hook);
    expect(argv).toContain("--strict-mcp-config");
  });
  test("no hook: the argv is as before", () => {
    expect(settingsOf(agentCommand("claude", "/wt/x", "go", "c-1"))).toEqual([]);
  });
  test("codex and cursor get no hook", () => {
    expect(agentCommand("codex", "/wt/x", "go", undefined, undefined, undefined, "ask", undefined, undefined, undefined, undefined, hook).join(" ")).not.toContain("orca-yield-hook");
  });
});

describe("yieldCheck", () => {
  test("an unknown run gets {}", async () => {
    expect(await yieldCheck("no-such-run", "PreToolUse")).toEqual({});
  });
});

describe("bin/orca-yield-hook", () => {
  const seen: unknown[] = [];
  let answer: unknown = { hook: yieldHookOutput("PreToolUse", true) };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push(await req.json());
      // Bun's own Response: the preloaded DOM (tests/happydom.ts) replaces the global one, and
      // Bun.serve does not take happy-dom's.
      return native.Response.json(answer);
    },
  });
  afterAll(() => server.stop(true));
  const run = async (base: string, stdin: string) => {
    const proc = Bun.spawn([process.execPath, YIELD_HOOK, base, "run-7"], { stdin: "pipe", stdout: "pipe" });
    proc.stdin.write(stdin);
    proc.stdin.end();
    const out = await new native.Response(proc.stdout).text();
    return { code: await proc.exited, out: JSON.parse(out) };
  };
  test("it posts the run id and the event, and prints the bridge's hook output", async () => {
    const { code, out } = await run(`http://127.0.0.1:${server.port}`, JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash" }));
    expect(code).toBe(0);
    expect(seen.at(-1)).toEqual({ runId: "run-7", event: "PostToolUse" });
    expect(out.continue).toBe(false);
  });
  test("no user message: {}", async () => {
    answer = { hook: {} };
    const { code, out } = await run(`http://127.0.0.1:${server.port}`, "{}");
    expect(code).toBe(0);
    expect(out).toEqual({});
  });
  test("a bridge that is down: {} and exit 0, so the tool goes ahead", async () => {
    const { code, out } = await run("http://127.0.0.1:1", "{}");
    expect(code).toBe(0);
    expect(out).toEqual({});
  });
});
