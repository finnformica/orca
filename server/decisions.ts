// A task's decisions (POC of chorca's decision tree; table task_decision, named step
// 20261213-task-decision; pure rules shared/taskDecisions.ts). Agents write by the `## Decisions`
// lines of a final reply (`recordFromRun`, from index.ts's run-finished hook); the user writes by
// the task page's choice (`choose`, POST /api/tasks/<id>/decisions/<uid>/choose). After a choice,
// ONE message goes to the agent that recorded the decision: a follow-up on its worker or errand,
// else a report to the task's owner (or the default agent) when that session is gone.
import * as db from "./db";
import * as verbs from "./verbs";
import * as errands from "./errands";
import * as orchestrator from "./orchestrator";
import * as tasks from "./tasks";
import { loadConfig } from "./config";
import type { AgentOutcome } from "../shared/agent";
import { ORCHESTRATOR_REPO } from "../web/src/workstream";
import { ERRAND_REPO, errandTaskId } from "../shared/errands";
import { taskRef } from "../shared/tasks";
import {
  DECISION_LIMITS, applyChoice, chooseRefusal, decisionsUnder, parseDecisionLines, redoMessage, underOption,
  type ParsedDecision, type TaskDecision,
} from "../shared/taskDecisions";

const user = () => db.currentUser();

type Row = {
  id: string | number; question: string; options: unknown; chosen: string; why: string | null; under_uid: string | null; under_option: string | null;
  operator_at: string | number | null; operator_was: string | null; proposed: boolean; started: unknown; created_at: string | number; updated_at: string | number;
  repo: string | null; branch: string | null; archived_at: string | number | null;
};
const json = (v: unknown): unknown => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return undefined; } };
const toDecision = (r: Row): TaskDecision => ({
  uid: `d${r.id}`, question: r.question, options: Array.isArray(json(r.options)) ? (json(r.options) as unknown[]).map(String) : [], chosen: r.chosen,
  ...(r.why ? { why: r.why } : {}), ...(r.under_uid ? { under: { uid: r.under_uid, ...(r.under_option ? { option: r.under_option } : {}) } } : {}),
  ...(r.operator_at !== null ? { operator: { at: Number(r.operator_at), ...(r.operator_was ? { was: r.operator_was } : {}) } } : {}),
  ...(r.proposed ? { proposed: true } : {}), ...(Array.isArray(json(r.started)) ? { started: json(r.started) as TaskDecision["started"] } : {}),
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  ...(r.repo ? { agent: { repo: r.repo, branch: r.branch ?? "", ...(r.archived_at !== null ? { archived: true } : {}) } } : {}),
});
const idOf = (uid: string): number | undefined => (/^d\d+$/.test(uid) ? Number(uid.slice(1)) : undefined);

/** A task's decisions, oldest first. */
export async function list(taskId: number): Promise<TaskDecision[]> {
  const rows = await db.withRetry((sql) => sql`
    SELECT d.*, w.repo, w.branch, w.archived_at FROM task_decision d LEFT JOIN workstream w ON w.id = d.workstream_id
    WHERE d.user_id = ${user()} AND d.task_id = ${taskId} ORDER BY d.created_at, d.id` as Promise<Row[]>);
  return rows.map(toDecision);
}

/** Store a finished run's decision lines on every task its session is linked to. A named agent's
 *  run is skipped (its row links many tasks). Never throws: a history write must not break a run. */
export async function recordFromRun(run: { options: { repo?: string; branch?: string }; structured?: AgentOutcome }, now = Date.now()): Promise<number> {
  const { repo, branch } = run.options;
  if (!repo || !branch || repo === ORCHESTRATOR_REPO) return 0;
  const parsed = parseDecisionLines(run.structured?.decisions ?? []);
  if (!parsed.length) return 0;
  try {
    const links = await db.withRetry((sql) => sql`
      SELECT ta.task_id, w.id AS ws FROM workstream w JOIN task_agent ta ON ta.workstream_id = w.id
      WHERE w.user_id = ${user()} AND w.repo = ${repo} AND w.branch = ${branch} AND w.archived_at IS NULL` as Promise<{ task_id: string | number; ws: string | number }[]>);
    let n = 0;
    for (const l of links) n += await store(Number(l.task_id), Number(l.ws), parsed, now);
    return n;
  } catch (e) {
    db.logUnlessDown("orca: decisions not recorded")(e);
    return 0;
  }
}

/** Write parsed decisions on one task, in one transaction. The same question under the same parent
 *  updates the record; a choice the user made is never changed; at most 60 per task. */
export async function store(taskId: number, workstreamId: number | null, parsed: ParsedDecision[], now = Date.now()): Promise<number> {
  return db.withRetry((sql) => sql.begin(async (tx: Bun.SQL) => {
    const existing = (await tx`
      SELECT d.*, NULL AS repo, NULL AS branch, NULL AS archived_at FROM task_decision d
      WHERE d.user_id = ${user()} AND d.task_id = ${taskId} ORDER BY d.created_at, d.id` as Row[]).map(toDecision);
    const uids: (string | undefined)[] = [];
    let written = 0;
    for (const [i, p] of parsed.entries()) {
      let under: { uid: string; option?: string } | undefined;
      if (p.under?.line !== undefined && p.under.line >= 1 && p.under.line <= i && uids[p.under.line - 1]) {
        under = { uid: uids[p.under.line - 1]!, option: underOption(p.under, parsed[p.under.line - 1]!.options) };
      } else if (p.under?.uid) {
        const parent = existing.find((d) => d.uid === p.under!.uid);
        if (parent) under = { uid: parent.uid, option: underOption(p.under, parent.options) };
      }
      const same = existing.find((d) => d.question.trim().toLowerCase() === p.question.trim().toLowerCase()
        && (d.under?.uid ?? null) === (under?.uid ?? null) && (d.under?.option ?? null) === (under?.option ?? null));
      if (same) {
        uids.push(same.uid);
        if (same.operator) continue; // the user's choice is fixed
        await tx`UPDATE task_decision SET options = ${JSON.stringify(p.options)}::jsonb, chosen = ${p.chosen}, why = ${p.why ?? null},
          workstream_id = ${workstreamId}, updated_at = ${now} WHERE id = ${idOf(same.uid)!}`;
        written++;
        continue;
      }
      if (existing.length >= DECISION_LIMITS.perTask) { uids.push(undefined); continue; }
      const [row] = await tx`
        INSERT INTO task_decision (user_id, task_id, question, options, chosen, why, under_uid, under_option, workstream_id, created_at, updated_at)
        VALUES (${user()}, ${taskId}, ${p.question}, ${JSON.stringify(p.options)}::jsonb, ${p.chosen}, ${p.why ?? null}, ${under?.uid ?? null},
          ${under?.option ?? null}, ${workstreamId}, ${now + i}, ${now + i})
        RETURNING id` as { id: string | number }[];
      const uid = `d${row!.id}`;
      uids.push(uid);
      existing.push({ uid, question: p.question, options: p.options, chosen: p.chosen, ...(under ? { under } : {}) });
      written++;
    }
    if (written) await tx`UPDATE task SET updated_at = ${now} WHERE user_id = ${user()} AND id = ${taskId}`;
    return written;
  }));
}

/** The user chose `option` on decision `uid` (an own option joins the list). Then ONE message goes
 *  to the agent: `sent` says where, or why it did not go. A failed send keeps the choice. */
export type RedoSender = (owner: string | undefined, taskId: number, uid: string, agent: TaskDecision["agent"], text: string) => Promise<string>;
export async function choose(taskId: number, uid: string, option: string, opts: { now?: number; send?: RedoSender } = {}): Promise<{ decisions: TaskDecision[]; sent: string }> {
  const now = opts.now ?? Date.now();
  const task = await tasks.get(taskId);
  if (!task) throw new tasks.TaskError(`no task ${taskRef(taskId)}`, 404);
  const all = await list(taskId);
  const before = all.find((d) => d.uid === uid);
  const refusal = chooseRefusal(before, option);
  if (refusal) throw new tasks.TaskError(refusal, before ? 400 : 404);
  const after = applyChoice(before!, option, now);
  await db.withRetry((sql) => sql`
    UPDATE task_decision SET chosen = ${after.chosen}, options = ${JSON.stringify(after.options)}::jsonb,
      operator_at = ${now}, operator_was = ${after.operator!.was ?? null}, updated_at = ${now}
    WHERE user_id = ${user()} AND task_id = ${taskId} AND id = ${idOf(uid)!}`);
  const voided = decisionsUnder(all, uid, before!.chosen);
  const text = redoMessage(taskId, before!, after.chosen, voided);
  const sent = await (opts.send ?? sendRedo)(task.owner, taskId, uid, before!.agent, text).catch((e: Error) => `Not sent: ${e.message}`);
  return { decisions: await list(taskId), sent };
}

/** Send the redo message to the session that recorded the decision. Its worker or errand gets a
 *  follow-up (a run, or queued behind the run in flight); a gone session's work goes to the owner. */
async function sendRedo(owner: string | undefined, taskId: number, uid: string, agent: TaskDecision["agent"], text: string): Promise<string> {
  const cfg = await loadConfig();
  if (agent && !agent.archived && agent.repo === ERRAND_REPO && errandTaskId(agent.branch) !== undefined) {
    const r = await errands.followUp(cfg, errandTaskId(agent.branch)!, { instruction: text });
    return r.status === "queued" ? `Queued for the errand ${agent.branch} (message #${r.queuedId}).` : `Sent to the errand ${agent.branch}.`;
  }
  const repo = agent && !agent.archived ? cfg.repos.find((r) => r.name === agent.repo) : undefined;
  if (agent && repo) {
    const home = await verbs.placement(repo, { branch: agent.branch });
    const r = home !== db.instanceName()
      ? (await orchestrator.viaInstance(cfg, home, "/api/workstreams/followup", { repo: repo.name, branch: agent.branch, instruction: text }) as { status?: string; queuedId?: number })
      : await verbs.followUp(cfg, repo, agent.branch, { instruction: text });
    return r.status === "queued" ? `Queued for ${repo.name}/${agent.branch} (message #${r.queuedId ?? "?"}).` : `Sent to ${repo.name}/${agent.branch}.`;
  }
  const who = agent ? `${agent.repo}/${agent.branch}` : "an unknown session";
  await orchestrator.report(cfg, `${text}\n\nThe session that made decision ${uid} (${who}) is closed. Send a worker to redo it: orca send --task ${taskRef(taskId)}, or orca spawn --task ${taskRef(taskId)}.`,
    `decision:${taskId}:${uid}:${Date.now()}`, owner);
  return `The session ${who} is closed: sent to ${owner ?? "the default agent"} to redo it.`;
}
