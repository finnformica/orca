// A user message to a busy agent (chorca's tool-boundary guard, docs/research: deep-dive R1). Every
// Claude run gets a PreToolUse and a PostToolUse hook (bin/orca-yield-hook). The hook asks the bridge
// (`POST /api/agent/yield`) whether a message from the USER waits in this run's queue. Two modes
// (`userMessageMode`):
// - `steer` (the default): at the next PostToolUse the bridge claims the message (it is delivered, no
//   later run takes it) and hands it to the running agent as the hook's `additionalContext`. The agent
//   answers briefly and keeps going, or switches to the new ask. The turn does not stop. The chat
//   shows the message as a `message` step inside the turn (`steerSegments`).
// - `stop` (the old behaviour): the hook stops the turn at that tool call, the run ends as a stopped
//   turn (work, commits and session kept), and the queue starts the next run with the message first.
// Pure: the rules only. server/agent.ts asks, index.ts answers, the script carries.
import type { Grant } from "./integrations";
import { agentSide, turnRoute, workerSide, type Side } from "./rooms";
import type { AgentStep, TurnOrigin } from "./agent";

/** What a run does with a user message that waits in its queue. `off`: nothing (it runs next). */
export type UserMessageMode = "steer" | "stop" | "off";

/** The mode from the app config: `yieldOnHumanMessage: false` is off (the old switch), else
 *  `userMessageMode`, which is `steer` unless set to `stop`. Pure. */
export function userMessageMode(cfg: { yieldOnHumanMessage?: boolean; userMessageMode?: string }): UserMessageMode {
  if (cfg.yieldOnHumanMessage === false || cfg.userMessageMode === "off") return "off";
  return cfg.userMessageMode === "stop" ? "stop" : "steer";
}

/** What the model reads when the hook stops its tool call. */
export const YIELD_INSTRUCTION =
  "Orca: the user sent a new message. End this response now, with no more tool calls. Orca resumes this same conversation with the message next. Your work so far (files, commits) stays.";

/** The CLI's stop reason (shown in its result) and the line the stopped turn gets in the chat. */
export const YIELD_STOP_REASON = "Orca stopped this turn at a tool call: a new message from the user waits.";
export const YIELD_NOTE = "stopped at a tool call for a new message from the user. The work so far stands; the next turn starts with that message";

/** A queued message as the rule reads it. */
export type QueuedLike = {
  repo: string; branch: string; instruction: string; origin?: TurnOrigin; sender?: Side; grant?: Grant;
  replyTo?: unknown; attachments?: readonly string[]; secrets?: readonly string[];
};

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

/** What the model reads when a user message is steered into its run (PostToolUse
 *  `additionalContext`). Claude Code adds it to the conversation after the tool result, and the
 *  model reads it on its next request in the same turn. `id`: the queued row's id, so a task this
 *  turn makes later (`orca spawn` / `orca task add --source`) can name this exact message. */
export function steerContext(text: string, id?: number): string {
  return [
    "Orca: the user sent you a new message while you work. Orca took it off the queue, so it does not come again. The message:",
    "<user-message>",
    text,
    "</user-message>",
    ...(id !== undefined ? [`Message id of this user message (for --source): #${id}.`] : []),
    "Decide now:",
    "- A question or a small note: answer it briefly in your next text reply, then continue your current work.",
    "- It changes or replaces your current work: switch to what the user asks now.",
    "Do not end your turn only to answer it.",
  ].join("\n");
}

/** The index of the queued message to steer into this run now, or -1. The oldest USER message that
 *  the running turn can take as it is: no reply target (a channel message's answer goes back to its
 *  channel), no files (they are materialised at launch) and no secrets (they go into a run's env at
 *  launch). Such a message waits and runs next. The same run conditions as `shouldYield`. Pure. */
export function steerableIndex(run: { action?: string; queue?: false; toAgent: boolean }, queue: readonly QueuedLike[]): number {
  if (run.action === "compact") return -1;
  if (run.queue === false && !run.toAgent) return -1;
  return queue.findIndex((m) => isHumanQueued(m, run.toAgent) && !m.replyTo && !m.attachments?.length && !m.secrets?.length);
}

/** The hook's answer for a steer: only on PostToolUse (the tool already ran; nothing is denied). Pure. */
export function steerHookOutput(text: string, id?: number): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: steerContext(text, id) } };
}

/** The step a steered message is in the run's transcript: the chat draws it as the user's bubble
 *  inside the running turn. `id`: the `queued_message` row it was claimed from (server/orchestrator.ts
 *  `wakeInfo` reads it back to count the message as this wake's own). */
export const steerStep = (text: string, id?: number, at = Date.now()): AgentStep => ({ at, kind: "message", text, ...(id !== undefined ? { messageId: id } : {}) });

/** One part of a turn's steps, split at each steered message: the work before it, then the message
 *  and the agent's text right after it (its short answer, up to the next tool call or thinking).
 *  The last part has no message: it is the turn's work up to the end. A turn with no steered message
 *  is one part with all its steps. Pure. */
export type SteerSegment = { work: AgentStep[]; message?: string; reply?: string; at?: number };
export function steerSegments(steps: readonly AgentStep[]): SteerSegment[] {
  const out: SteerSegment[] = [];
  let work: AgentStep[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.kind !== "message") { work.push(s); continue; }
    const replies: string[] = [];
    while (steps[i + 1]?.kind === "text") replies.push(steps[++i]!.text ?? "");
    out.push({ work, message: s.text ?? "", at: s.at, ...(replies.length ? { reply: replies.join("\n\n") } : {}) });
    work = [];
  }
  out.push({ work });
  return out;
}
