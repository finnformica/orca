// Yield on a human message (chorca's tool-boundary guard, docs/research: deep-dive R1). Every Claude
// run gets a PreToolUse and a PostToolUse hook (bin/orca-yield-hook). The hook asks the bridge
// (`POST /api/agent/yield`) whether a message from the USER waits in this run's queue. If yes, the
// hook stops the turn at that tool call, the run ends as a stopped turn (work, commits and session
// kept), and the queue starts the next run on the same conversation with the user's message first.
// Pure: the rules only. server/agent.ts asks, index.ts answers, the script carries.
import type { Grant } from "./integrations";
import { agentSide, turnRoute, workerSide, type Side } from "./rooms";
import type { TurnOrigin } from "./agent";

/** What the model reads when the hook stops its tool call. */
export const YIELD_INSTRUCTION =
  "Orca: the user sent a new message. End this response now, with no more tool calls. Orca resumes this same conversation with the message next. Your work so far (files, commits) stays.";

/** The CLI's stop reason (shown in its result) and the line the stopped turn gets in the chat. */
export const YIELD_STOP_REASON = "Orca stopped this turn at a tool call: a new message from the user waits.";
export const YIELD_NOTE = "stopped at a tool call for a new message from the user. The work so far stands; the next turn starts with that message";

/** A queued message as the rule reads it. */
export type QueuedLike = { repo: string; branch: string; instruction: string; origin?: TurnOrigin; sender?: Side; grant?: Grant };

/** Is this queued message from the user (Finn), not from an agent, a worker report or Orca's own
 *  automation (autofix, upkeep, a background resume, an event, a scheduled wake)? An outside sender
 *  (a message with a grant below `full`) is not the user. `toAgent`: the message waits for a named
 *  agent (the chief, the assistant), whose queue holds tagged texts (`[worker finished]`, `[from x]`)
 *  rather than a `sender`. Pure. */
export function isHumanQueued(m: QueuedLike, toAgent: boolean): boolean {
  if (m.grant && m.grant.level !== "full") return false;
  const recipient = toAgent ? agentSide(m.branch) : workerSide(m.repo, m.branch);
  return turnRoute(recipient, { instruction: m.instruction, origin: m.origin, sender: m.sender }).sender.kind === "person";
}

/** The index of the queued message to send next: the oldest user message, else the oldest message.
 *  -1 for an empty queue. Human messages go ahead of automated ones; within each kind the queue
 *  order stays. Pure. */
export function humanFirstIndex<T>(queue: readonly T[], isHuman: (m: T) => boolean): number {
  if (!queue.length) return -1;
  const i = queue.findIndex(isHuman);
  return i < 0 ? 0 : i;
}

/** Should this run yield now? Only a running turn that has someone to start the next run (its own
 *  queue drain, or the orchestrator's), not a compact, and only for a user message. Pure. */
export function shouldYield(run: { action?: string; queue?: false; toAgent: boolean }, queue: readonly QueuedLike[]): boolean {
  if (run.action === "compact") return false;
  if (run.queue === false && !run.toAgent) return false;
  return queue.some((m) => isHumanQueued(m, run.toAgent));
}

/** The hook's answer on stdout, in Claude Code's hook output form. No yield: `{}` (the tool goes
 *  ahead). A yield: `continue: false` stops the turn; a PreToolUse also denies the tool with the
 *  reason, so the model ends its reply even if the stop comes late. Pure. */
export function yieldHookOutput(event: string, pending: boolean): Record<string, unknown> {
  if (!pending) return {};
  const stop = { continue: false, stopReason: YIELD_STOP_REASON };
  if (event === "PostToolUse") return { ...stop, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: YIELD_INSTRUCTION } };
  return { ...stop, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: YIELD_INSTRUCTION } };
}

/** Quote one word for `sh`. Pure. */
const shWord = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The `--settings` hooks block for a Claude run: the yield hook on every tool, before and after.
 *  `command` is the argv of the hook (bun, the script, the bridge URL, the run id). Pure. */
export function yieldHookSettings(command: readonly string[]): { hooks: Record<string, unknown> } {
  const entry = [{ matcher: "*", hooks: [{ type: "command", command: command.map(shWord).join(" "), timeout: 10 }] }];
  return { hooks: { PreToolUse: entry, PostToolUse: entry } };
}
