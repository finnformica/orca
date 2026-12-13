// The source of a task: the user's own message that asked for it (docs/design/task-first.md §13).
// Pure. A task made in an orchestrator wake that a user message started keeps a REFERENCE to that
// message (the `queued_message` row ids, like a turn's origin) and the wake's run id, so the Tasks
// page can link back to the message in the orchestrator chat. No text is copied: readers join the
// rows (server/taskSource.ts). The reference rides in `task.text` as one hidden marker line (no
// schema change); the store strips it on read, so `text` in the API never shows it.
import type { OriginMessage } from "./agent";
import { integrationMessage } from "./integrations";
import { isUserMessage, NEW_DRAFT_MARKER, NEW_TASK_MARKER, ORIGIN_MISSING, withoutAttachmentList } from "../web/src/workstream";

export type TaskSource = {
  /** The `queued_message` rows the user wrote in their own chat, oldest first. */
  messageIds: number[];
  /** The orchestrator run (wake) the messages started, when the task was made in it. */
  wakeRunId?: string;
  /** The named agent whose chat holds the messages (default: chief). */
  agent?: string;
  /** The rows joined: the user's words, server-decorated (never stored). */
  messages?: OriginMessage[];
  /** The link to the message in the orchestrator chat, server-decorated (never stored). */
  link?: string;
};

const MARK = /\n*<!-- orca:source (\{[^\n]*?\}) -->\s*$/;

/** The text to store: the task text plus the source marker. Only the references are stored. */
export function withSource(text: string, source?: TaskSource): string {
  const body = text.replace(MARK, "").trimEnd();
  if (!source?.messageIds.length) return body;
  const ref = { m: source.messageIds, ...(source.wakeRunId ? { run: source.wakeRunId } : {}), ...(source.agent ? { agent: source.agent } : {}) };
  return `${body}${body ? "\n\n" : ""}<!-- orca:source ${JSON.stringify(ref)} -->`;
}

/** The stored text split into the task text and its source. A bad marker reads as no source. */
export function splitSource(stored: string): { text: string; source?: TaskSource } {
  const m = stored.match(MARK);
  if (!m) return { text: stored };
  const text = stored.slice(0, m.index).trimEnd();
  try {
    const ref = JSON.parse(m[1]!) as { m?: unknown; run?: unknown; agent?: unknown };
    const ids = Array.isArray(ref.m) ? ref.m.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
    if (!ids.length) return { text };
    return { text, source: { messageIds: ids, ...(typeof ref.run === "string" ? { wakeRunId: ref.run } : {}), ...(typeof ref.agent === "string" ? { agent: ref.agent } : {}) } };
  } catch {
    return { text };
  }
}

/** The link to the source in the orchestrator chat: the agent's chat, the wake's turn, the message. */
export function sourceLink(s: Pick<TaskSource, "messageIds" | "wakeRunId" | "agent">): string {
  const q = new URLSearchParams({ agent: s.agent ?? "chief" });
  if (s.wakeRunId) q.set("turn", s.wakeRunId);
  if (s.messageIds[0] !== undefined) q.set("message", String(s.messageIds[0]));
  return `/orchestrator?${q.toString()}`;
}

/** Is this queued message the user's own words in their own chat? Not a worker report, an Orca event,
 *  a scheduled wake, another agent's message, nor an outside sender's (Discord, Slack, mail). */
export const isOwnUserMessage = (text: string): boolean => isUserMessage(text) && !integrationMessage(text);

/** The automatic source of a wake: its own user messages. Undefined for a wake of worker reports,
 *  Orca events or other agents' messages only, or of an outside sender. `ids[i]` is `messages[i]`'s row. */
export function wakeSource(wake: { runId: string; messages: string[]; ids: number[]; agent?: string }): TaskSource | undefined {
  const messageIds = wake.messages.flatMap((m, i) => (isOwnUserMessage(m) && wake.ids[i] !== undefined ? [wake.ids[i]!] : []));
  return messageIds.length ? { messageIds, wakeRunId: wake.runId, ...(wake.agent ? { agent: wake.agent } : {}) } : undefined;
}

/** `--source <id>[,<id>]` names messages (`12`, `#12` or `m12`); `--source none` or `--no-source`
 *  turns the source off. Undefined: the automatic source. Throws on a bad value. */
export function parseSourceFlag(args: Record<string, unknown>): { off: true } | { ids: number[] } | undefined {
  if (args["no-source"] !== undefined) return { off: true };
  const v = args.source;
  if (v === undefined) return undefined;
  const words = (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(",")).map((s) => s.trim()).filter(Boolean);
  if (!words.length) throw new Error("--source needs a message id (like 12) or none");
  if (words.length === 1 && /^(none|off|no)$/i.test(words[0]!)) return { off: true };
  const ids = words.map((w) => {
    const m = w.match(/^[#m]?(\d+)$/i);
    const n = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--source must be a message id like 12, or none (got "${w}")`);
    return n;
  });
  return { ids: [...new Set(ids)] };
}

/** The user's words of a joined message: no New-draft or New-task header, no attachment list. */
export function ownWords(text: string): string {
  const t = withoutAttachmentList(text).trim();
  return t.startsWith(NEW_DRAFT_MARKER) || t.startsWith(NEW_TASK_MARKER) ? t.replace(/^[^\n]*\n*/, "").trim() : t;
}

/** The messages as a quote block, one after another. */
export function sourceQuote(messages: OriginMessage[]): string {
  return messages.map((m) => (m.missing ? `> (${ORIGIN_MISSING})` : (m.text ?? "").split("\n").map((l) => `> ${l}`.trimEnd()).join("\n"))).join("\n>\n");
}

/** `orca task show`'s source block, or nothing. */
export function sourceText(s: TaskSource | undefined): string[] {
  if (!s?.messageIds.length) return [];
  const ids = s.messageIds.map((id) => `#${id}`).join(", ");
  return ["", `from the user's message ${ids} (${s.link ?? sourceLink(s)}):`, ...(s.messages?.length ? [sourceQuote(s.messages)] : [])];
}

/** What the worker's brief gets: the user's own words, after the orchestrator's brief. */
export function briefSourceSection(messages: OriginMessage[]): string {
  const shown = messages.filter((m) => !m.missing && m.text?.trim());
  if (!shown.length) return "";
  return [
    "", "## The user's words",
    "The user's own message that started this work, word for word. The brief above decides your scope: the message can ask for more than this task. Use it to understand what the user wants.",
    "", sourceQuote(shown),
  ].join("\n");
}
