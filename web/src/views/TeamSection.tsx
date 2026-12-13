// The Agents page's Team section: one row per standing named agent (the Chief of Staff, the
// Assistant, Research, and any other active one) with its model, state and one line — the task it
// works on, "Ready", or what blocks it. Rules pure in lib/teamView.ts. The agents come from the
// dock's own poll (`useAgentList`), the tasks from the one tasks query, so no view disagrees.
import { MessageSquare } from "lucide-react";
import { AgentPill } from "@/components/AgentPill";
import { useAgentList } from "@/components/Terminal";
import { StatusDot, Skeleton } from "@/components/console";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tip";
import { openAgentChat } from "@/lib/orchestratorOpen";
import { navigate } from "@/lib/route";
import { teamLineText, teamRows, teamTime, type TeamRow } from "@/lib/teamView";
import { taskPath, taskRef } from "@/lib/taskView";
import { useTasks } from "@/lib/useTasks";
import { useNow } from "@/lib/ticker";
import { cn } from "@/lib/utils";

export function TeamSection() {
  const agents = useAgentList(true);
  const { data: tasks } = useTasks();
  const rows = teamRows(agents, tasks ?? []);
  return (
    <section aria-label="Team" className="space-y-2">
      <h2 className="text-heading text-base font-semibold">Team</h2>
      <div data-slot="team" className="bg-card divide-y overflow-hidden rounded-lg border" role="list">
        {rows.length ? rows.map((r) => <TeamRowView key={r.name} row={r} />)
          : Array.from({ length: 3 }, (_, i) => <div key={i} className="px-4 py-3"><Skeleton className="h-5 w-1/2" /></div>)}
      </div>
    </section>
  );
}

const STATE_LABEL = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

function TeamRowView({ row }: { row: TeamRow }) {
  const ticking = row.line.kind === "working" || row.line.kind === "busy";
  const now = useNow(ticking) ?? Date.now();
  const line = row.line;
  return (
    <div role="listitem" data-slot="team-row" data-agent={row.name} data-state={row.state}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[13px]">
      <AgentPill name={row.name} label={row.label} />
      {row.model && <span data-slot="team-model" className="text-muted-foreground shrink-0 text-xs">{row.model}</span>}
      <span data-slot="team-state" className="flex shrink-0 items-center gap-1.5 text-xs">
        <StatusDot tone={row.tone} className={cn(row.state === "working" && "animate-pulse")} />
        {STATE_LABEL(row.state)}
        {row.queued > 0 && <span className="text-muted-foreground">· {row.queued} queued</span>}
      </span>
      <span data-slot="team-line" data-kind={line.kind}
        className={cn("min-w-0 flex-1 truncate max-md:basis-full max-md:order-last", line.kind === "blocked" ? "text-geist-amber" : "text-muted-foreground")}>
        {line.kind === "working" ? (
          <>
            Working on{" "}
            <a href={taskPath(line.task.id)} data-slot="team-task" data-task={line.task.id}
              onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(taskPath(line.task.id)); }}
              className="text-foreground hover:underline">
              {taskRef(line.task.id)} {line.task.title}
            </a>
            {teamTime(line, now)}
          </>
        ) : teamLineText(line, now)}
      </span>
      <Tip label={`Open ${row.label}'s chat`} className="ml-auto shrink-0">
        <Button type="button" variant="ghost" size="xs" data-slot="team-chat" aria-label={`Open ${row.label}'s chat`}
          onClick={() => openAgentChat(row.name)}>
          <MessageSquare />
        </Button>
      </Tip>
    </div>
  );
}
