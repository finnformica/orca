// Optimistic closes over the ONE tasks cache (lib/useTasks.ts). A close of a task or a PR shows at
// once: the overlay marks it here, rewrites the cached answers, and every later answer of the tasks
// queries goes through it too, so a 10 s poll that lands before the bridge (and GitHub) are done
// cannot flash the old state back. The close's caller clears the mark when its request settles.
import { api } from "../api";
import { queryClient } from "./queryClient";
import { taskClosePlan } from "./taskView";
import type { TaskView } from "../../../shared/tasks";

const closingTasks = new Set<number>();
const closingPrs = new Set<string>();
const prKey = (repo: string, n: number) => `${repo}#${n}`;

/** The task as the bridge's close leaves it (server/taskClose.ts): done and closed, its open PRs
 *  closed, its cards archived, and the shown state the confirm named. Pure. */
export function closedTaskView(t: TaskView, at = Date.now()): TaskView {
  const after = taskClosePlan(t).after;
  return {
    ...t, status: "done", closed: true, shown: after, doneAt: t.doneAt ?? at, updatedAt: at,
    prs: t.prs.map((p) => (p.state?.toUpperCase() === "OPEN" ? { ...p, state: "CLOSED" } : p)),
    agents: t.agents.map((a) => ({ ...a, archived: true })),
  };
}

/** One task with every close still in flight laid over it. */
export function overlayTask(t: TaskView): TaskView {
  if (closingTasks.has(t.id)) return closedTaskView(t, t.updatedAt);
  if (!t.prs.some((p) => closingPrs.has(prKey(p.repo, p.number)) && p.state?.toUpperCase() === "OPEN")) return t;
  return { ...t, prs: t.prs.map((p) => (closingPrs.has(prKey(p.repo, p.number)) && p.state?.toUpperCase() === "OPEN" ? { ...p, state: "CLOSED" } : p)) };
}

/** The tasks queries' readers: the bridge's answer, with the overlay on it. */
export const fetchTasks = (): Promise<TaskView[]> => api.tasks().then((ts) => ts.map(overlayTask));
export const fetchTask = (id: number): Promise<TaskView> => api.task(id).then((r) => overlayTask(r.task));

/** Rewrite what is cached now, in the same frame as the click. */
function repaint() {
  queryClient.setQueryData<TaskView[]>(["tasks"], (ts) => ts?.map(overlayTask));
  for (const [key, t] of queryClient.getQueriesData<TaskView>({ queryKey: ["task"] })) {
    if (t) queryClient.setQueryData(key, overlayTask(t));
  }
}

/** Show the task closed at once. The answer is the undo: it puts the task back as it was. */
export function beginTaskClose(t: TaskView): () => void {
  void queryClient.cancelQueries({ queryKey: ["tasks"] });
  void queryClient.cancelQueries({ queryKey: ["task", t.id] });
  closingTasks.add(t.id);
  repaint();
  return () => {
    closingTasks.delete(t.id);
    queryClient.setQueryData<TaskView[]>(["tasks"], (ts) => ts?.map((x) => (x.id === t.id ? t : x)));
    queryClient.setQueryData(["task", t.id], t);
  };
}

/** The close is over (done or undone): drop the mark and read the true state again. */
export function endTaskClose(id: number) {
  closingTasks.delete(id);
  void queryClient.invalidateQueries({ queryKey: ["tasks"] });
}

/** Show a PR closed on every task that lists it, while `op` closes it. On a failure the mark goes
 *  and the tasks are read again, so the PR shows open. */
export async function whilePrCloses<T>(repo: string, n: number, op: () => Promise<T>): Promise<T> {
  const k = prKey(repo, n);
  closingPrs.add(k);
  repaint();
  try { return await op(); }
  finally {
    closingPrs.delete(k);
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    void queryClient.invalidateQueries({ queryKey: ["task"] });
  }
}
