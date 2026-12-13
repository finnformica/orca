// The parts of an agent that more than one view draws (docs/design/task-first.md, "Tasks and agents
// views"). The Agents rows built them first; the Tasks page and a task's page draw the same ones for
// each linked agent and PR, so the two views never disagree on a state, a CI chip or a preview link.
// Every part takes a board row (store `Row`): the one live record of an agent's branch and its PR.
// And the other way: an agent's tasks, as the Agents rows' expand and the agent page's Tasks card.
import type { ReactNode } from "react";
import { ChevronRight, GitPullRequest, ListTodo, Loader2 } from "lucide-react";
import type { Row } from "../store";
import { agentReportLine, prPill, rowTone, type RowTone } from "../workstream";
import { shownTone, taskPath, taskRef } from "@/lib/taskView";
import { navigate } from "@/lib/route";
import { cn } from "@/lib/utils";
import { Pill, StatusDot, type DotTone } from "@/components/console";
import { Tip } from "@/components/ui/tip";
import type { TaskView } from "../../../shared/tasks";
import { ConditionBadges } from "./ConditionBadges";
import { PrPreviewInline } from "./PreviewControl";
import { StatusHoverCard } from "./StatusCard";

export const TONE_DOT: Record<RowTone, DotTone> = { running: "building", failed: "error", attention: "warning", ready: "ready", neutral: "neutral" };
export const TONE_LABEL: Record<RowTone, string> = { running: "Running", failed: "Error", attention: "Needs you", ready: "Ready", neutral: "Idle" };

/** The live agent state: a spinner while it runs, else its tone's dot, and the label. The hover card
 *  explains it. */
export function StatusLabel({ row, tone = rowTone(row) }: { row: Row; tone?: RowTone }) {
  return (
    <StatusHoverCard row={row}>
      {tone === "running" ? <Loader2 data-slot="run-spinner" aria-hidden="true" className="text-geist-amber size-3 shrink-0 animate-spin" /> : <StatusDot tone={TONE_DOT[tone]} />}
      <span data-tone={tone} className="truncate font-medium">{TONE_LABEL[tone]}</span>
    </StatusHoverCard>
  );
}

/** The PR state pill (`prPill`): the lane, "Auto-merge" for GitHub's auto-merge or Orca's merge
 *  queue, "Changed since verified"; its tooltip says which. */
export function StatePill({ row }: { row: Row }) {
  const pill = prPill(row);
  const node = <Pill tone={pill.tone} slot="state-pill">{pill.label}</Pill>;
  return pill.tooltip ? <Tip label={pill.tooltip}>{node}</Tip> : node;
}

/** The PR number, to GitHub. Nothing for a branch with no PR. */
export function PrNumberLink({ row }: { row: Row }) {
  if (!row.prNumber) return null;
  return (
    <a href={row.prUrl} target="_blank" rel="noreferrer" data-slot="pr-link"
      className="text-muted-foreground hover:text-foreground inline-flex shrink-0 items-center gap-0.5 font-mono text-xs">
      <GitPullRequest className="size-3.5" />{row.prNumber}
    </a>
  );
}

/** The merge queue's mark, shown when the state pill does not already say "Auto-merge" (a red PR
 *  keeps its mark: fixed and green, it merges). */
export function MergeMarkBadge({ row }: { row: Row }) {
  if (!row.mergeWhenGreen || !row.prNumber || prPill(row).label === "Auto-merge") return null;
  return (
    <Tip label={`Orca's merge queue merges it when CI is green${row.mergeWhenGreen.by ? ` (queued by ${row.mergeWhenGreen.by})` : ""}`}>
      <Pill tone="purple" slot="merge-mark">Merge when green</Pill>
    </Tip>
  );
}

/** A PR's signals: state, number, the merge mark, the condition badges (CI, conflicts, changes
 *  requested) and the preview link. A finished PR keeps only its state and number. `link` replaces
 *  the number (the Tasks page's own PR link, with a repo when it is not the task's). */
export function PrSignals({ row, link }: { row: Row; link?: ReactNode }) {
  const done = row.lane === "DONE";
  return (
    <>
      {link}
      <StatePill row={row} />
      {!link && <PrNumberLink row={row} />}
      {!done && <MergeMarkBadge row={row} />}
      {row.prNumber && !done && <ConditionBadges row={row} showAutoMerge={false} />}
      {!done && <PrPreviewInline row={row} />}
    </>
  );
}

/** The agent's last report as one line (`agentReportLine`): its error in red, else its outcome. */
export function ReportLine({ row, className }: { row: Row; className?: string }) {
  const line = agentReportLine(row);
  if (!line) return null;
  return <span data-slot="report-line" data-error={line.error || undefined} className={cn("min-w-0 truncate", line.error ? "text-geist-red" : "text-muted-foreground", className)}>{line.text}</span>;
}

/** One agent as a line: the live state, its PR's signals, then its last report. The Tasks page
 *  draws one per linked agent. Clicks on its links and buttons stay theirs (the row under it is a
 *  link too). */
export function AgentSignals({ row, lead }: { row: Row; lead?: ReactNode }) {
  return (
    <div data-slot="agent-signals" data-branch={row.branch} className="flex min-w-0 flex-col gap-1">
      <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs [&_[data-slot=badge]]:h-5 [&_[data-slot=badge]]:px-1.5 [&_[data-slot=badge]]:py-0 [&_[data-slot=badge]]:text-[11px]">
        {lead}
        <StatusLabel row={row} />
        <PrSignals row={row} />
      </div>
      <ReportLine row={row} className="text-xs" />
    </div>
  );
}

// ── An agent's tasks ───────────────────────────────────────────────────────────────────────────

/** The expand control of an agent row: the task count and a chevron. Nothing when it has no task. */
export function TasksToggle({ count, open, onToggle, controls }: { count: number; open: boolean; onToggle: () => void; controls?: string }) {
  if (!count) return null;
  return (
    <Tip label={open ? "Hide its tasks" : "Show its tasks"}>
      <button type="button" data-slot="row-tasks-toggle" aria-expanded={open} aria-controls={controls}
        aria-label={`${count} task${count === 1 ? "" : "s"}`}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md px-1 text-xs tabular-nums outline-none focus-visible:ring-2">
        <ChevronRight className={cn("size-3 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
        <ListTodo className="size-3" />{count}
      </button>
    </Tip>
  );
}

/** A list of tasks: id, title and shown state, each a link to the task's page. */
export function TaskLinks({ tasks, empty }: { tasks: TaskView[]; empty?: ReactNode }) {
  if (!tasks.length) return empty ? <>{empty}</> : null;
  return (
    <ul data-slot="task-links" className="flex min-w-0 flex-col gap-1">
      {tasks.map((t) => (
        <li key={t.id} className="flex min-w-0 items-center gap-2 text-[13px]">
          <a href={taskPath(t.id)} data-slot="task-link" data-task={t.id}
            onClick={(e) => { e.stopPropagation(); if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(taskPath(t.id)); }}
            className="flex min-w-0 items-center gap-2 hover:underline">
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{taskRef(t.id)}</span>
            <span className="min-w-0 truncate">{t.title}</span>
          </a>
          <span className="ml-auto shrink-0"><Pill tone={shownTone(t.shown)} slot="task-state">{t.shown}</Pill></span>
        </li>
      ))}
    </ul>
  );
}
