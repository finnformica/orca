// The source of a task: which user message asked for it (rules: shared/taskSource.ts). Resolves the
// source of `orca spawn` / `orca task add` from the wake in flight or an explicit `--source`, and
// joins the `queued_message` rows for readers (`orca task show`, the tasks API).
import * as db from "./db";
import { joinOrigin } from "../web/src/workstream";
import type { OriginMessage } from "../shared/agent";
import { isOwnUserMessage, ownWords, parseSourceFlag, sourceLink, wakeSource, type TaskSource } from "../shared/taskSource";

/** The wake in flight of the calling agent: its run id and messages, `ids[i]` the row of `messages[i]`. */
export type WakeInfo = { runId: string; messages: string[]; ids: number[]; agent?: string };

/** The source for a task made now. No flag: the wake's own user messages (none for a wake of worker
 *  reports, events or other agents only). `--source none`: none. `--source <id>`: those messages,
 *  checked to be the user's own words. Throws a message the model can act on. */
export async function resolveSource(args: Record<string, unknown>, wake: WakeInfo | undefined, agent: string): Promise<TaskSource | undefined> {
  const flag = parseSourceFlag(args);
  if (flag && "off" in flag) return undefined;
  if (!flag) return wake ? wakeSource({ ...wake, agent }) : undefined;
  const rows = await db.originRows(flag.ids);
  for (const id of flag.ids) {
    const r = rows.find((x) => x.id === id);
    if (!r) throw new Error(`--source ${id}: no such message`);
    if (!isOwnUserMessage(r.instruction)) throw new Error(`--source ${id}: not a message the user wrote in their own chat`);
  }
  // The wake's turn links only when the messages are this wake's.
  const inWake = wake && flag.ids.every((id) => wake.ids.includes(id));
  return { messageIds: flag.ids, ...(inWake ? { wakeRunId: wake.runId } : {}), agent };
}

/** The user's words of a source, joined from its rows (a gone row reads as missing). */
export async function sourceMessages(s: TaskSource): Promise<OriginMessage[]> {
  await joinSources([s]);
  return s.messages ?? [];
}

/** Join every source's rows in ONE query, and set `messages` and `link`. A failed read leaves the
 *  references alone: the source still shows its ids and link. */
export async function joinSources(sources: TaskSource[]): Promise<void> {
  const ids = [...new Set(sources.flatMap((s) => s.messageIds))];
  if (!ids.length) return;
  const rows = await db.originRows(ids).catch(() => undefined);
  for (const s of sources) {
    s.link = sourceLink(s);
    if (rows) s.messages = joinOrigin(s.messageIds, rows).map((m) => (m.text !== undefined ? { ...m, text: ownWords(m.text) } : m));
  }
}
