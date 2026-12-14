// A task's quick actions: the Agents rows' ⋯ menu (WorkstreamActions.tsx `WorkstreamMenuItems`, the
// SAME items and store calls: Open ▸, Copy ▸, Merge ▸, PR ▸, Agent ▸, Slack ▸, Verified, Rename,
// Hide, Close) for each workstream the task has (lib/taskActions.ts `taskActionTargets`). One target
// fills the menu; several are one submenu each (a phone: pick one, then its items). A PR with no
// board row gets what needs no row: open it and copy its link. Three ways in: a right-click on a task
// row, a long-press on a task row (touch), and the ⋯ button on the task page's header.
import { createPortal } from "react-dom";
import { useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { ArrowLeft, ChevronRight, ExternalLink, GitPullRequest, Link, MoreVertical } from "lucide-react";
import { useWorkstreams, type Row } from "../store";
import { prMarkdownLink } from "../workstream";
import { taskActionTargets, type TaskActionTarget } from "@/lib/taskActions";
import { copyText } from "@/lib/dialogs";
import { useNarrow } from "@/lib/viewport";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ActionItem, ActionSheet, ActionSub, HideUntilDialog, RenameDialog, WorkstreamMenuItems, useActionRunner } from "./WorkstreamActions";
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
 *  opens the sheet). `button` draws the ⋯ trigger (the task page's header). With no target it draws
 *  nothing. */
export function TaskActions({ t, at, onClose, button = false }: { t: TaskView; at?: MenuPoint | null; onClose?: () => void; button?: boolean }) {
  const rows = useWorkstreams();
  const targets = taskActionTargets(t, rows);
  const narrow = useNarrow();
  const { forRow } = useActionRunner();
  // The row stays after a dialog closes, so the dialog stays mounted: dialog.close(), never an unmount.
  const [dialog, setDialog] = useState<{ kind: "rename" | "hide" | null; row: Row } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  if (targets.length === 0) return null;

  const itemsFor = (target: TaskActionTarget<Row>) => "row" in target
    ? <WorkstreamMenuItems row={target.row} runner={forRow(target.row)}
        onRename={() => setDialog({ kind: "rename", row: target.row })} onHideUntil={() => setDialog({ kind: "hide", row: target.row })} />
    : <PrItems p={target.pr} />;
  // Desktop: one submenu per target when there are several.
  const items = targets.length === 1
    ? itemsFor(targets[0]!)
    : targets.map((target) => <ActionSub key={target.key} label={target.label}>{itemsFor(target)}</ActionSub>);
  // A phone: a list of targets first, then the picked one's items (nested groups read badly there).
  const pick = picked ? targets.find((x) => x.key === picked) : targets.length === 1 ? targets[0] : undefined;
  const sheetItems = pick
    ? <>
        {targets.length > 1 && <ActionItem icon={ArrowLeft} onSelect={(e) => { e.preventDefault(); setPicked(null); }}>All of {`t${t.id}`}</ActionItem>}
        {itemsFor(pick)}
      </>
    : targets.map((target) => (
        <ActionItem key={target.key} icon={"row" in target ? ChevronRight : GitPullRequest} onSelect={(e) => { e.preventDefault(); setPicked(target.key); }}>{target.label}</ActionItem>
      ));
  const sheetShown = sheetOpen || (narrow && Boolean(at));
  const closeSheet = () => { setSheetOpen(false); setPicked(null); onClose?.(); };
  const title = pick && targets.length > 1 ? pick.label : t.title;

  return (
    // Clicks in the menu's portals and dialogs bubble through React to the row: they stop here.
    <span className="contents" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} data-slot="task-actions-menu">
      {button && (narrow
        ? <Button variant="ghost" size="icon" className="size-8" aria-label="Task actions" aria-haspopup="menu" aria-expanded={sheetShown} data-slot="task-actions-trigger"
            onClick={() => setSheetOpen(true)}><MoreVertical className="size-4" /></Button>
        : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-8" aria-label="Task actions" data-slot="task-actions-trigger"><MoreVertical className="size-4" /></Button>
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
          <DropdownMenuContent align="start" sideOffset={0} data-slot="task-context-menu" aria-label={`Actions for ${t.title}`} className="min-w-[12rem]"
            onCloseAutoFocus={(e) => e.preventDefault()}>
            {items}
          </DropdownMenuContent>
        </DropdownMenu>,
        document.body,
      )}
      {narrow && <ActionSheet open={sheetShown} onClose={closeSheet} title={title}>{sheetItems}</ActionSheet>}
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
