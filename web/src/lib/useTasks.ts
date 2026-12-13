// The tasks query, shared by every view that shows tasks: the Tasks page, a task's page, the Agents
// rows' expand and the agent page's Tasks (docs/design/task-first.md). ONE query cache entry, so the
// views never disagree and never read twice: refetched every 10 s like the Inbox, and at once when
// the board's rows change (a PR merged, a run finished, a new branch).
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { useWorkstreams } from "../store";
import { agentKey, tasksByAgent } from "./taskView";
import { queryClient, useRefetchOnChange } from "./queryClient";
import type { TaskView } from "../../../shared/tasks";

const LIVE_MS = 10_000;

/** A signature of what the board shows that a task's PRs and agents depend on. */
function useBoardSignature(): string {
  const rows = useWorkstreams();
  return useMemo(() => rows.map((r) => `${r.repo}/${r.branch}:${r.prNumber ?? ""}:${r.lane}:${r.agentStatus ?? ""}:${r.ciStatus ?? ""}`).join("|"), [rows]);
}

export function useTasks() {
  const q = useQuery({ queryKey: ["tasks"], queryFn: api.tasks, refetchInterval: LIVE_MS }, queryClient);
  useRefetchOnChange(q.refetch, useBoardSignature());
  return q;
}

export function useTask(id: number) {
  const q = useQuery({
    queryKey: ["task", id], queryFn: () => api.task(id).then((r) => r.task), refetchInterval: LIVE_MS,
    // The list's copy paints at once; the task's own read replaces it.
    placeholderData: () => queryClient.getQueryData<TaskView[]>(["tasks"])?.find((t) => t.id === id),
  }, queryClient);
  useRefetchOnChange(q.refetch, useBoardSignature());
  return q;
}

/** Every agent session's tasks (`tasksByAgent`), from the one tasks query. Empty until it loads. */
export function useTasksByAgent(): Map<string, TaskView[]> {
  const { data } = useTasks();
  return useMemo(() => tasksByAgent(data ?? []), [data]);
}

/** One agent session's tasks. */
export function useAgentTasks(repo: string, branch: string): TaskView[] {
  return useTasksByAgent().get(agentKey(repo, branch)) ?? NONE;
}
const NONE: TaskView[] = [];
