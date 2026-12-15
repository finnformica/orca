// What a task's quick-actions menu acts on (views/TaskActions.tsx). Pure, so tests read it directly.
// Kept out of lib/taskView.ts on purpose: that file holds the page's view rules.
import type { TaskAgentLink, TaskPrLink } from "../../../shared/tasks";
import { agentRow } from "./taskView";

type RowLike = { repo: string; branch: string; title: string; prNumber?: number };

/** One menu target: a workstream with a board row (every card action applies), or a PR the board
 *  has no row for (open it, copy its link). */
export type TaskActionTarget<R extends RowLike> =
  | { key: string; label: string; row: R }
  | { key: string; label: string; pr: TaskPrLink };

/** The task's targets, each once, in page order: its live agents' rows, then its PRs (a PR whose
 *  row is already listed is not listed again). A named agent or an errand has no row: it is left
 *  out. A label names the PR (`#12`, or `repo#12` from another repo) before the title. */
export function taskActionTargets<R extends RowLike>(
  t: { repo?: string; agents: Pick<TaskAgentLink, "repo" | "branch">[]; prs: TaskPrLink[] },
  rows: R[],
): TaskActionTarget<R>[] {
  const out: TaskActionTarget<R>[] = [];
  const seen = new Set<string>();
  const ref = (repo: string, n: number) => `${repo === t.repo ? "" : repo}#${n}`;
  const addRow = (row: R) => {
    const key = `${row.repo}::${row.branch}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (row.prNumber) seen.add(`${row.repo}#${row.prNumber}`);
    const title = row.title || row.branch;
    out.push({ key, label: row.prNumber ? `${ref(row.repo, row.prNumber)} ${title}` : title, row });
  };
  for (const a of t.agents) {
    const row = agentRow(a, rows);
    if (row) addRow(row);
  }
  for (const p of t.prs) {
    const row = rows.find((r) => r.repo === p.repo && r.prNumber === p.number);
    if (row) { addRow(row); continue; }
    const key = `${p.repo}#${p.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label: p.title ? `${ref(p.repo, p.number)} ${p.title}` : ref(p.repo, p.number), pr: p });
  }
  return out;
}
