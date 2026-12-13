// The Tasks page, Orca's home page (docs/design/task-first.md, phase 2): one row per task with its
// shown state, owner, agents and PRs; and a task's own page with its text, note, report, links and the
// actions the API has (status, done, link and unlink). Agents stay one click away: each linked agent
// opens its existing chat. Data: GET /api/tasks and /api/tasks/<id> (server/taskRoutes.ts) through the
// one query cache (lib/useTasks.ts), refetched every 10 s like the Inbox and whenever the board's rows
// change. The rules are pure in lib/taskView.ts; the view lives in the URL, so a filtered view is a link.
// A linked agent with a board row is drawn with the Agents rows' own parts (AgentParts.tsx): its live
// state, its PR's state, merge mark, CI and preview link, and its last report.
import { useId, useState, type MouseEvent, type ReactNode } from "react";
import { getDefaultStore } from "jotai";
import { ChevronDown, GitPullRequest, ListTodo, MessageSquare, Plus, Quote, X } from "lucide-react";
import { api } from "../api";
import { useRepos, useWorkstreams, type Row } from "../store";
import { TerminalDialog } from "@/components/Terminal";
import { ago } from "../workstream";
import { TASK_KINDS, statusLabel, type TaskAgentLink, type TaskKind, type TaskPrLink, type TaskView } from "../../../shared/tasks";
import { agentSide, sideLabel } from "../../../shared/rooms";
import {
  EMPTY_TASK_QUERY, USER_OWNER, agentLabel, agentRef, agentRow, agentTarget, filterTasks, parseTaskQuery, prStateLabel, prsBesideAgents, shownTone,
  taskFacets, taskPath, taskQueryString, taskRef, type TaskQuery,
} from "@/lib/taskView";
import { queryClient } from "@/lib/queryClient";
import { useTask, useTasks } from "@/lib/useTasks";
import { orchestratorTabAtom } from "@/lib/atoms";
import { openOrchestrator } from "@/lib/orchestratorOpen";
import { notifyLocal } from "@/lib/notificationStore";
import { navigate, useSearch } from "@/lib/route";
import { cn } from "@/lib/utils";
import { Empty, Pill, RepoBadge, RowSkeleton, VCard } from "@/components/console";
import { AgentPill } from "@/components/AgentPill";
import { Markdown } from "@/components/Markdown";
import { CiChip } from "./PrPanels";
import { AgentSignals, PrSignals } from "./AgentParts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

const NO_REPO = "__none";

const failed = (label: string, e: unknown) => {
  const error = e instanceof Error ? e.message : String(e);
  notifyLocal({ kind: "action_failed", repo: "", title: `Tasks · ${label}`, label, body: error, copy: `Action: ${label}\nError:\n${error}`, ask: `${label} on the Tasks page failed: ${error}. Please investigate.` });
};

/** A change's answer is the task as it is now: show it, and read the list again. */
function applied(task: TaskView) {
  queryClient.setQueryData(["task", task.id], task);
  void queryClient.invalidateQueries({ queryKey: ["tasks"] });
}

/** Open a named agent's chat: the orchestrator's panel (a phone: its page) on that agent's tab. */
function openAgentChat(name: string) {
  openOrchestrator();
  getDefaultStore().set(orchestratorTabAtom, name);
}

// ── The list ───────────────────────────────────────────────────────────────────────────────────

export function TasksPage() {
  const search = useSearch();
  const q = parseTaskQuery(search);
  const go = (next: Partial<TaskQuery>) => navigate(`/${taskQueryString({ ...q, ...next })}`, true);
  const query = useTasks();
  const [creating, setCreating] = useState(false);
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
          <p className="text-muted-foreground mt-1 text-sm">The work you asked for, with the agents on it and the PRs that deliver it.</p>
        </div>
        <Button size="sm" data-slot="task-new" onClick={() => setCreating(true)}><Plus className="size-4" /> New task</Button>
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
      {creating && <NewTask onClose={() => setCreating(false)} />}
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
  // A worker on the board gets its own line (AgentSignals); the rest stay links in the meta line.
  const live = t.agents.flatMap((a) => { const row = agentRow(a, rows); return row ? [{ a, row }] : []; });
  const others = t.agents.filter((a) => !agentRow(a, rows));
  const prs = prsBesideAgents(t, rows);
  return (
    <div data-slot="task-row" data-task={t.id} data-shown={t.shown} role="link" tabIndex={0} onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter") open(); }}
      className="hover:bg-accent/40 flex cursor-pointer flex-col gap-1.5 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{taskRef(t.id)}</span>
        <span className="min-w-0 truncate text-[13px] font-medium" data-slot="task-title">{t.title}</span>
        {t.repo && <RepoBadge repo={t.repo} />}
        <span className="ml-auto shrink-0"><Pill tone={shownTone(t.shown)} slot="task-state">{t.shown}</Pill></span>
      </div>
      <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <span data-slot="task-kind">{t.kind}</span>
        <Owner owner={t.owner} />
        <SourceLink source={t.source} />
        {others.length > 0 && <span className="flex flex-wrap items-center gap-1.5" data-slot="task-agents">{others.map((a) => <AgentLink key={a.workstreamId} a={a} />)}</span>}
        {prs.length > 0 && <span className="flex flex-wrap items-center gap-1.5" data-slot="task-prs">{prs.map((p) => <PrChip key={`${p.repo}#${p.number}`} p={p} taskRepo={t.repo} />)}</span>}
        <span className="ml-auto">updated {ago(t.updatedAt)}</span>
      </div>
      {live.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2 pt-0.5" data-slot="task-agent-lines">
          {live.map(({ a, row }) => <AgentSignals key={a.workstreamId} row={row} lead={<AgentLink a={a} />} />)}
        </div>
      )}
    </div>
  );
}

/** The owner agent as its pill; no owner = the user. */
function Owner({ owner }: { owner?: string }) {
  return owner
    ? <span className="flex items-center gap-1" data-slot="task-owner">owner <AgentPill name={owner} label={sideLabel(agentSide(owner))} /></span>
    : <span data-slot="task-owner">owner: you</span>;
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
 *  the preview link. Else pr_state's word and, while open, the board's CI chip. */
function PrChip({ p, taskRepo }: { p: TaskPrLink; taskRepo?: string }) {
  const rows = useWorkstreams();
  const row = rows.find((r) => r.repo === p.repo && r.prNumber === p.number);
  const ci = p.state?.toUpperCase() === "OPEN" ? row?.ciStatus : undefined;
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
    </span>
  );
}

// ── New task ───────────────────────────────────────────────────────────────────────────────────

function NewTask({ onClose }: { onClose: () => void }) {
  const repos = useRepos();
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [kind, setKind] = useState<TaskKind>("code");
  const [repo, setRepo] = useState(NO_REPO);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const { task } = await api.createTask({ title: title.trim(), text: text.trim(), kind, ...(repo !== NO_REPO ? { repo } : {}) });
      applied(task);
      onClose();
      navigate(taskPath(task.id));
    } catch (e) { failed("New task", e); } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent data-slot="task-new-dialog">
        <DialogHeader><DialogTitle>New task</DialogTitle><DialogDescription>A task is pending until an agent starts on it.</DialogDescription></DialogHeader>
        <div className="space-y-3">
          <Field label="Title"><Input data-slot="task-new-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="Two to eight words" autoFocus /></Field>
          <Field label="Text"><Textarea data-slot="task-new-text" value={text} onChange={(e) => setText(e.target.value)} rows={5} placeholder="The request in full" /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Kind">
              <Select value={kind} onValueChange={(v) => setKind(v as TaskKind)}>
                <SelectTrigger data-slot="task-new-kind" aria-label="Kind"><SelectValue /></SelectTrigger>
                <SelectContent>{TASK_KINDS.map((k) => <SelectItem key={k} value={k}>{k}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
            <Field label="Repo">
              <Select value={repo} onValueChange={setRepo}>
                <SelectTrigger data-slot="task-new-repo" aria-label="Repo"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_REPO}>No repo</SelectItem>
                  {repos.map((r) => <SelectItem key={r.name} value={r.name}>{r.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button data-slot="task-create" disabled={busy || !title.trim()} onClick={() => void save()}>Make task</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="space-y-1.5"><Label className="text-[13px]">{label}</Label>{children}</div>;
}

// ── One task ───────────────────────────────────────────────────────────────────────────────────

export function TaskPage({ id }: { id: number }) {
  const query = useTask(id);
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
          </div>
        </div>
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          <Pill tone={shownTone(t.shown)} slot="task-state">{t.shown}</Pill>
          {t.shown !== stored && <span data-slot="task-stored">stored: {stored}</span>}
          <span>{t.kind}</span>
          {t.repo ? <RepoBadge repo={t.repo} /> : <span>no repo</span>}
          <Owner owner={t.owner} />
          <SourceLink source={t.source} />
          <span>made {ago(t.createdAt)} by {t.origin === "user" ? "you" : t.origin}</span>
          <span>updated {ago(t.updatedAt)}</span>
          {t.doneAt && <span>done {ago(t.doneAt)}</span>}
        </div>
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="min-w-0 space-y-5">
          <VCard title="Request" slot="task-text" bodyClass="px-4 py-3 text-[13px]">
            {t.text.trim() ? <Markdown>{t.text}</Markdown> : <p className="text-muted-foreground">No text.</p>}
          </VCard>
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
            {t.prs.length === 0 && <p className="text-muted-foreground px-4 py-3 text-[13px]">No PR yet.</p>}
            {t.prs.map((p) => (
              <div key={`${p.repo}#${p.number}`} className="flex min-h-10 flex-col gap-1 px-4 py-2 text-[13px]">
                <div className="flex items-center gap-2">
                  <PrChip p={p} taskRepo={t.repo} />
                  {p.via === "branch" && <span className="text-muted-foreground text-xs">from an agent's branch</span>}
                  {p.via === "link" && <span className="ml-auto"><UnlinkButton label={`Unlink ${p.repo}#${p.number}`} busy={busy} onClick={() => void act("Unlink PR", () => api.linkTask(t.id, { prs: [`${p.repo}#${p.number}`], remove: true }))} /></span>}
                </div>
                {p.title && <span className="text-muted-foreground truncate text-xs">{p.title}</span>}
              </div>
            ))}
            <LinkForm slot="task-link-pr" placeholder={t.repo ? "123 or repo#123" : "repo#123"} busy={busy}
              onLink={(v) => act("Link PR", () => api.linkTask(t.id, { prs: [/^#?\d+$/.test(v) && t.repo ? `${t.repo}#${v.replace("#", "")}` : v] }))} />
          </VCard>
        </div>
      </div>
      {finishing && <DoneDialog t={t} onClose={() => setFinishing(false)}
        onDone={async (body) => { if (await act("Mark done", () => api.updateTask(t.id, { status: "done", ...body }))) setFinishing(false); }} />}
    </div>
  );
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
