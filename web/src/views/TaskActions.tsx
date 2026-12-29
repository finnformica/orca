// A task's quick actions: the Agents rows' ⋯ menu (WorkstreamActions.tsx `WorkstreamMenuItems`, the
// SAME items and store calls: Open ▸, Copy ▸, Merge ▸, PR ▸, Agent ▸, Slack ▸, Verified, Rename,
// Hide, Close) for each workstream the task has (lib/taskActions.ts `taskActionTargets`). One target
// fills the menu; several are one submenu each (a phone: pick one, then its items). A PR with no
// board row gets what needs no row: open it and copy its link. Three ways in: a right-click on a task
// row, a long-press on a task row (touch), and the ⋯ button on a task row and the task page's header.
// A PR row on the task's page has its own ⋯ (`PrActions`): the same items for that PR's workstream,
// plus Orca's merge queue (Merge when green / Cancel merge when green) and Unlink from task.
// The task's own item is last: Close task, behind a confirm that names each open PR Orca closes.
import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, CircleX, ExternalLink, GitPullRequest, Link, ListX, MoreVertical, Timer, TimerOff } from "lucide-react";
import { disableAutoMerge, hideRowsWhile, mergeWhenGreen, useWorkstreams, type Row } from "../store";
import { prMarkdownLink } from "../workstream";
import { taskActionTargets, type TaskActionTarget } from "@/lib/taskActions";
import { taskClosePlan } from "@/lib/taskView";
import { queryClient } from "@/lib/queryClient";
import { beginTaskClose, endTaskClose } from "@/lib/taskOverlay";
import { notifyLocal } from "@/lib/notificationStore";
import { api } from "../api";
import { copyText } from "@/lib/dialogs";
import { useNarrow } from "@/lib/viewport";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ActionItem, ActionSep, ActionSheet, ActionSub, HideUntilDialog, RenameDialog, WorkstreamMenuItems, useActionRunner, type ActionRunner } from "./WorkstreamActions";
import type { TaskPrLink, TaskView } from "../../../shared/tasks";

export type MenuPoint = { x: number; y: number };

/** How long a finger holds still on a task row before its menu opens. */
const LONG_PRESS_MS = 500;
/** A finger that moves further than this is a scroll, never a long-press. */
const LONG_PRESS_SLOP_PX = 10;

/** A task row's ways into its menu: right-click (a mouse) and long-press (touch). A touch's own
 *  contextmenu is ignored (it fires too on a long-press, and on Android while you scroll); a long-press
 *  is a timer the browser's pointercancel (a scroll) or a move past the slop stops. The click that
 *  ends a long-press does not open the task. Not `enabled` (no target), the browser keeps its menu. */
export function useTaskMenu(enabled = true) {
  const [at, setAt] = useState<MenuPoint | null>(null);
  const pointer = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const start = useRef<MenuPoint | null>(null);
  const fired = useRef(false);
  const cancel = () => { clearTimeout(timer.current); start.current = null; };
  const onLink = (e: { target: EventTarget }) => Boolean((e.target as HTMLElement).closest("a, button, input, textarea"));
  const handlers = {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      pointer.current = e.pointerType;
      fired.current = false;
      if (!enabled || e.pointerType !== "touch" || onLink(e)) return;
      cancel();
      const p = { x: e.clientX, y: e.clientY };
      start.current = p;
      timer.current = setTimeout(() => { start.current = null; fired.current = true; navigator.vibrate?.(10); setAt(p); }, LONG_PRESS_MS);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const s = start.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      if (!enabled || onLink(e)) return; // a link keeps the browser's own menu
      e.preventDefault();
      if (pointer.current === "touch") return;
      const r = e.currentTarget.getBoundingClientRect();
      setAt(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 16, y: r.bottom });
    },
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      if (!fired.current) return;
      fired.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
  return { at, close: () => setAt(null), handlers };
}

/** The menu for one task. `at` opens it at a point (a row's right-click; on a phone, its long-press
 *  opens the sheet). `button` draws the ⋯ trigger (a task row, the task page's header). With no
 *  target it draws nothing. */
export function TaskActions({ t, at, onClose, button = false }: { t: TaskView; at?: MenuPoint | null; onClose?: () => void; button?: boolean }) {
  const rows = useWorkstreams();
  // The dialog mounts at the first Close, then stays mounted: dialog.close(), never an unmount.
  const [closing, setClosing] = useState<boolean | null>(null);
  const targets = taskActionTargets(t, rows);
  const footer = taskClosePlan(t).canClose
    ? <>{targets.length > 0 && <ActionSep />}<ActionItem icon={CircleX} destructive onSelect={() => setClosing(true)}>Close task</ActionItem></>
    : undefined;
  return (
    <>
      <ActionsMenu title={t.title} backLabel={`All of t${t.id}`} targets={targets} at={at} onClose={onClose} button={button} label="Task actions" footer={footer} />
      {closing !== null && <CloseTaskDialog t={t} open={closing} onClose={() => setClosing(false)} />}
    </>
  );
}

/** Close a task, optimistically: the task shows closed (and leaves an open-only list), its PRs show
 *  closed and its cards leave the board in the click's frame. The bridge's close (its PRs on GitHub,
 *  its cards, the task) runs in the background. A failure puts all of it back and is a toast. A
 *  module function, not the dialog's: the row that holds the dialog unmounts as the task leaves. */
export function closeTaskNow(t: TaskView): Promise<void> {
  const plan = taskClosePlan(t);
  const undo = beginTaskClose(t);
  const cards = [...plan.cards, ...plan.prs.flatMap((p) => (p.branch ? [{ repo: p.repo, branch: p.branch }] : []))];
  return hideRowsWhile(cards, () => api.closeTask(t.id)).then(
    (r) => {
      queryClient.setQueryData(["task", t.id], r.task);
      endTaskClose(t.id);
      if (r.warnings.length) notifyLocal({ kind: "action_failed", repo: "", title: "Tasks · Close task", label: "Close task", body: r.warnings.join("\n"), copy: r.warnings.join("\n") });
    },
    (e) => {
      undo();
      endTaskClose(t.id);
      const error = e instanceof Error ? e.message : String(e);
      notifyLocal({ kind: "action_failed", repo: "", title: `Tasks · Close task t${t.id}`, label: "Close task failed", body: error, copy: `Action: Close task t${t.id}\nError:\n${error}`, ask: `Close task t${t.id} failed: ${error}. Please investigate.` });
    },
  );
}

/** The confirm of Close task: it names each open PR Orca closes on GitHub and the cards it archives.
 *  A native <dialog>, like the other menu dialogs (RenameDialog): it stays mounted and opens with
 *  showModal(). A Radix Dialog opened from a Radix menu item fights the menu's focus trap. */
function CloseTaskDialog({ t, open, onClose }: { t: TaskView; open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const plan = taskClosePlan(t);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  const close = () => { onClose(); void closeTaskNow(t); };
  return (
    // Clicks and keys in the dialog stop here: the dialog sits inside the task row.
    <dialog ref={ref} data-slot="task-close-dialog" onClose={onClose} onCancel={onClose} onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); if (e.target === ref.current) onClose(); }} // backdrop click → close
      className="bg-card text-foreground m-auto w-[28rem] max-w-[90vw] cursor-default rounded-lg border p-0 shadow-modal backdrop:bg-black/50">
      <div className="flex flex-col gap-3 p-4">
        <div className="text-sm font-medium">Close t{t.id}?</div>
        <p className="text-muted-foreground text-[13px]">The task shows “{plan.after}”.</p>
        <ul className="list-disc space-y-1 pl-5 text-[13px]" data-slot="task-close-plan">
          {plan.prs.map((p) => <li key={`${p.repo}#${p.number}`} data-slot="task-close-pr">Orca closes PR <span className="font-medium">{p.repo}#{p.number}</span>{p.title ? ` “${p.title}”` : ""} on GitHub, with a comment.</li>)}
          {plan.cards.length > 0 && <li>{plan.cards.length === 1 ? "Orca archives 1 agent card: its agent stops and its worktree goes." : `Orca archives ${plan.cards.length} agent cards: their agents stop and their worktrees go.`}</li>}
          {plan.prs.length === 0 && plan.cards.length === 0 && <li>No PR or agent card changes.</li>}
        </ul>
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="button" size="sm" variant="destructive" data-slot="task-close-confirm" onClick={close}>
            {plan.prs.length ? `Close task and ${plan.prs.length === 1 ? "PR" : `${plan.prs.length} PRs`}` : "Close task"}
          </Button>
        </div>
      </div>
    </dialog>
  );
}

/** The ⋯ of one PR row on a task's page: its workstream's items (the Agents row's menu) when the
 *  board has a row for it, else open and copy; first Orca's merge queue for an open PR and, for a
 *  PR linked by hand, Unlink from task (it replaced the row's ✕). */
export function PrActions({ p, onUnlink }: { p: TaskPrLink; onUnlink?: () => void }) {
  const rows = useWorkstreams();
  const row = rows.find((r) => r.repo === p.repo && r.prNumber === p.number);
  const target: TaskActionTarget<Row> = row ? { key: `${row.repo}::${row.branch}`, label: row.title || row.branch, row } : { key: `${p.repo}#${p.number}`, label: `${p.repo}#${p.number}`, pr: p };
  return <ActionsMenu title={p.title ?? `${p.repo}#${p.number}`} targets={[target]} button label={`Actions for ${p.repo}#${p.number}`} slot="task-pr-actions"
    extra={(runner) => <PrExtras row={row} runner={runner} onUnlink={onUnlink} />} />;
}

/** The PR row's own items, above the workstream's: the merge queue's mark on or off, and Unlink. */
function PrExtras({ row, runner, onUnlink }: { row?: Row; runner?: ActionRunner; onUnlink?: () => void }) {
  // GitHub's own auto-merge is on: PR ▸ Disable auto-merge turns it off; the queue adds nothing.
  const queue = row?.prNumber && row.lane !== "DONE" && runner && (row.mergeWhenGreen || !row.autoMergeEnabled) ? { row, runner } : undefined;
  if (!queue && !onUnlink) return null;
  return (
    <>
      {queue && (queue.row.mergeWhenGreen
        ? <ActionItem icon={TimerOff} busy={queue.runner.isBusy("Cancel merge when green")} onSelect={queue.runner.run("Cancel merge when green", () => disableAutoMerge(queue.row))}>Cancel merge when green</ActionItem>
        : <ActionItem icon={Timer} busy={queue.runner.isBusy("Merge when green")} onSelect={queue.runner.run("Merge when green", () => mergeWhenGreen(queue.row))}>Merge when green</ActionItem>)}
      {onUnlink && <ActionItem icon={ListX} onSelect={() => onUnlink()}>Unlink from task</ActionItem>}
      <ActionSep />
    </>
  );
}

/** One ⋯ menu over targets: one target fills it, several are one submenu each (a phone: pick one,
 *  then its items). `extra` puts items above the first target's (its runner when it has a row). */
function ActionsMenu({ title, backLabel, targets, at, onClose, button = false, label, slot = "task-actions-trigger", extra, footer }: {
  title: string; backLabel?: string; targets: TaskActionTarget<Row>[]; at?: MenuPoint | null; onClose?: () => void; button?: boolean; label: string; slot?: string;
  extra?: (runner?: ActionRunner) => ReactNode;
  /** Items below every target's (the task's Close task), shown with no target too. */
  footer?: ReactNode;
}) {
  const narrow = useNarrow();
  const { forRow } = useActionRunner();
  // The row stays after a dialog closes, so the dialog stays mounted: dialog.close(), never an unmount.
  const [dialog, setDialog] = useState<{ kind: "rename" | "hide" | null; row: Row } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  if (targets.length === 0 && !footer) return null;

  const first = targets[0];
  const lead = first && extra?.("row" in first ? forRow(first.row) : undefined);
  const itemsFor = (target: TaskActionTarget<Row>) => "row" in target
    ? <WorkstreamMenuItems row={target.row} runner={forRow(target.row)}
        onRename={() => setDialog({ kind: "rename", row: target.row })} onHideUntil={() => setDialog({ kind: "hide", row: target.row })} />
    : <PrItems p={target.pr} />;
  // Desktop: one submenu per target when there are several.
  const items = <>
    {first && targets.length === 1
      ? <>{lead}{itemsFor(first)}</>
      : targets.map((target) => <ActionSub key={target.key} label={target.label}>{itemsFor(target)}</ActionSub>)}
    {footer}
  </>;
  // A phone: a list of targets first, then the picked one's items (nested groups read badly there).
  const pick = picked ? targets.find((x) => x.key === picked) : targets.length === 1 ? first : undefined;
  const sheetItems = pick
    ? <>
        {targets.length > 1 && <ActionItem icon={ArrowLeft} onSelect={(e) => { e.preventDefault(); setPicked(null); }}>{backLabel ?? "Back"}</ActionItem>}
        {targets.length === 1 && lead}
        {itemsFor(pick)}
        {targets.length === 1 && footer}
      </>
    : <>
        {targets.map((target) => (
          <ActionItem key={target.key} icon={"row" in target ? ChevronRight : GitPullRequest} onSelect={(e) => { e.preventDefault(); setPicked(target.key); }}>{target.label}</ActionItem>
        ))}
        {footer}
      </>;
  const sheetShown = sheetOpen || (narrow && Boolean(at));
  const closeSheet = () => { setSheetOpen(false); setPicked(null); onClose?.(); };
  const sheetTitle = pick && targets.length > 1 ? pick.label : title;

  return (
    // Clicks in the menu's portals and dialogs bubble through React to the row: they stop here.
    <span className="contents" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} data-slot="task-actions-menu">
      {button && (narrow
        ? <Button variant="ghost" size="icon" className="size-7" aria-label={label} aria-haspopup="menu" aria-expanded={sheetShown} data-slot={slot}
            onClick={() => setSheetOpen(true)}><MoreVertical className="size-4" /></Button>
        : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-7" aria-label={label} data-slot={slot}><MoreVertical className="size-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[12rem]" data-slot="task-actions-dropdown">{items}</DropdownMenuContent>
          </DropdownMenu>
        ))}
      {at && !narrow && createPortal(
        // Right-click: the same items at the pointer, on a zero-size anchor in <body> (the page column's
        // `contain: layout paint` would place a `fixed` anchor against the column), as on the Agents rows.
        <DropdownMenu key={`${at.x},${at.y}`} open onOpenChange={(o) => { if (!o) onClose?.(); }}>
          <DropdownMenuTrigger asChild>
            <span data-slot="context-anchor" aria-hidden="true" tabIndex={-1} style={{ position: "fixed", left: at.x, top: at.y, width: 0, height: 0 }} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={0} data-slot="task-context-menu" aria-label={`Actions for ${title}`} className="min-w-[12rem]"
            onCloseAutoFocus={(e) => e.preventDefault()}>
            {items}
          </DropdownMenuContent>
        </DropdownMenu>,
        document.body,
      )}
      {narrow && <ActionSheet open={sheetShown} onClose={closeSheet} title={sheetTitle}>{sheetItems}</ActionSheet>}
      {dialog && <RenameDialog key={`rename:${dialog.row.repo}::${dialog.row.branch}`} row={dialog.row} open={dialog.kind === "rename"} onClose={() => setDialog({ ...dialog, kind: null })} />}
      {dialog && <HideUntilDialog key={`hide:${dialog.row.repo}::${dialog.row.branch}`} row={dialog.row} open={dialog.kind === "hide"} onClose={() => setDialog({ ...dialog, kind: null })} onFail={(e) => forRow(dialog.row).fail("Hide", e)} />}
    </span>
  );
}

/** A PR with no board row: the items that need only its number and URL. */
function PrItems({ p }: { p: TaskPrLink }) {
  const url = p.url;
  const fallback = `${location.origin}/${p.repo}/prs/${p.number}`;
  return (
    <>
      {url && <ActionItem icon={ExternalLink} onSelect={() => window.open(url, "_blank", "noreferrer")}>PR on GitHub</ActionItem>}
      <ActionItem icon={Link} onSelect={() => void copyText(url ?? fallback, "PR link")}>Copy PR link</ActionItem>
      {url && <ActionItem icon={Link} onSelect={() => void copyText(prMarkdownLink({ title: p.title ?? `${p.repo}#${p.number}`, prUrl: url }), "PR markdown link")}>Copy PR as markdown link</ActionItem>}
    </>
  );
}
