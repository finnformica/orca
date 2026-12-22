// Tasks, the unit of work (docs/design/task-first.md). Pure: the parsers of the `orca task` verbs and
// the API, the shown state a task gets from its PRs, the done rule and the text the verbs print. The
// store is server/tasks.ts; the tables are server/db.ts step 20261213-task.
import { sourceText, type TaskSource } from "./taskSource";
import type { AgentTurn } from "./agent";

export const TASK_KINDS = ["code", "research", "review", "deploy", "ops"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_STATUSES = ["pending", "in_progress", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskOrigin = "user" | "agent" | "backfill";

/** What the UI and the board show: the stored status, corrected by the PRs (`taskShownState`). */
export type TaskShownState = "pending" | "in progress" | "awaiting delivery" | "checking delivery" | "done" | "closed without delivery";

/** One agent session linked to a task: a worker's branch, a named agent's row under `@orca`, or an
 *  errand under `@errand` (shared/errands.ts). `chat` is its conversation (`taskAgentChat`). */
/** One linked agent's newest turns (GET /api/tasks/<id>/reports): the task page's outcome summary. */
export type TaskAgentTurns = {
  workstreamId: number; repo: string; branch: string;
  turns: Pick<AgentTurn, "startedAt" | "finishedAt" | "response" | "structured" | "instruction">[];
};
export type TaskAgentLink = { workstreamId: number; repo: string; branch: string; archived: boolean; linkedAt: number; linkedBy: string; chat?: string };

/** The API path of an agent session's conversation: the same `/api/turns` every chat reads. */
export const taskAgentChat = (a: Pick<TaskAgentLink, "repo" | "branch">): string =>
  `/api/turns?repo=${encodeURIComponent(a.repo)}&branch=${encodeURIComponent(a.branch)}`;
/** One PR linked to a task. `state` is pr_state's (OPEN, MERGED, CLOSED), undefined when Orca has no
 *  row for it yet. `via`: an explicit task_pr link, or the branch of a linked agent. */
export type TaskPrLink = { repo: string; number: number; state?: string; title?: string; url?: string; branch?: string; via: "link" | "branch" };

export type Task = {
  id: number; title: string; text: string; kind: TaskKind; repo?: string; status: TaskStatus; owner?: string; origin: TaskOrigin;
  note?: string; report?: string; createdAt: number; updatedAt: number; doneAt?: number;
  /** The user closed it, or its last PR closed unmerged (`closedMark`): done, delivered or not. */
  closed?: boolean;
  /** The user's message that asked for the task (shared/taskSource.ts), when it came from one. */
  source?: TaskSource;
};
export type TaskView = Task & { agents: TaskAgentLink[]; prs: TaskPrLink[]; shown: TaskShownState };

/** "12" or "t12" → 12; anything else → undefined. */
export function parseTaskId(v: unknown): number | undefined {
  const m = String(v ?? "").trim().match(/^t?(\d+)$/i);
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
/** Every `--task` value (repeatable, or one comma list) as ids. Throws on a bad one. */
export function taskIds(v: unknown): number[] {
  const raw = (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).flatMap((x) => String(x).split(","))
    .map((s) => s.trim()).filter(Boolean);
  const ids = raw.map((s) => {
    const id = parseTaskId(s);
    if (id === undefined) throw new Error(`--task must be a task id like t12 (got "${s}")`);
    return id;
  });
  return [...new Set(ids)];
}

export const taskRef = (id: number): string => `t${id}`;

/** "in progress", "in-progress" and "in_progress" are one status. */
export function parseTaskStatus(v: unknown): TaskStatus | undefined {
  const s = String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (TASK_STATUSES as readonly string[]).includes(s) ? s as TaskStatus : undefined;
}
export function parseTaskKind(v: unknown): TaskKind | undefined {
  const s = String(v ?? "").trim().toLowerCase();
  return (TASK_KINDS as readonly string[]).includes(s) ? s as TaskKind : undefined;
}
export const statusLabel = (s: TaskStatus): TaskShownState => (s === "in_progress" ? "in progress" : s);

/** A PR as `<repo>#<n>` (or `<n>` with a default repo). */
export function parsePrRef(v: unknown, defaultRepo?: string): { repo: string; number: number } | undefined {
  const s = String(v ?? "").trim();
  const m = s.match(/^(?:([^#\s]+)#)?#?(\d+)$/);
  if (!m) return undefined;
  const repo = m[1] ?? defaultRepo;
  return repo ? { repo, number: Number(m[2]) } : undefined;
}

/** An agent session as given on the command line: a named agent (`chief`), or a workstream as
 *  `<repo>/<branch>` (the form `orca spawn` and `orca board` print; a branch may hold slashes). */
export function parseAgentRef(v: unknown): { name: string } | { repo: string; branch: string } | undefined {
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  const slash = s.indexOf("/");
  if (slash < 0) return /^[a-z][a-z0-9-]{1,30}$/.test(s) ? { name: s } : undefined;
  const repo = s.slice(0, slash), branch = s.slice(slash + 1);
  return repo && branch ? { repo, branch } : undefined;
}

/** The shown state (docs/design/task-first.md §5): an open linked PR always awaits delivery, even
 *  with a report (a report cannot deliver a task whose PR is still open); else a report delivers;
 *  else the PRs decide once none is open and one merged; a done task with an open PR is awaiting
 *  delivery. */
export function taskShownState(t: Pick<Task, "status" | "report" | "closed">, prs: Pick<TaskPrLink, "state">[]): TaskShownState {
  const stored = statusLabel(t.status);
  const states = prs.map((p) => p.state?.toUpperCase());
  // A closed task is done: delivered when a PR merged or a report says so, else closed without delivery.
  if (t.closed && t.status === "done") return states.includes("MERGED") || t.report?.trim() ? "done" : "closed without delivery";
  if (states.some((s) => s !== undefined && s !== "MERGED" && s !== "CLOSED")) return t.status === "done" ? "awaiting delivery" : stored;
  if (t.report?.trim()) return "done";
  if (!prs.length) return stored;
  if (states.some((s) => s === undefined)) return t.status === "done" ? "checking delivery" : stored;
  if (states.includes("MERGED")) return "done";
  return t.status === "done" ? "closed without delivery" : stored;
}

/** The closed marker: one hidden line at the end of `task.text`, after the source marker (no
 *  schema change, like shared/taskSource.ts). The store strips it on read. */
const CLOSED_MARK = /\n*<!-- orca:closed -->\s*$/;
export const closedMark = {
  split: (stored: string): { stored: string; closed: boolean } =>
    CLOSED_MARK.test(stored) ? { stored: stored.replace(CLOSED_MARK, ""), closed: true } : { stored, closed: false },
  with: (stored: string, closed: boolean): string => {
    const body = stored.replace(CLOSED_MARK, "");
    return closed ? `${body}${body ? "\n\n" : ""}<!-- orca:closed -->` : body;
  },
};

/** Whether a PR that closed unmerged closes the task: it is not closed or done yet, and no linked PR
 *  is open, merged or not synced. */
export function closesOnPrClosed(t: Pick<TaskView, "status" | "closed" | "prs">): boolean {
  if (t.closed || t.status === "done" || !t.prs.length) return false;
  return t.prs.every((p) => p.state?.toUpperCase() === "CLOSED");
}

/** The comment Orca posts on a PR it closes because the user closed its task. */
export const taskClosedComment = (t: Pick<Task, "id" | "title">): string =>
  `Closed by Orca: the task ${taskRef(t.id)} "${t.title}" was closed.`;

/** Why `orca task done` is refused, or undefined: completion needs a delivery record (a linked PR, a
 *  report, or `--no-pr` for a task that needs no merge). */
export function doneRefusal(input: { prs: number; report?: string; noPr?: boolean }): string | undefined {
  if (input.prs > 0 || input.report?.trim() || input.noPr) return undefined;
  return "refused: a task needs a delivery record to be done. Link its PR (orca task link <id> --pr <repo>#<n>), attach a report (--report \"…\"), or say it needs no merge (--no-pr)";
}

/** Whether a PR of a linked agent's BRANCH delivers the task: open, or settled after the task was
 *  made (an old PR on a reused branch does not count). */
export const branchPrCounts = (pr: { state: string; mergedAt?: number; closedAt?: number }, taskCreatedAt: number): boolean =>
  pr.state.toUpperCase() === "OPEN" || (pr.mergedAt ?? pr.closedAt ?? 0) >= taskCreatedAt;

/** One PR per task: the PR that already delivers the task (open or merged, other than `pr`), or
 *  undefined. A closed PR or one Orca has not synced yet does not hold the task. */
export function taskPrHolder<P extends Pick<TaskPrLink, "repo" | "number" | "state">>(prs: P[], pr: { repo: string; number: number }): P | undefined {
  return prs.find((p) => !(p.repo === pr.repo && p.number === pr.number) && ["OPEN", "MERGED"].includes(p.state?.toUpperCase() ?? ""));
}

/** Why `orca task link --pr` refuses a second PR: it names the new-task path and `--force`. */
export function linkPrRefusal(taskId: number, holder: Pick<TaskPrLink, "repo" | "number" | "state">, pr: { repo: string; number: number }): string {
  const ref = `${pr.repo}#${pr.number}`;
  return `refused: ${taskRef(taskId)} already has PR ${holder.repo}#${holder.number} (${holder.state?.toLowerCase() ?? "linked"}). One PR per task: `
    + `make a new task for ${ref} (orca task add --title "…", then orca task link <new id> --pr ${ref}), or give --force to link it to ${taskRef(taskId)} anyway`;
}

/** The text of the task Orca makes for a second PR: a link back to the first task. */
export const splitTaskText = (first: Pick<Task, "id" | "title">, pr: { repo: string; number: number }): string =>
  `Split from ${taskRef(first.id)} "${first.title}": one PR per task, so ${pr.repo}#${pr.number} has its own task.`;

/** The verb answer's note when a task gets a second live agent. Allowed, only said. */
export const secondAgentNote = (taskId: number, others: string[]): string =>
  others.length ? ` Note: ${taskRef(taskId)} now has ${others.length + 1} agents (also ${others.join(", ")}); the aim is one agent per task.` : "";

/** Validate the fields of a new or changed task. Lists every problem at once. */
export function taskProblems(f: { title?: unknown; kind?: unknown; status?: unknown }, opts: { needTitle?: boolean } = {}): string[] {
  const out: string[] = [];
  const title = typeof f.title === "string" ? f.title.trim() : undefined;
  if (opts.needTitle && !title) out.push("--title is required");
  if (title && title.length > 200) out.push(`--title is limited to 200 characters (got ${title.length})`);
  if (f.kind !== undefined && !parseTaskKind(f.kind)) out.push(`--kind must be one of: ${TASK_KINDS.join(", ")}`);
  if (f.status !== undefined && !parseTaskStatus(f.status)) out.push(`--status must be one of: ${TASK_STATUSES.join(", ")}`);
  return out;
}

export const agentText = (a: Pick<TaskAgentLink, "repo" | "branch" | "archived">): string => (a.repo === "@orca" ? `agent ${a.branch === "orchestrator" ? "chief" : a.branch}` : a.repo === "@errand" ? `errand ${a.branch}` : `${a.repo}/${a.branch}`) + (a.archived ? " (closed)" : "");
const prText = (p: TaskPrLink): string => `${p.repo}#${p.number} (${p.state ? p.state.toLowerCase() : "not synced"})`;

/** One line of `orca task list`. */
export function taskLine(t: TaskView): string {
  const parts = [
    taskRef(t.id), t.shown, t.kind, t.repo ?? "no repo", t.owner ? `owner ${t.owner}` : "owner: user", `"${t.title}"`,
    t.agents.length ? `agents: ${t.agents.map(agentText).join(", ")}` : "no agent",
    ...(t.prs.length ? [`PRs: ${t.prs.map(prText).join(", ")}`] : []),
  ];
  return parts.join(" · ");
}

/** `orca task show`: the whole record. */
export function taskText(t: TaskView): string {
  const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  return [
    `${taskRef(t.id)} "${t.title}"`,
    `state: ${t.shown}${t.shown !== statusLabel(t.status) ? ` (stored: ${statusLabel(t.status)})` : ""} · kind: ${t.kind} · repo: ${t.repo ?? "none"} · owner: ${t.owner ?? "user"} · origin: ${t.origin}`,
    `created ${when(t.createdAt)} · updated ${when(t.updatedAt)}${t.doneAt ? ` · done ${when(t.doneAt)}` : ""}`,
    ...(t.text.trim() ? ["", t.text.trim()] : []),
    ...sourceText(t.source),
    ...(t.note?.trim() ? ["", `note: ${t.note.trim()}`] : []),
    ...(t.report?.trim() ? ["", "report:", t.report.trim()] : []),
    "",
    t.agents.length ? `agents (read a chat with orca read --chat <id>):\n${t.agents.map((a) => `  ${agentText(a)} · chat ${a.workstreamId}`).join("\n")}` : "agents: none",
    t.prs.length ? `PRs:\n${t.prs.map((p) => `  ${prText(p)}${p.title ? ` "${p.title}"` : ""}${p.via === "branch" ? " (from an agent's branch)" : ""}`).join("\n")}` : "PRs: none",
  ].join("\n");
}
