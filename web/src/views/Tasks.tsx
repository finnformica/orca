// The Tasks page, Orca's home page (docs/design/task-first.md, phase 2): one row per task with its
// shown state, owner, agents and PRs; and a task's own page with its text, note, report, links and the
// actions the API has (status, done, link and unlink). Agents stay one click away: each linked agent
// opens its existing chat. Data: GET /api/tasks and /api/tasks/<id> (server/taskRoutes.ts) through the
// one query cache (lib/useTasks.ts), refetched every 10 s like the Inbox and whenever the board's rows
// change. The rules are pure in lib/taskView.ts; the view lives in the URL, so a filtered view is a link.
// A linked agent with a board row is drawn with the Agents rows' own parts (AgentParts.tsx): its live
// state, its PR's state, merge mark, CI and preview link, and its last report.
// A row stays short (Finn: it was cluttered): the title, ONE status (`taskStatus`: the shown state, or
// the live worker's state while it is in progress); under it one line per PR with its CI, review and
// merge-queue chips and +/-, and at that line's right its own quick actions (the Agents rows'
// QuickActionButtons: Address PR, Merge, auto-merge). The task's ⋯ sits on the last PR line, or beside
// the status on a row with no PR: ONE place on the row, never a strip of every PR's icons run together
// (a task with many linked PRs, e.g. a duplication audit touching a dozen branches, still reads one
// line each). No other line: no report, no
// `orca status` line (Finn found them useless there). Agents, kind, owner and the source message are on the
// task's page. There the Summary is the whole report with a header per section, the Request starts
// folded, the Screenshots are every agent's, each PR row has its own ⋯ (TaskActions.tsx `PrActions`),
// and each PR's diff is its own section, the agent page's Files changed view (FilesChanged.tsx).
import { useId, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { getDefaultStore } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, GitPullRequest, ListTodo, Loader2, MessageSquare, Plus, Quote, X } from "lucide-react";
import { api } from "../api";
import { useWorkstreams, type Row } from "../store";
import { TerminalDialog } from "@/components/Terminal";
import { ago, rowTone } from "../workstream";
import { diffTotals, parseDiff } from "../diff";
import { statusLabel, type TaskAgentLink, type TaskPrLink, type TaskShownState, type TaskView } from "../../../shared/tasks";
import { agentSide, sideLabel } from "../../../shared/rooms";
import { AGENTS_REPO } from "../../../shared/integrations";
import {
  EMPTY_TASK_QUERY, USER_OWNER, agentLabel, agentRef, agentRow, agentTarget, filterTasks, newestReport, parseTaskQuery, prStateLabel,
  readableLines, structureMarkdown, taskClosePlan, taskFacets, taskPath, taskPrs, taskQueryString, taskRef, taskStatus, taskSummary, type TaskQuery,
} from "@/lib/taskView";
import { queryClient } from "@/lib/queryClient";
import { useTask, useTasks } from "@/lib/useTasks";
import { quickAskOpenAtom } from "@/lib/atoms";
import { openAgentChat } from "@/lib/orchestratorOpen";
import { notifyLocal } from "@/lib/notificationStore";
import { navigate, useSearch } from "@/lib/route";
import { cn } from "@/lib/utils";
import { Empty, RepoBadge, RowSkeleton, StatusDot, VCard, type DotTone } from "@/components/console";
import { AgentPill } from "@/components/AgentPill";
import { Markdown } from "@/components/Markdown";
import { ScreenshotsCard } from "@/components/Screenshots";
import { CiChip } from "./PrPanels";
import { AgentSignals, PrSignals, TONE_DOT } from "./AgentParts";
import { FilesChanged } from "./FilesChanged";
import { StatusHoverCard } from "./StatusCard";
import { PrActions, TaskActions, useTaskMenu } from "./TaskActions";
import { QuickActionButtons } from "./WorkstreamActions";
import { ReviewCluster } from "./Review";
import { taskActionTargets } from "@/lib/taskActions";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

const failed = (label: string, e: unknown) => {
  const error = e instanceof Error ? e.message : String(e);
  notifyLocal({ kind: "action_failed", repo: "", title: `Tasks · ${label}`, label, body: error, copy: `Action: ${label}\nError:\n${error}`, ask: `${label} on the Tasks page failed: ${error}. Please investigate.` });
};

/** A change's answer is the task as it is now: show it, and read the list again. */
function applied(task: TaskView) {
  queryClient.setQueryData(["task", task.id], task);
  void queryClient.invalidateQueries({ queryKey: ["tasks"] });
}

// ── The list ───────────────────────────────────────────────────────────────────────────────────

export function TasksPage() {
  const search = useSearch();
  const q = parseTaskQuery(search);
  const go = (next: Partial<TaskQuery>) => navigate(`/${taskQueryString({ ...q, ...next })}`, true);
  const query = useTasks();
  const doneId = useId();
  const all = query.data;
  const shown = all ? filterTasks(all, q) : [];
  const facets = taskFacets(all ?? []);
  const filtered = q.status.length + q.kind.length + q.repo.length + q.owner.length > 0;
  return (
    <div className="space-y-5" data-slot="tasks-page">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-heading text-2xl font-semibold tracking-tight">Tasks</h1>
        </div>
        {/* The ONE task entry: the Ask box, a plain composer with attachments. The orchestrator makes the
            task from the message and picks its repo, kind and owner, or asks. */}
        <Button size="sm" data-slot="task-new" onClick={() => getDefaultStore().set(quickAskOpenAtom, true)}><Plus className="size-4" /> New task</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2" data-slot="task-filters">
        <Filter label="Status" options={facets.status.map(([v, n]) => ({ value: v, label: v, count: n }))} on={q.status} set={(status) => go({ status: status as TaskQuery["status"] })} />
        <Filter label="Kind" options={facets.kind.map(([v, n]) => ({ value: v, label: v, count: n }))} on={q.kind} set={(kind) => go({ kind })} />
        <Filter label="Repo" options={facets.repo.map(([v, n]) => ({ value: v, label: v || "no repo", count: n }))} on={q.repo} set={(repo) => go({ repo })} />
        <Filter label="Owner" options={facets.owner.map(([v, n]) => ({ value: v, label: v === USER_OWNER ? "you" : v, count: n }))} on={q.owner} set={(owner) => go({ owner })} />
        <div className="text-muted-foreground flex h-8 items-center gap-2 px-1 text-[13px]" data-slot="task-show-done">
          <Switch id={doneId} size="sm" checked={q.done} onCheckedChange={(done) => go({ done })} />
          <label htmlFor={doneId} className="cursor-pointer">Show done{facets.finished > 0 && <span className="tabular-nums"> ({facets.finished})</span>}</label>
        </div>
        {filtered && <Button variant="ghost" size="sm" className="h-8 text-[13px]" onClick={() => go({ ...EMPTY_TASK_QUERY, done: q.done })}>Clear</Button>}
      </div>
      <VCard slot="task-list" bodyClass="divide-y">
        {all === undefined
          ? query.isError
            ? <Empty icon={<ListTodo />}><span data-slot="task-load-error">Orca could not load the tasks: {query.error instanceof Error ? query.error.message : "error"}</span><Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button></Empty>
            : <div className="p-2"><RowSkeleton /><RowSkeleton /><RowSkeleton /></div>
          : shown.length === 0
            ? <Empty icon={<ListTodo />}>{all.length === 0 ? "No tasks yet. Make one, or ask the orchestrator for work." : filtered ? "No task matches this view." : "No open task. Turn on Show done to see finished ones."}</Empty>
            : shown.map((t) => <TaskRow key={t.id} t={t} />)}
      </VCard>
    </div>
  );
}

/** One filter family as a dropdown of checkboxes (OR within it), as on the Agents list and Memory. */
function Filter({ label, options, on, set }: { label: string; options: { value: string; label: string; count: number }[]; on: string[]; set: (v: string[]) => void }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" data-slot="task-filter" data-group={label.toLowerCase()} data-active={on.length}
          className={cn("h-8 gap-1.5 px-2.5 text-[13px] font-normal", on.length ? "border-foreground/30" : "text-muted-foreground")}>
          {label}
          {on.length > 0 && <span className="bg-foreground text-background rounded-full px-1.5 text-[11px] leading-4 tabular-nums">{on.length}</span>}
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1">
        {options.length === 0 && <p className="text-muted-foreground px-2 py-1.5 text-[13px]">Nothing to filter.</p>}
        {options.map((o) => <FilterOption key={o.value} label={o.label} count={o.count} checked={on.includes(o.value)} onToggle={() => set(on.includes(o.value) ? on.filter((v) => v !== o.value) : [...on, o.value])} />)}
        {on.length > 0 && <Button variant="ghost" size="sm" className="mt-1 h-7 w-full text-[13px]" onClick={() => set([])}>Clear</Button>}
      </PopoverContent>
    </Popover>
  );
}

function FilterOption({ label, count, checked, onToggle }: { label: string; count: number; checked: boolean; onToggle: () => void }) {
  const id = useId();
  return (
    <label htmlFor={id} data-slot="task-filter-option" className="hover:bg-accent flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] max-md:h-11">
      <Checkbox id={id} checked={checked} onCheckedChange={onToggle} />
      <span className="truncate">{label}</span>
      <span className="text-muted-foreground ml-auto tabular-nums">{count}</span>
    </label>
  );
}

// A click on a control in the row (a link, a button, a menu or a dialog a portal draws) is that
// control's, never the row's: the row opens the task only from its own text.
const INTERACTIVE = "a, button, input, textarea, select, dialog, [role=menu], [role=menuitem], [role=dialog]";

function TaskRow({ t }: { t: TaskView }) {
  const rows = useWorkstreams();
  const open = () => navigate(taskPath(t.id));
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    if (!e.currentTarget.contains(el) || (el !== e.currentTarget && el.closest(INTERACTIVE))) return;
    open();
  };
  const prs = taskPrs(t, rows);
  // The quick actions of the task's workstreams and PRs (TaskActions.tsx): the ⋯, a right-click, or a long-press on touch.
  const menu = useTaskMenu(taskActionTargets(t, rows).length > 0 || taskClosePlan(t).canClose);
  // No PR: the ⋯ sits beside the status, alone (there is no PR line to carry it).
  const soloActions = (
    <span className="ml-auto flex shrink-0 items-center gap-0.5" data-slot="task-row-actions">
      <TaskActions t={t} at={menu.at} onClose={menu.close} button />
    </span>
  );
  return (
    <div data-slot="task-row" data-task={t.id} data-shown={t.shown} role="link" tabIndex={0} onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(); }} {...menu.handlers}
      className="hover:bg-accent/40 flex cursor-pointer flex-col gap-1.5 px-4 py-3 [-webkit-touch-callout:none]">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{taskRef(t.id)}</span>
        <span className="min-w-0 truncate text-[13px] font-medium" data-slot="task-title">{t.title}</span>
        {/* A phone keeps the title: the repo is on the task's page and in the Repo filter. */}
        {t.repo && <span className="shrink-0 max-md:hidden"><RepoBadge repo={t.repo} /></span>}
        <span className="ml-auto flex shrink-0 items-center gap-3">
          <span className="text-muted-foreground text-xs max-md:hidden">updated {ago(t.updatedAt)}</span>
          <TaskStatus t={t} />
          {prs.length === 0 && soloActions}
        </span>
      </div>
      {/* Only the title line and the PR lines (Finn): one line per PR, its own quick actions at its own
          right, and the task's ⋯ on the last line. A task of many PRs (t1277 had 14) still reads one
          line each, never one strip of every PR's icons run together. A task of one PR looks as before:
          one line, its chip, its quick actions, the ⋯. */}
      {prs.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1.5" data-slot="task-prs">
          {prs.map((p, i) => <TaskPrRow key={`${p.repo}#${p.number}`} t={t} p={p} rows={rows} last={i === prs.length - 1} menu={menu} />)}
        </div>
      )}
    </div>
  );
}

/** One PR's own line on the task row: its chip, then its own quick actions (the Agents rows'
 *  QuickActionButtons, only when the board has a live, non-done row for it), and, on the task's last
 *  PR, the task's ⋯ (TaskActions covers every workstream, so it needs only one place on the row). */
function TaskPrRow({ t, p, rows, last, menu }: { t: TaskView; p: TaskPrLink; rows: Row[]; last: boolean; menu: ReturnType<typeof useTaskMenu> }) {
  const row = rows.find((r) => r.repo === p.repo && r.prNumber === p.number && r.lane !== "DONE");
  return (
    <div className="flex min-w-0 items-center gap-3" data-slot="task-pr-row">
      <span className="text-muted-foreground flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <PrChip p={p} taskRepo={t.repo} />
      </span>
      {(row || last) && (
        <span className="ml-auto flex shrink-0 items-center gap-0.5" data-slot="task-row-actions">
          {row && <span className="flex items-center gap-0.5" data-slot="task-row-quick"><QuickActionButtons row={row} peek /></span>}
          {last && <TaskActions t={t} at={menu.at} onClose={menu.close} button />}
        </span>
      )}
    </div>
  );
}

/** A shown state's dot, in the Agents list's tones: work in hand blue, waiting on a PR amber. */
const SHOWN_DOT: Record<TaskShownState, DotTone> = {
  "in progress": "queued", "awaiting delivery": "warning", "checking delivery": "warning", pending: "neutral", "closed without delivery": "error", done: "ready",
};

/** The task's ONE status (`taskStatus`): a dot and a word. While a live worker decides it, it is
 *  that worker's state (a spinner while it runs) and its hover card says why. */
function TaskStatus({ t }: { t: TaskView }) {
  const rows = useWorkstreams();
  const live = t.agents.flatMap((a) => { const row = agentRow(a, rows); return row ? [row] : []; });
  const s = taskStatus(t, live.map((r) => rowTone(r)));
  const row = s.tone && live.find((r) => rowTone(r) === s.tone);
  const body = (
    <>
      {s.tone === "running" ? <Loader2 data-slot="run-spinner" aria-hidden="true" className="text-geist-amber size-3 shrink-0 animate-spin" /> : <StatusDot tone={s.tone ? TONE_DOT[s.tone] : SHOWN_DOT[t.shown]} />}
      <span className="truncate font-medium">{s.label}</span>
    </>
  );
  return (
    <span data-slot="task-state" data-shown={t.shown} data-tone={s.tone} className="inline-flex min-w-0 items-center gap-1.5 text-xs">
      {row ? <StatusHoverCard row={row} className="gap-1.5">{body}</StatusHoverCard> : body}
    </span>
  );
}

/** The user's own message that asked for this task (shared/taskSource.ts `sourceLink`), linked to
 *  it in the orchestrator chat: the chat reads its `turn` and `message` query params and scrolls to
 *  the turn that holds it. */
function SourceLink({ source }: { source: TaskView["source"] }) {
  if (!source?.link) return null;
  const href = source.link;
  return (
    <span className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
      <Quote className="size-3" />
      <a href={href} data-slot="task-source" className="hover:underline"
        onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(href); }}>
        From your message
      </a>
    </span>
  );
}

/** A linked agent, as a link to its chat. A click here never opens the row under it. */
function AgentLink({ a }: { a: TaskAgentLink }) {
  const rows = useWorkstreams();
  const target = agentTarget(a, rows);
  const label = agentLabel(a, rows);
  const stop = (e: React.MouseEvent | React.KeyboardEvent) => e.stopPropagation();
  if ("agent" in target) {
    return (
      <button type="button" data-slot="task-agent" data-agent={target.agent} onClick={(e) => { stop(e); openAgentChat(target.agent); }} onKeyDown={stop}
        className={cn("rounded-full", a.archived && "opacity-60")}>
        <AgentPill name={target.agent} label={sideLabel(agentSide(target.agent))} />
      </button>
    );
  }
  if ("chat" in target) return <AgentChatLink a={a} label={label} chat={target.chat} />;
  return (
    <a href={target.path} data-slot="task-agent" data-path={target.path} onKeyDown={stop}
      onClick={(e) => { stop(e); if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(target.path); }}
      className={cn("bg-selected text-selected-foreground hover:text-foreground inline-flex h-5 max-w-56 min-w-0 items-center gap-1 rounded-full px-2 text-[12px]", a.archived && "opacity-60")}>
      <MessageSquare className="size-3 shrink-0" /><span className="truncate">{label}</span>{a.archived && <span className="shrink-0">· closed</span>}
    </a>
  );
}

/** An agent session with no agent page (an errand, a closed worker): its recorded turns in the
 *  conversation modal. It has no live worktree, so the composer refuses and names the way: the
 *  orchestrator (`orca send --task <id>` continues an errand). */
function AgentChatLink({ a, label, chat }: { a: TaskAgentLink; label: string; chat: { repo: string; branch: string } }) {
  const [open, setOpen] = useState(false);
  const row: Row = { ...chat, hasRemote: false, title: label, prompt: "", lane: "LOCAL" };
  return (
    <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button type="button" data-slot="task-agent" data-chat={`${chat.repo}/${chat.branch}`} onClick={() => setOpen(true)}
        className={cn("bg-selected text-selected-foreground hover:text-foreground inline-flex h-5 max-w-56 min-w-0 items-center gap-1 rounded-full px-2 text-[12px]", a.archived && "opacity-60")}>
        <MessageSquare className="size-3 shrink-0" /><span className="truncate">{label}</span>{a.archived && <span className="shrink-0">· closed</span>}
      </button>
      {/* Always mounted, as on the Agents rows: closing calls dialog.close(), never an unmount of an open modal. */}
      <TerminalDialog row={row} open={open} onClose={() => setOpen(false)} send={refuseSend} />
    </span>
  );
}
const refuseSend = async (): Promise<void> => {
  throw new Error("This session has no live worktree. Ask the orchestrator to continue it.");
};

/** A linked PR: its number (to GitHub) and its state. With a board row (an open PR, or one merged
 *  this week) it gets the Agents rows' PR parts (PrSignals): the state pill, the merge mark, CI and
 *  the preview link, and while open the review cluster. Else pr_state's word and, while open, the
 *  board's CI chip. */
function PrChip({ p, taskRepo }: { p: TaskPrLink; taskRepo?: string }) {
  const rows = useWorkstreams();
  const row = rows.find((r) => r.repo === p.repo && r.prNumber === p.number);
  const ci = p.state?.toUpperCase() === "OPEN" ? row?.ciStatus : undefined;
  const stat = row?.prAdditions !== undefined ? <DiffStat additions={row.prAdditions} deletions={row.prDeletions ?? 0} /> : null;
  const label = `${p.repo === taskRepo ? "" : p.repo}#${p.number}`;
  const href = p.url || `/${p.repo}/prs/${p.number}`;
  const link = (
    <a href={href} target={p.url ? "_blank" : undefined} rel="noreferrer" className="text-foreground inline-flex items-center gap-1 hover:underline"
      onClick={(e) => { if (!p.url) { e.preventDefault(); navigate(href); } }}>
      <GitPullRequest className="size-3" />{label}
    </a>
  );
  return (
    <span className="inline-flex flex-wrap items-center gap-1 [&_[data-slot=badge]]:h-5 [&_[data-slot=badge]]:px-1.5 [&_[data-slot=badge]]:py-0 [&_[data-slot=badge]]:text-[11px]" data-slot="task-pr" data-pr={`${p.repo}#${p.number}`} data-state={prStateLabel(p.state)} onClick={(e) => e.stopPropagation()}>
      {row ? <PrSignals row={row} link={link} /> : <>{link}<span>{prStateLabel(p.state)}</span>{ci && <CiChip repo={p.repo} prNumber={p.number} ciStatus={ci} />}</>}
      {row?.prNumber && row.lane !== "DONE" && <ReviewCluster row={row} />}
      {stat}
    </span>
  );
}

/** A PR's size as GitHub writes it: +added −deleted, and the files when known. */
function DiffStat({ additions, deletions, files }: { additions: number; deletions: number; files?: number }) {
  return (
    <span data-slot="task-diff-stat" className="inline-flex items-center gap-1 font-mono text-xs tabular-nums">
      <span className="text-geist-green">+{additions}</span><span className="text-geist-red">−{deletions}</span>
      {files !== undefined && <span className="text-muted-foreground font-sans">in {files} file{files === 1 ? "" : "s"}</span>}
    </span>
  );
}

/** One PR's changes on a task's page: a heading with its size, then the agent page's Files changed
 *  view (FilesChanged), read on the PR page's own query key so the two share one fetch. The first PR
 *  opens with the page; the others wait behind Show diff, so a task with many PRs reads one diff. */
function PrChanges({ p, taskRepo, defaultOpen }: { p: TaskPrLink; taskRepo?: string; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const row = useWorkstreams().find((r) => r.repo === p.repo && r.prNumber === p.number);
  const diff = useQuery({ queryKey: ["pr-diff", p.repo, p.number], queryFn: () => api.prDiff(p.repo, p.number).then((d) => d.diff, () => ""), enabled: open }, queryClient).data;
  const totals = useMemo(() => (diff ? diffTotals(parseDiff(diff)) : undefined), [diff]);
  const stat = totals ?? (row?.prAdditions !== undefined ? { additions: row.prAdditions, deletions: row.prDeletions ?? 0, files: undefined } : undefined);
  const label = `${p.repo === taskRepo ? "" : p.repo}#${p.number}`;
  return (
    <section data-slot="task-changes" data-pr={`${p.repo}#${p.number}`} className="min-w-0 space-y-3">
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="text-heading shrink-0 text-[15px] font-semibold">Changes in {label}</h2>
        {p.title && <span className="text-muted-foreground min-w-0 truncate text-[13px]">{p.title}</span>}
        {/* Open, the diff's own toolbar says the size: never twice. */}
        {stat && !(open && diff) && <span className="shrink-0"><DiffStat additions={stat.additions} deletions={stat.deletions} files={stat.files} /></span>}
        <Button variant="ghost" size="sm" className="ml-auto h-7 shrink-0 text-[13px]" data-slot="task-diff-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide diff" : "Show diff"}
        </Button>
      </div>
      {open && (diff === undefined
        ? <p className="text-muted-foreground text-[13px]" data-slot="task-diff-loading">Loading diff…</p>
        : diff === ""
          ? <p className="text-muted-foreground text-[13px]" data-slot="task-diff-empty">No diff. The PR has no changes, or Orca could not read it.</p>
          : <FilesChanged text={diff} scope={`${p.repo}#${p.number}`} />)}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="space-y-1.5"><Label className="text-[13px]">{label}</Label>{children}</div>;
}

// ── One task ───────────────────────────────────────────────────────────────────────────────────

export function TaskPage({ id }: { id: number }) {
  const query = useTask(id);
  const rows = useWorkstreams();
  const t = query.data;
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const act = async (label: string, run: () => Promise<{ task: TaskView }>): Promise<boolean> => {
    setBusy(true);
    try { applied((await run()).task); return true; } catch (e) { failed(label, e); return false; } finally { setBusy(false); }
  };
  if (!t) {
    return (
      <div className="space-y-5" data-slot="task-page">
        {query.isError
          ? <VCard><Empty icon={<ListTodo />}><span data-slot="task-missing">{query.error instanceof Error ? query.error.message : `No task ${taskRef(id)}`}</span><Button variant="outline" size="sm" onClick={() => navigate("/")}>All tasks</Button></Empty></VCard>
          : <VCard><div className="p-2"><RowSkeleton /><RowSkeleton /></div></VCard>}
      </div>
    );
  }
  const stored = statusLabel(t.status);
  const prs = taskPrs(t, rows);
  return (
    <div className="space-y-5" data-slot="task-page" data-task={t.id}>
      <div className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="text-heading min-w-0 text-2xl font-semibold tracking-tight" data-slot="task-heading">
            <span className="text-muted-foreground mr-2 font-normal tabular-nums">{taskRef(t.id)}</span>{t.title}
          </h1>
          <div className="flex flex-wrap items-center gap-2" data-slot="task-actions">
            {t.status !== "done" && (
              <Select value={t.status} disabled={busy} onValueChange={(status) => void act("Change status", () => api.updateTask(t.id, { status: status as "pending" | "in_progress" }))}>
                <SelectTrigger size="sm" className="h-8 w-36 text-[13px]" data-slot="task-status" aria-label="Status"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="pending">pending</SelectItem>
                  <SelectItem value="in_progress">in progress</SelectItem>
                </SelectContent>
              </Select>
            )}
            {t.status !== "done"
              ? <Button size="sm" data-slot="task-done" disabled={busy} onClick={() => setFinishing(true)}>Mark done</Button>
              : <Button size="sm" variant="outline" data-slot="task-reopen" disabled={busy} onClick={() => void act("Reopen", () => api.updateTask(t.id, { status: "in_progress" }))}>Reopen</Button>}
            <TaskActions t={t} button />
          </div>
        </div>
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          <TaskStatus t={t} />
          {t.shown !== stored && <span data-slot="task-stored">stored: {stored}</span>}
          {t.repo ? <RepoBadge repo={t.repo} /> : <span>no repo</span>}
          <SourceLink source={t.source} />
          <span>made {ago(t.createdAt)} by {t.origin === "user" ? "you" : t.origin}</span>
          <span>updated {ago(t.updatedAt)}</span>
          {t.doneAt && <span>done {ago(t.doneAt)}</span>}
        </div>
      </div>
      <TaskSummaryCard t={t} prs={prs} />
      <TaskScreenshots t={t} />
      {/* The page's width, not the viewport's (a docked panel narrows it too): narrow, Agents and PRs
          go under the request and the report in one column. */}
      <div className="grid grid-cols-1 gap-5 @min-[62rem]/page:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]" data-slot="task-columns">
        <div className="min-w-0 space-y-5">
          <RequestCard text={t.text} />
          <EditableText title="Progress note" slot="task-note" value={t.note ?? ""} busy={busy} empty="No note yet."
            onSave={(note) => act("Save note", () => api.updateTask(t.id, { note }))} />
          <EditableText title="Report" slot="task-report" value={t.report ?? ""} busy={busy} empty="No report. A report delivers a task with no PR."
            onSave={(report) => act("Save report", () => api.updateTask(t.id, { report }))} />
        </div>
        <div className="min-w-0 space-y-5">
          <VCard title="Agents" slot="task-agent-list" bodyClass="divide-y">
            {t.agents.length === 0 && <p className="text-muted-foreground px-4 py-3 text-[13px]">No agent works on it yet.</p>}
            {t.agents.map((a) => <TaskAgentItem key={a.workstreamId} a={a} busy={busy}
              onUnlink={() => void act("Unlink agent", () => api.linkTask(t.id, { agents: [agentRef(a)], remove: true }))} />)}
            <LinkForm slot="task-link-agent" placeholder="chief or repo/branch" busy={busy}
              onLink={(v) => act("Link agent", () => api.linkTask(t.id, { agents: [v] }))} />
          </VCard>
          <VCard title="PRs" slot="task-pr-list" bodyClass="divide-y">
            {prs.length === 0 && <p className="text-muted-foreground px-4 py-3 text-[13px]">No PR yet.</p>}
            {prs.map((p) => (
              <div key={`${p.repo}#${p.number}`} className="flex min-h-10 flex-col gap-1 px-4 py-2 text-[13px]">
                <div className="flex items-center gap-2">
                  <PrChip p={p} taskRepo={t.repo} />
                  {p.via === "branch" && <span className="text-muted-foreground text-xs">from an agent's branch</span>}
                  {/* The Agents row's ⋯ for this PR; a PR linked by hand also unlinks there (it was a ✕). */}
                  <span className="ml-auto shrink-0"><PrActions p={p}
                    onUnlink={p.via === "link" && !busy ? () => void act("Unlink PR", () => api.linkTask(t.id, { prs: [`${p.repo}#${p.number}`], remove: true })) : undefined} /></span>
                </div>
                {p.title && <span className="text-muted-foreground truncate text-xs">{p.title}</span>}
              </div>
            ))}
            <LinkForm slot="task-link-pr" placeholder={t.repo ? "123 or repo#123" : "repo#123"} busy={busy}
              onLink={(v) => act("Link PR", () => api.linkTask(t.id, { prs: [/^#?\d+$/.test(v) && t.repo ? `${t.repo}#${v.replace("#", "")}` : v] }))} />
          </VCard>
        </div>
      </div>
      {prs.map((p, i) => <PrChanges key={`${p.repo}#${p.number}`} p={p} taskRepo={t.repo} defaultOpen={i === 0} />)}
      {finishing && <DoneDialog t={t} onClose={() => setFinishing(false)}
        onDone={async (body) => { if (await act("Mark done", () => api.updateTask(t.id, { status: "done", ...body }))) setFinishing(false); }} />}
    </div>
  );
}

/** Markdown with the summary's `###` headers: small, bold, with room above each but the first. */
const REPORT_MD = "prose-headings:text-heading prose-h3:mt-4 prose-h3:mb-1 prose-h3:text-[13px] prose-h3:font-semibold prose-h3:first:mt-0 prose-p:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0";

/** The outcome summary (`taskSummary`) of the TASK, not of its last run: the whole report of its
 *  primary source (the task's report, else its main-change run), always in full (Finn: never a cut),
 *  with a header per section — What, Why, How, This run, Remaining, Decisions, Verification, Commits.
 *  The task's PRs under it, and Other reports for the other sources. Each worker's and errand's
 *  report is read from its turns (`/api/tasks/<id>/reports`, by workstream id), so a reaped,
 *  archived worker counts. */
function TaskSummaryCard({ t, prs }: { t: TaskView; prs: TaskPrLink[] }) {
  const rows = useWorkstreams();
  const [open, setOpen] = useState(false);
  const agents = t.agents.filter((a) => a.repo !== AGENTS_REPO);
  // A run that starts or ends changes a board row, and so the key: the reports are read again.
  const live = agents.map((a) => agentRow(a, rows)?.agentStatus ?? "").join(",");
  const read = useQuery({
    queryKey: ["task-reports", t.id, t.updatedAt, agents.length, live],
    queryFn: () => api.taskReports(t.id).then((r) => r.reports), enabled: agents.length > 0, staleTime: 30_000,
    placeholderData: (prev) => prev,
  }, queryClient);
  const reports = (read.data ?? []).flatMap((r) => {
    const a = agents.find((x) => x.workstreamId === r.workstreamId);
    const rep = a && newestReport(agentLabel(a, rows), r.turns);
    return rep ? [rep] : [];
  });
  const running = agents.some((a) => agentRow(a, rows)?.agentStatus === "running");
  const sum = taskSummary(t, reports, running);
  if (!sum) return null;
  const others = sum.full.filter((f) => !f.primary);
  const prChips = prs.length > 0 && (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1" data-slot="task-summary-prs">
      {prs.map((p) => <PrChip key={`${p.repo}#${p.number}`} p={p} taskRepo={t.repo} />)}
    </span>
  );
  return (
    <VCard title="Summary" slot="task-summary" bodyClass="px-4 py-3 text-[13px]"
      aside={others.length > 0 && <Button variant="ghost" size="sm" className="h-7 text-[13px]" data-slot="task-summary-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? "Hide other reports" : `Other reports (${others.length})`}<ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />
      </Button>}>
      <p className="text-muted-foreground mb-2 text-xs" data-slot="task-summary-source">{sum.label}</p>
      <div data-slot="task-summary-text"><Markdown className={REPORT_MD}>{sum.report}</Markdown></div>
      {prChips && <div className="text-muted-foreground mt-3 text-xs" data-slot="task-summary-pr-row">{prChips}</div>}
      {open && (
        <div className="mt-3 space-y-4 border-t pt-3" data-slot="task-summary-full">
          {others.map((f, i) => (
            <div key={i} className="min-w-0 space-y-1">
              <p className="text-muted-foreground text-xs">{f.label}</p>
              <Markdown className={REPORT_MD}>{f.body}</Markdown>
            </div>
          ))}
        </div>
      )}
    </VCard>
  );
}

/** The task's request, folded at first (Finn): its first readable line, and Show for the whole text
 *  with the summary's headers (`structureMarkdown`). */
function RequestCard({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const md = useMemo(() => structureMarkdown(text), [text]);
  const first = readableLines(text, 1)[0];
  return (
    <VCard title="Request" slot="task-text" bodyClass="px-4 py-3 text-[13px]"
      aside={first && <Button variant="ghost" size="sm" className="h-7 text-[13px]" data-slot="task-text-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? "Hide" : "Show"}<ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />
      </Button>}>
      {!first
        ? <p className="text-muted-foreground">No text.</p>
        : open
          ? <div data-slot="task-text-full"><Markdown className={REPORT_MD}>{md}</Markdown></div>
          : <p className="text-muted-foreground truncate" data-slot="task-text-preview">{first}</p>}
    </VCard>
  );
}

/** Every shot the task's agents reported (the agent page's Screenshots card over each of them),
 *  newest run first. A named agent has no shots of its own: its workers are linked too. */
function TaskScreenshots({ t }: { t: TaskView }) {
  const rows = useWorkstreams();
  const agents = t.agents.filter((a) => a.repo !== AGENTS_REPO);
  const sources = agents.map((a) => ({ repo: a.repo, branch: a.branch, label: agentLabel(a, rows) }));
  // A run that ends changes the board row: read the shots again.
  const version = agents.map((a) => agentRow(a, rows)?.agentStatus ?? "").join(",");
  if (!sources.length) return null;
  return <ScreenshotsCard sources={sources} version={version} />;
}

/** One linked agent on a task's page: its chat link, when it was linked and Unlink; then, for a
 *  worker on the board, its live state, PR parts and last report (AgentSignals). */
function TaskAgentItem({ a, busy, onUnlink }: { a: TaskAgentLink; busy: boolean; onUnlink: () => void }) {
  const row = agentRow(a, useWorkstreams());
  return (
    <div data-slot="task-agent-item" className="flex min-h-10 flex-col gap-1.5 px-4 py-2 text-[13px]">
      <div className="flex min-w-0 items-center gap-2">
        <AgentLink a={a} />
        <span className="text-muted-foreground ml-auto shrink-0 text-xs">{ago(a.linkedAt)}</span>
        <UnlinkButton label={`Unlink ${agentRef(a)}`} busy={busy} onClick={onUnlink} />
      </div>
      {row && <AgentSignals row={row} />}
    </div>
  );
}

function UnlinkButton({ label, busy, onClick }: { label: string; busy: boolean; onClick: () => void }) {
  return (
    <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label={label} data-slot="task-unlink" disabled={busy} onClick={onClick}>
      <X className="size-3.5" />
    </Button>
  );
}

/** One input and Link, at the foot of a card. Cleared once the link is made. */
function LinkForm({ slot, placeholder, busy, onLink }: { slot: string; placeholder: string; busy: boolean; onLink: (v: string) => Promise<boolean> }) {
  const [v, setV] = useState("");
  const submit = async () => { if (v.trim() && (await onLink(v.trim()))) setV(""); };
  return (
    <form data-slot={slot} className="flex items-center gap-2 px-4 py-2.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Input value={v} onChange={(e) => setV(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="h-8 text-[13px]" />
      <Button type="submit" variant="outline" size="sm" className="h-8" disabled={busy || !v.trim()}>Link</Button>
    </form>
  );
}

/** A card with text and Edit: the note and the report. */
function EditableText({ title, slot, value, empty, busy, onSave }: { title: string; slot: string; value: string; empty: string; busy: boolean; onSave: (v: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <VCard title={title} slot={slot} bodyClass="px-4 py-3 text-[13px]"
      aside={draft === null && <Button variant="ghost" size="sm" className="h-7 text-[13px]" data-slot={`${slot}-edit`} onClick={() => setDraft(value)}>Edit</Button>}>
      {draft !== null ? (
        <div className="space-y-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={4} autoFocus data-slot={`${slot}-input`} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setDraft(null)}>Cancel</Button>
            <Button size="sm" data-slot={`${slot}-save`} disabled={busy} onClick={() => void onSave(draft).then((ok) => { if (ok) setDraft(null); })}>Save</Button>
          </div>
        </div>
      ) : value.trim() ? <Markdown>{value}</Markdown> : <p className="text-muted-foreground">{empty}</p>}
    </VCard>
  );
}

/** Mark done: a task needs a delivery record (shared/tasks.ts `doneRefusal`): a linked PR, a report,
 *  or "needs no merge". The bridge checks it too. */
function DoneDialog({ t, onClose, onDone }: { t: TaskView; onClose: () => void; onDone: (body: { report?: string; noPr?: boolean }) => Promise<void> }) {
  const [report, setReport] = useState(t.report ?? "");
  const [noPr, setNoPr] = useState(false);
  const [busy, setBusy] = useState(false);
  const delivered = t.prs.length > 0 || report.trim() !== "" || noPr;
  const id = useId();
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent data-slot="task-done-dialog">
        <DialogHeader>
          <DialogTitle>Mark {taskRef(t.id)} done</DialogTitle>
          <DialogDescription>
            {t.prs.length ? `Its ${t.prs.length === 1 ? "PR delivers" : `${t.prs.length} PRs deliver`} it. The task shows done when a PR merges.` : "Attach a report, or say that it needs no merge."}
          </DialogDescription>
        </DialogHeader>
        <Field label="Report (optional)"><Textarea data-slot="task-done-report" value={report} onChange={(e) => setReport(e.target.value)} rows={5} placeholder="What was done, and what you found" /></Field>
        {t.prs.length === 0 && (
          <div className="flex items-center gap-2 text-[13px]">
            <Checkbox id={id} data-slot="task-done-nopr" checked={noPr} onCheckedChange={(v) => setNoPr(v === true)} />
            <label htmlFor={id} className="cursor-pointer">It needs no merge</label>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button data-slot="task-done-confirm" disabled={busy || !delivered}
            onClick={() => { setBusy(true); void onDone({ ...(report.trim() ? { report: report.trim() } : {}), ...(noPr ? { noPr: true } : {}) }).finally(() => setBusy(false)); }}>
            Mark done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
