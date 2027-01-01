// The task store (docs/design/task-first.md; tables: server/db.ts step 20261213-task; pure rules:
// shared/tasks.ts). Every query goes through db.withRetry. An agent session is a `workstream` row:
// a worker's branch, or a named agent's row under `@orca`. PR state is read from `pr_state` only
// (prSync owns it); nothing here calls GitHub.
import * as db from "./db";
import * as agents from "./agents";
import { joinSources } from "./taskSource";
import { agentBranch } from "../shared/agents";
import { ORCHESTRATOR_REPO } from "../web/src/workstream";
import { ERRAND_REPO } from "../shared/errands";
import {
  agentText, branchPrCounts, closedMark, doneRefusal, linkPrRefusal, parseAgentRef, secondAgentNote, splitTaskText, taskPrHolder, taskAgentChat, parsePrRef, parseTaskKind, parseTaskStatus, statusLabel, taskProblems, taskRef, taskShownState,
  type Task, type TaskAgentLink, type TaskKind, type TaskOrigin, type TaskPrLink, type TaskStatus, type TaskView,
} from "../shared/tasks";
import { splitSource, withSource, type TaskSource } from "../shared/taskSource";

const user = () => db.currentUser();

/** A refusal written for the model (or the page) to act on. `status` is the HTTP answer. */
export class TaskError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Row = {
  id: string | number; title: string; text: string; kind: TaskKind; repo: string | null; status: TaskStatus; owner_agent: string | null;
  origin: TaskOrigin; note: string | null; report: string | null; created_at: string | number; updated_at: string | number; done_at: string | number | null;
};
// The stored text holds the source marker (shared/taskSource.ts); the task's text never shows it.
const toTask = (r: Row): Task => ({
  id: Number(r.id), title: r.title, ...splitSource(closedMark.split(r.text).stored), ...(closedMark.split(r.text).closed ? { closed: true } : {}), kind: r.kind, status: r.status, origin: r.origin,
  ...(r.repo ? { repo: r.repo } : {}), ...(r.owner_agent ? { owner: r.owner_agent } : {}),
  ...(r.note ? { note: r.note } : {}), ...(r.report ? { report: r.report } : {}),
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), ...(r.done_at !== null ? { doneAt: Number(r.done_at) } : {}),
});

/** The PR rows of tasks: explicit task_pr links, and the PRs of each live agent's branch. A branch PR
 *  another task links explicitly is that task's (one PR per task: a split PR leaves the first task). */
async function prRows(sql: Bun.SQL, ids: number[]): Promise<{ linkRows: Record<string, unknown>[]; branchRows: Record<string, unknown>[] }> {
  return {
    linkRows: await sql`
      SELECT tp.task_id, tp.repo, tp.number, p.state, p.title, p.url, p.branch
      FROM task_pr tp LEFT JOIN pr_state p ON p.user_id = tp.user_id AND p.repo = tp.repo AND p.number = tp.number
      WHERE tp.task_id IN ${sql(ids)} ORDER BY tp.linked_at, tp.number` as Record<string, unknown>[],
    // A live agent's branch delivers too (chorca's taskBranchPrUrls). A closed agent's PRs were
    // linked when it closed (the backfill); its branch may be reused by new work.
    branchRows: await sql`
      SELECT ta.task_id, p.repo, p.number, p.state, p.title, p.url, p.branch, p.merged_at, p.closed_at
      FROM task_agent ta JOIN workstream w ON w.id = ta.workstream_id
      JOIN pr_state p ON p.user_id = w.user_id AND p.repo = w.repo AND p.branch = w.branch
      WHERE ta.task_id IN ${sql(ids)} AND w.repo <> ${ORCHESTRATOR_REPO} AND w.repo <> ${ERRAND_REPO} AND w.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM task_pr x WHERE x.user_id = p.user_id AND x.repo = p.repo AND x.number = p.number AND x.task_id <> ta.task_id)
      ORDER BY p.number` as Record<string, unknown>[],
  };
}

const opt = (v: unknown) => (v === null || v === undefined ? undefined : String(v));

/** One task's PRs from `prRows`: the explicit links first, then the branch PRs that count. */
function prsOf(t: Task, { linkRows, branchRows }: Awaited<ReturnType<typeof prRows>>): TaskPrLink[] {
  const prs: TaskPrLink[] = linkRows.filter((r) => Number(r.task_id) === t.id).map((r) => ({
    repo: String(r.repo), number: Number(r.number), via: "link" as const,
    ...(opt(r.state) ? { state: opt(r.state) } : {}), ...(opt(r.title) ? { title: opt(r.title) } : {}),
    ...(opt(r.url) ? { url: opt(r.url) } : {}), ...(opt(r.branch) ? { branch: opt(r.branch) } : {}),
  }));
  for (const r of branchRows.filter((x) => Number(x.task_id) === t.id)) {
    if (prs.some((p) => p.repo === r.repo && p.number === Number(r.number))) continue;
    const pr = { state: String(r.state), ...(r.merged_at !== null ? { mergedAt: Number(r.merged_at) } : {}), ...(r.closed_at !== null ? { closedAt: Number(r.closed_at) } : {}) };
    if (!branchPrCounts(pr, t.createdAt)) continue;
    prs.push({ repo: String(r.repo), number: Number(r.number), state: String(r.state), title: String(r.title ?? ""), url: String(r.url ?? ""), branch: String(r.branch), via: "branch" });
  }
  return prs;
}

/** Add the agents, the PRs and the shown state to tasks, in three queries for the whole list. */
async function views(tasks: Task[]): Promise<TaskView[]> {
  if (!tasks.length) return [];
  const ids = tasks.map((t) => t.id);
  const { agentRows, rows } = await db.withRetry(async (sql) => ({
    agentRows: await sql`
      SELECT ta.task_id, ta.workstream_id, ta.linked_at, ta.linked_by, w.repo, w.branch, w.archived_at
      FROM task_agent ta JOIN workstream w ON w.id = ta.workstream_id
      WHERE ta.task_id IN ${sql(ids)} ORDER BY ta.linked_at, ta.workstream_id` as Record<string, unknown>[],
    rows: await prRows(sql, ids),
  }));
  await joinSources(tasks.flatMap((t) => (t.source ? [t.source] : [])));
  return tasks.map((t) => {
    const agentsOf: TaskAgentLink[] = agentRows.filter((r) => Number(r.task_id) === t.id).map((r) => ({
      workstreamId: Number(r.workstream_id), repo: String(r.repo), branch: String(r.branch ?? ""), archived: r.archived_at !== null,
      linkedAt: Number(r.linked_at), linkedBy: String(r.linked_by), chat: taskAgentChat({ repo: String(r.repo), branch: String(r.branch ?? "") }),
    }));
    const prs = prsOf(t, rows);
    return { ...t, agents: agentsOf, prs, shown: taskShownState(t, prs) };
  });
}

/** One task with its links, or undefined. */
export async function get(id: number): Promise<TaskView | undefined> {
  const rows = await db.withRetry((sql) => sql`SELECT * FROM task WHERE user_id = ${user()} AND id = ${id}` as Promise<Row[]>);
  return rows.length ? (await views([toTask(rows[0]!)]))[0] : undefined;
}
async function must(id: number): Promise<TaskView> {
  const t = await get(id);
  if (!t) throw new TaskError(`no task ${taskRef(id)}`, 404);
  return t;
}

export type ListFilter = { all?: boolean; status?: TaskStatus; kind?: TaskKind; repo?: string; owner?: string; limit?: number };

/** Tasks, newest change first. Open ones (SHOWN state not done and not closed without delivery)
 *  unless `all` or a `status` — a status filter also matches the shown state, not the stored one,
 *  so a stored-done task still awaiting its PR reads as its shown state, not "done"
 *  (docs/design/task-first.md §5). A task closed with no delivery is finished too: it never comes
 *  back as open work. The shown state needs the PR join `views()` does, so the filter runs after
 *  it; the limit is applied after the filter too (kind/repo/owner, which do not depend on PRs,
 *  still narrow the SQL query). */
export async function list(f: ListFilter = {}): Promise<TaskView[]> {
  const rows = await db.withRetry((sql) => sql`
    SELECT * FROM task WHERE user_id = ${user()}
      AND (${f.kind ?? null}::text IS NULL OR kind = ${f.kind ?? null})
      AND (${f.repo ?? null}::text IS NULL OR repo = ${f.repo ?? null})
      AND (${f.owner ?? null}::text IS NULL OR owner_agent = ${f.owner ?? null})
    ORDER BY updated_at DESC, id DESC` as Promise<Row[]>);
  const views_ = await views(rows.map(toTask));
  const open = f.status ? (t: TaskView) => t.shown === statusLabel(f.status!) : f.all ? () => true : (t: TaskView) => t.shown !== "done" && t.shown !== "closed without delivery";
  return views_.filter(open).slice(0, f.limit ?? 200);
}

export type NewTask = { title: string; text?: string; kind?: unknown; repo?: string; owner?: string; status?: unknown; origin?: TaskOrigin; source?: TaskSource };

/** Make a task. Pending unless a status is given. */
export async function create(input: NewTask, now = Date.now()): Promise<TaskView> {
  const problems = taskProblems({ title: input.title, kind: input.kind, status: input.status }, { needTitle: true });
  if (problems.length) throw new TaskError(problems.join("; "));
  const status = input.status === undefined ? "pending" : parseTaskStatus(input.status)!;
  if (status === "done") throw new TaskError("a new task cannot be done: make it, then run orca task done");
  if (input.owner) await mustBeAgent(input.owner);
  const kind = input.kind === undefined ? "code" : parseTaskKind(input.kind)!;
  const [row] = await db.withRetry((sql) => sql`
    INSERT INTO task (user_id, title, text, kind, repo, status, owner_agent, origin, created_at, updated_at)
    VALUES (${user()}, ${input.title.trim()}, ${withSource(input.text?.trim() ?? "", input.source)}, ${kind}, ${input.repo || null}, ${status}, ${input.owner || null},
      ${input.origin ?? "user"}, ${now}, ${now})
    RETURNING *` as Promise<Row[]>);
  return (await views([toTask(row!)]))[0]!;
}

export type TaskPatch = { title?: string; text?: string; kind?: unknown; repo?: string | null; owner?: string | null; status?: unknown; note?: string; report?: string; noPr?: boolean; closed?: boolean };

/** Change a task. A move to done needs a delivery record (`doneRefusal`) unless it closes the task
 *  (`closed`); a move away clears done_at and the closed mark. */
export async function update(id: number, patch: TaskPatch, now = Date.now()): Promise<TaskView> {
  const problems = taskProblems({ ...(patch.title !== undefined ? { title: patch.title } : {}), kind: patch.kind, status: patch.status });
  if (patch.title !== undefined && !patch.title.trim()) problems.unshift("--title cannot be empty");
  if (problems.length) throw new TaskError(problems.join("; "));
  const t = await must(id);
  const status = patch.status === undefined ? t.status : parseTaskStatus(patch.status)!;
  const report = patch.report !== undefined ? patch.report.trim() : t.report;
  const closed = status === "done" && (patch.closed ?? t.closed ?? false);
  if (status === "done" && t.status !== "done" && !closed) {
    const refusal = doneRefusal({ prs: t.prs.length, report, noPr: patch.noPr });
    if (refusal) throw new TaskError(refusal);
  }
  if (patch.owner) await mustBeAgent(patch.owner);
  const kind = patch.kind === undefined ? t.kind : parseTaskKind(patch.kind)!;
  const doneAt = status === "done" ? (t.doneAt ?? now) : null;
  await db.withRetry((sql) => sql`
    UPDATE task SET
      title = ${patch.title?.trim() ?? t.title}, text = ${closedMark.with(withSource(patch.text !== undefined ? patch.text.trim() : t.text, t.source), closed)}, kind = ${kind},
      repo = ${patch.repo !== undefined ? patch.repo || null : t.repo ?? null},
      owner_agent = ${patch.owner !== undefined ? patch.owner || null : t.owner ?? null},
      status = ${status}, note = ${patch.note !== undefined ? patch.note.trim() || null : t.note ?? null}, report = ${report || null},
      done_at = ${doneAt}, updated_at = ${now}
    WHERE user_id = ${user()} AND id = ${id}`);
  return must(id);
}

/** The tasks that hold a PR: an explicit link, or a live agent on its branch. */
export async function idsForPr(repo: string, number: number, branch: string): Promise<number[]> {
  const rows = await db.withRetry((sql) => sql`
    SELECT task_id FROM task_pr WHERE user_id = ${user()} AND repo = ${repo} AND number = ${number}
    UNION SELECT ta.task_id FROM task_agent ta JOIN workstream w ON w.id = ta.workstream_id
    WHERE w.user_id = ${user()} AND w.repo = ${repo} AND w.branch = ${branch} AND w.archived_at IS NULL` as Promise<{ task_id: string | number }[]>);
  return rows.map((r) => Number(r.task_id));
}

/** Pending tasks move to in progress: an agent started on them. Done ones stay done. */
export async function markStarted(ids: number[], now = Date.now()): Promise<void> {
  if (!ids.length) return;
  await db.withRetry((sql) => sql`
    UPDATE task SET status = 'in_progress', updated_at = ${now} WHERE user_id = ${user()} AND id IN ${sql(ids)} AND status = 'pending'`);
}

/** Throw unless every id names a task. Before a spawn or a send, so a typo stops nothing half done. */
export async function mustExist(ids: number[]): Promise<void> {
  if (!ids.length) return;
  const rows = await db.withRetry((sql) => sql`SELECT id FROM task WHERE user_id = ${user()} AND id IN ${sql(ids)}` as Promise<{ id: string | number }[]>);
  const found = new Set(rows.map((r) => Number(r.id)));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new TaskError(`no task ${missing.map(taskRef).join(", ")} (orca task list)`, 404);
}

async function mustBeAgent(name: string): Promise<void> {
  if (!(await agents.get(name))) throw new TaskError(`"${name}" is not a named agent (orca agent list)`);
}

/** The workstream row of an agent ref: a named agent's row, else the live row of `<repo>/<branch>`,
 *  else its newest closed one. Never makes a row for a typo. */
export async function resolveAgent(ref: string): Promise<{ workstreamId: number; repo: string; branch: string }> {
  const a = parseAgentRef(ref);
  if (!a) throw new TaskError(`--agent must be a named agent (chief) or <repo>/<branch> (got "${ref}")`);
  if ("name" in a) {
    const def = await agents.get(a.name);
    if (!def) throw new TaskError(`"${a.name}" is not a named agent (orca agent list); a worker is <repo>/<branch>`);
    const branch = agentBranch(def.name);
    return { workstreamId: await db.workstreamId(ORCHESTRATOR_REPO, branch), repo: ORCHESTRATOR_REPO, branch };
  }
  const rows = await db.withRetry((sql) => sql`
    SELECT id FROM workstream WHERE user_id = ${user()} AND repo = ${a.repo} AND branch = ${a.branch}
    ORDER BY (archived_at IS NULL) DESC, created_at DESC LIMIT 1` as Promise<{ id: string | number }[]>);
  if (!rows.length) throw new TaskError(`no agent session ${a.repo}/${a.branch} (orca board lists them)`, 404);
  return { workstreamId: Number(rows[0]!.id), ...a };
}

export type LinkInput = { agents?: string[]; prs?: string[]; remove?: boolean; force?: boolean; by: string; defaultRepo?: string };

/** Link (or unlink) agents and PRs to a task. With both, each agent links to each PR too (agent_pr):
 *  one PR may belong to many agents, one agent may have many PRs. One PR per task: a PR on a task
 *  that has another open or merged PR, or two new PRs at once, is refused unless `force` (a takeover). */
export async function link(id: number, input: LinkInput, now = Date.now()): Promise<TaskView> {
  const t = await must(id);
  const prs = (input.prs ?? []).map((p) => {
    const ref = parsePrRef(p, input.defaultRepo);
    if (!ref) throw new TaskError(`--pr must be <repo>#<number> (got "${p}")`);
    return ref;
  });
  if (!input.remove && !input.force) {
    const fresh = prs.filter((p, i) => !t.prs.some((x) => x.repo === p.repo && x.number === p.number) && prs.findIndex((x) => x.repo === p.repo && x.number === p.number) === i);
    for (const p of fresh) {
      const holder = taskPrHolder(t.prs, p);
      if (holder) throw new TaskError(linkPrRefusal(id, holder, p));
    }
    if (fresh.length > 1) {
      const refs = fresh.map((p) => `${p.repo}#${p.number}`);
      throw new TaskError(`refused: one PR per task, and ${refs.join(", ")} are ${refs.length} PRs. Link ${refs[0]} to ${taskRef(id)}; `
        + `make a new task for each other PR (orca task add --title "…", then orca task link <new id> --pr <repo>#<n>), or give --force to link them all to ${taskRef(id)}`);
    }
  }
  const sessions = await Promise.all((input.agents ?? []).map(resolveAgent));
  if (!prs.length && !sessions.length) throw new TaskError("name what to link: --agent <name or repo/branch> and/or --pr <repo>#<n>");
  await db.withRetry((sql) => sql.begin(async (tx: Bun.SQL) => {
    for (const s of sessions) {
      if (input.remove) await tx`DELETE FROM task_agent WHERE task_id = ${id} AND workstream_id = ${s.workstreamId}`;
      else await tx`INSERT INTO task_agent (user_id, task_id, workstream_id, linked_at, linked_by) VALUES (${user()}, ${id}, ${s.workstreamId}, ${now}, ${input.by}) ON CONFLICT DO NOTHING`;
    }
    for (const p of prs) {
      if (input.remove) await tx`DELETE FROM task_pr WHERE task_id = ${id} AND repo = ${p.repo} AND number = ${p.number}`;
      else await tx`INSERT INTO task_pr (user_id, task_id, repo, number, linked_at, linked_by) VALUES (${user()}, ${id}, ${p.repo}, ${p.number}, ${now}, ${input.by}) ON CONFLICT DO NOTHING`;
      for (const s of sessions) {
        if (input.remove) await tx`DELETE FROM agent_pr WHERE workstream_id = ${s.workstreamId} AND repo = ${p.repo} AND number = ${p.number}`;
        else await tx`INSERT INTO agent_pr (user_id, workstream_id, repo, number, linked_at, linked_by) VALUES (${user()}, ${s.workstreamId}, ${p.repo}, ${p.number}, ${now}, ${input.by}) ON CONFLICT DO NOTHING`;
      }
    }
    await tx`UPDATE task SET updated_at = ${now} WHERE user_id = ${user()} AND id = ${id}`;
  }));
  return must(id);
}

/** Link a workstream to tasks (spawn and send). Makes the live row if it is not there yet. One agent
 *  per task is the aim, not a rule: a task that has another live agent still links, and the answer
 *  is a note for the verb to print ("" when there is none). */
export async function linkWorkstream(ids: number[], repo: string, branch: string, by: string, now = Date.now()): Promise<string> {
  if (!ids.length) return "";
  const ws = await db.workstreamId(repo, branch);
  const others = await db.withRetry(async (sql) => {
    for (const id of ids) await sql`INSERT INTO task_agent (user_id, task_id, workstream_id, linked_at, linked_by) VALUES (${user()}, ${id}, ${ws}, ${now}, ${by}) ON CONFLICT DO NOTHING`;
    await sql`UPDATE task SET updated_at = ${now} WHERE user_id = ${user()} AND id IN ${sql(ids)}`;
    return await sql`
      SELECT ta.task_id, w.repo, w.branch FROM task_agent ta JOIN workstream w ON w.id = ta.workstream_id
      WHERE ta.task_id IN ${sql(ids)} AND ta.workstream_id <> ${ws} AND w.archived_at IS NULL ORDER BY ta.task_id, ta.linked_at` as { task_id: string | number; repo: string; branch: string }[];
  });
  await markStarted(ids, now);
  return ids.map((id) => secondAgentNote(id, others.filter((r) => Number(r.task_id) === id).map((r) => agentText({ repo: r.repo, branch: r.branch, archived: false })))).join("");
}

/** What `placePr` did with a PR: the tasks it linked to, or the task it made for it. */
export type PrPlacement = { linked: number[]; split?: { id: number; from: number } };

/** One PR per task. Place a branch's PR on the tasks its workstream is linked to (in `tx`, under a
 *  lock per PR): link it to each such task that has no other open or merged PR. When every such task
 *  has one, make ONE new task for it (title from the PR; kind, source and owner from the first task;
 *  the text links back), unless the PR is linked to a task already or does not count for the first
 *  task (an old PR on a reused branch). */
async function placePr(tx: Bun.SQL, repo: string, branch: string, number: number, by: string, now: number): Promise<PrPlacement> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`orca-task-pr:${user()}:${repo}#${number}`}))`;
  const taskRows = await tx`
    SELECT DISTINCT t.* FROM task t JOIN task_agent ta ON ta.task_id = t.id JOIN workstream w ON w.id = ta.workstream_id
    WHERE w.user_id = ${user()} AND w.repo = ${repo} AND w.branch = ${branch} ORDER BY t.id` as Row[];
  if (!taskRows.length) return { linked: [] };
  const linkedTo = new Set((await tx`SELECT task_id FROM task_pr WHERE user_id = ${user()} AND repo = ${repo} AND number = ${number}` as { task_id: string | number }[]).map((r) => Number(r.task_id)));
  const candidates = taskRows.map(toTask).filter((t) => !linkedTo.has(t.id));
  if (!candidates.length) return { linked: [] };
  const rows = await prRows(tx, candidates.map((t) => t.id));
  const free = candidates.filter((t) => !taskPrHolder(prsOf(t, rows), { repo, number }));
  const linkTo = async (id: number) => {
    await tx`INSERT INTO task_pr (user_id, task_id, repo, number, linked_at, linked_by) VALUES (${user()}, ${id}, ${repo}, ${number}, ${now}, ${by}) ON CONFLICT DO NOTHING`;
    await tx`UPDATE task SET updated_at = ${now} WHERE user_id = ${user()} AND id = ${id}`;
  };
  if (free.length) {
    for (const t of free) await linkTo(t.id);
    return { linked: free.map((t) => t.id) };
  }
  if (linkedTo.size) return { linked: [] };
  const first = candidates[0]!;
  const [pr] = await tx`SELECT state, title, merged_at, closed_at FROM pr_state WHERE user_id = ${user()} AND repo = ${repo} AND number = ${number}` as Record<string, unknown>[];
  const settled = pr ? { state: String(pr.state), ...(pr.merged_at !== null ? { mergedAt: Number(pr.merged_at) } : {}), ...(pr.closed_at !== null ? { closedAt: Number(pr.closed_at) } : {}) } : { state: "OPEN" };
  if (!branchPrCounts(settled, first.createdAt)) return { linked: [] };
  const title = (String(pr?.title ?? "").trim() || `${repo}#${number}`).slice(0, 200);
  const [made] = await tx`
    INSERT INTO task (user_id, title, text, kind, repo, status, owner_agent, origin, created_at, updated_at)
    VALUES (${user()}, ${title}, ${withSource(splitTaskText(first, { repo, number }), first.source)}, ${first.kind}, ${repo}, 'in_progress', ${first.owner ?? null}, 'agent', ${now}, ${now})
    RETURNING id` as { id: string | number }[];
  const id = Number(made!.id);
  await linkTo(id);
  return { linked: [id], split: { id, from: first.id } };
}

/** Link a PR to the tasks a branch's workstream (live or archived) is linked to: `agent_pr` and
 *  `task_pr` (one PR per task: `placePr`), so a task still shows its delivery once the workstream
 *  archives and the live branch-join (`views`'s `branchRows`) no longer sees it. Called when Orca
 *  opens the PR (autoPr) and when the board first sees one on the branch (prSync) — a no-op where
 *  no task is linked. */
export async function linkPrToTasks(repo: string, branch: string, number: number, by: string, now = Date.now()): Promise<PrPlacement> {
  return db.withRetry((sql) => sql.begin(async (tx: Bun.SQL) => {
    await tx`
      INSERT INTO agent_pr (user_id, workstream_id, repo, number, linked_at, linked_by)
      SELECT w.user_id, w.id, ${repo}, ${number}, ${now}, ${by}
      FROM workstream w JOIN task_agent ta ON ta.workstream_id = w.id
      WHERE w.user_id = ${user()} AND w.repo = ${repo} AND w.branch = ${branch}
      ON CONFLICT DO NOTHING`;
    return placePr(tx, repo, branch, number, by, now);
  }));
}

/** An open PR that a task of the branch's live workstream already has (one PR per task): a linked
 *  PR, or the open PR of another live agent's branch. autoPr opens no second PR then. */
export async function openTaskPr(repo: string, branch: string): Promise<{ task: number; repo: string; number: number } | undefined> {
  return db.withRetry(async (sql) => {
    const taskRows = await sql`
      SELECT DISTINCT t.* FROM task t JOIN task_agent ta ON ta.task_id = t.id JOIN workstream w ON w.id = ta.workstream_id
      WHERE w.user_id = ${user()} AND w.repo = ${repo} AND w.branch = ${branch} AND w.archived_at IS NULL ORDER BY t.id` as Row[];
    if (!taskRows.length) return undefined;
    const ts = taskRows.map(toTask);
    const rows = await prRows(sql, ts.map((t) => t.id));
    for (const t of ts) {
      const pr = prsOf(t, rows).find((p) => p.state?.toUpperCase() === "OPEN");
      if (pr) return { task: t.id, repo: pr.repo, number: pr.number };
    }
    return undefined;
  });
}

/** Catch up every task-linked workstream whose branch has a PR with no `agent_pr` / `task_pr` link
 *  yet: a task linked (or a workstream archived) before `linkPrToTasks` existed. Run once at
 *  startup (primary.whenUp), so an old task shows the right state without a manual `orca task
 *  link`. Each PR goes through `placePr`, so the sweep keeps one PR per task too. Idempotent: a
 *  rerun links nothing new. Returns how many tasks got a new PR link (a new task counts). */
export async function sweepPrLinks(by: string, now = Date.now()): Promise<number> {
  const pending = await db.withRetry(async (sql) => {
    await sql`
      INSERT INTO agent_pr (user_id, workstream_id, repo, number, linked_at, linked_by)
      SELECT DISTINCT w.user_id, w.id, p.repo, p.number, ${now}, ${by}
      FROM workstream w JOIN task_agent ta ON ta.workstream_id = w.id
      JOIN pr_state p ON p.user_id = w.user_id AND p.repo = w.repo AND p.branch = w.branch
      WHERE w.user_id = ${user()} AND NOT EXISTS (SELECT 1 FROM agent_pr x WHERE x.workstream_id = w.id AND x.repo = p.repo AND x.number = p.number)
      ON CONFLICT DO NOTHING`;
    return await sql`
      SELECT DISTINCT p.repo, w.branch, p.number
      FROM workstream w JOIN task_agent ta ON ta.workstream_id = w.id
      JOIN pr_state p ON p.user_id = w.user_id AND p.repo = w.repo AND p.branch = w.branch
      WHERE w.user_id = ${user()} AND NOT EXISTS (SELECT 1 FROM task_pr x WHERE x.task_id = ta.task_id AND x.repo = p.repo AND x.number = p.number)
      ORDER BY p.number` as { repo: string; branch: string; number: string | number }[];
  });
  const touched = new Set<number>();
  for (const r of pending) {
    const placed = await db.withRetry((sql) => sql.begin((tx: Bun.SQL) => placePr(tx, r.repo, r.branch, Number(r.number), by, now)));
    for (const id of placed.linked) touched.add(id);
  }
  return touched.size;
}

/** An agent session's tasks and PRs: its agent_pr rows plus the PRs of its own branch. */
export async function forAgent(repo: string, branch: string): Promise<{ tasks: TaskView[]; prs: { repo: string; number: number; state: string; title: string; via: "link" | "branch" }[] }> {
  const { taskRows, prRows } = await db.withRetry(async (sql) => {
    const ws = await sql`SELECT id FROM workstream WHERE user_id = ${user()} AND repo = ${repo} AND branch = ${branch} ORDER BY (archived_at IS NULL) DESC, created_at DESC LIMIT 1` as { id: string | number }[];
    const wsId = ws.length ? Number(ws[0]!.id) : -1;
    return {
      taskRows: await sql`SELECT t.* FROM task t JOIN task_agent ta ON ta.task_id = t.id WHERE ta.workstream_id = ${wsId} ORDER BY t.updated_at DESC` as Row[],
      prRows: await sql`
        SELECT a.repo, a.number, COALESCE(p.state, '') AS state, COALESCE(p.title, '') AS title, 'link' AS via
        FROM agent_pr a LEFT JOIN pr_state p ON p.user_id = a.user_id AND p.repo = a.repo AND p.number = a.number WHERE a.workstream_id = ${wsId}
        UNION
        SELECT p.repo, p.number, p.state, p.title, 'branch' AS via FROM pr_state p
        WHERE p.user_id = ${user()} AND p.repo = ${repo} AND p.branch = ${branch} AND p.repo <> ${ORCHESTRATOR_REPO}` as Record<string, unknown>[],
    };
  });
  const prs = new Map<string, { repo: string; number: number; state: string; title: string; via: "link" | "branch" }>();
  for (const r of prRows) {
    const key = `${r.repo}#${r.number}`;
    if (!prs.has(key) || r.via === "link") prs.set(key, { repo: String(r.repo), number: Number(r.number), state: String(r.state), title: String(r.title), via: r.via === "link" ? "link" : "branch" });
  }
  return { tasks: await views(taskRows.map(toTask)), prs: [...prs.values()].sort((a, b) => a.number - b.number) };
}
