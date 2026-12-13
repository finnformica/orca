// The Agents page: the Team (one row per standing named agent, TeamSection.tsx), then the Sessions —
// Vercel's Deployments list, adapted: one filter dropdown per family (State,
// Activity, Repo), each with its choices' counts and a Clear — instance and orchestrated stay
// as the row's own column/badge rather than a pill — then one dense row per workstream with only
// what you act on (workstream.listColumns): the title over repo · model, the
// status (a spinner and a live elapsed time while running), the PR state + number, checks and the
// review cluster, the instance, when it last moved, and the actions. The title takes the room left;
// every other column is as wide as its widest cell, measured before paint (useListLayout), so the
// list never scrolls sideways. When the columns leave the title too narrow they fold into the row,
// one at a time (workstream.listLayout): Status, then Checks & review, then the PR; past that each
// row stacks as on a phone. A subline that still does not fit ends in a `+N` chip whose card lists
// the hidden items.
// Clicking a row opens its agent page; every action is in the trailing ⋯ and on right-click
// (WorkstreamActions, menu-only).
// On a phone (below md) each row stacks — title and status, then where it runs —
// with every action in its one ⋯ menu, and the filter choices and sort move into a Filters bottom sheet
// beside the search box.
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ThreadChips, useThreadSources } from "@/components/SourceChip";
import { useAtom, useAtomValue } from "jotai";
import { ArrowDown, ChevronDown, ListFilter, Loader2, Search, X } from "lucide-react";
import { agentQueryAtom, instanceScopeAtom, repoFilterAtom } from "@/lib/atoms";
import { navigate, useSearch } from "@/lib/route";
import { oneOf, persistedKey, readPersisted, usePersisted, writePersisted } from "@/lib/persisted";
import { useNarrow } from "@/lib/viewport";
import { afterDockMotion } from "@/lib/dock";
import { usePullToRefresh } from "@/lib/gestures";
import { BottomSheet } from "@/components/BottomSheet";
import { actionFailed } from "@/lib/notificationStore";
import { instanceChoices, modelFor, refresh, setHidden, thisInstance, useRepos, useReposLoaded, useWorkstreams, useWorkstreamsLoaded, type Row } from "../store";
import {
  DEFAULT_LIST_FILTER, detailPath, hiddenCount, hiddenLabel, hiddenState, toggleHidden, NO_QUICK_FILTER, QUICK_GROUPS, SORT_LABELS, applyQuickFilter, attentionReasons, dropStaleRepos, filterRows,
  LIST_ITEM_GAP_PX, NO_FOLD, browserKillLabel, listColumns, listLayout, modelBadge, notMergedCount, parseQuickFilter, promptInstruction, quickActive, quickCount, quickFilterQuery, quickGroupActive, clearQuickGroup, rowInstance, rowTone, sortRows, sublineDots, sublineOverflow, toggleNotMerged, toggleQuick,
  type ListColumn, type ListFold, type ListSort, type ListWidths, type QuickFilter, type QuickGroup, type RowTone, type SublineSepItem,
} from "../workstream";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BrowserKillBadge, Pill, RepoBadge, Skeleton, UpkeepNote, StatusDot, type DotTone } from "@/components/console";
import { TerminalDialog } from "@/components/Terminal";
import { ConditionBadges } from "./ConditionBadges";
import { useSummary, useTerminalOpen } from "@/lib/workstreamHooks";
import { QuickActionButtons, WorkstreamActions } from "./WorkstreamActions";
import { PreviewCell, PrPreviewInline } from "./PreviewControl";
import { ReviewCluster } from "./Review";
import { StatusDuration } from "./StatusCard";
import { PrNumberLink, StatePill, StatusLabel, TaskLinks, TasksToggle } from "./AgentParts";
import { useTasksByAgent } from "@/lib/useTasks";
import { agentKey } from "@/lib/taskView";
import type { TaskView } from "../../../shared/tasks";
import { VerifiedBadge } from "./VerifiedButton";
import { TeamSection } from "./TeamSection";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export function Agents() {
  return (
    <div className="space-y-5">
      <h1 className="text-heading text-2xl font-semibold tracking-tight max-md:hidden">Agents</h1>
      <TeamSection />
      <h2 className="text-heading text-base font-semibold">Sessions</h2>
      <AgentsList />
    </div>
  );
}

// How many placeholder rows to show while the first agents+PRs refresh is in flight — enough to fill
// a typical viewport without guessing the real count (which we don't have yet).
const SKELETON_ROWS = 6;

function AgentsList() {
  const all = useWorkstreams();
  const loaded = useWorkstreamsLoaded();
  const repo = useAtomValue(repoFilterAtom); // the top bar's scope
  const instance = useAtomValue(instanceScopeAtom); // the sidebar's scope
  const [q, setQ] = useAtom(agentQueryAtom);
  const search = useSearch();
  const repos = useRepos();
  const reposLoaded = useReposLoaded();
  const repoNames = repos.map((r) => r.name);
  // Dropping a repo chip's value needs the repo list, else "not loaded yet" reads as "no repos
  // configured" and wipes every one. Before it loads, the raw (unfiltered) value is used as-is —
  // the Clear button and the active-filter count still cover it; see the effect below for the drop.
  const parsedQuick = parseQuickFilter(search);
  const quick = reposLoaded ? dropStaleRepos(parsedQuick, repoNames) : parsedQuick;
  const [sort, setSort] = usePersisted<ListSort>(persistedKey("agents.sort"), "updated", oneOf(...(Object.keys(SORT_LABELS) as ListSort[])));
  const here = thisInstance();
  const filtersKey = persistedKey("agents.filters", repo); // the chips + search, per repo scope
  // The URL is the source of truth whenever it has a query (links keep working); /agents opened
  // bare restores this scope's last chips + search and writes them into the URL. Every change after
  // that is saved, so Clear (an empty query, no search) is remembered too.
  const restoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (restoredFor.current !== filtersKey) {
      restoredFor.current = filtersKey;
      if (!search) {
        const saved = readPersisted(filtersKey, NO_SAVED_FILTERS, isSavedFilters);
        const restoreQ = !q && saved.q; // a query the Find box just typed wins over the saved one
        if (restoreQ) setQ(saved.q);
        const query = quickFilterQuery(parseQuickFilter(saved.query)); // re-normalised: never trust stored text as-is
        if (query) { navigate(`/agents${query}`, true); return; }
        if (restoreQ) return;
      }
    }
    writePersisted(filtersKey, { query: quickFilterQuery(quick), q });
  }, [filtersKey, search, q]); // quick derives from search
  // A repo chip can go stale (a repo renamed or removed) — its chip then never renders, so it can't
  // be unticked by hand and would hide every row for good. Once the repo list has loaded, drop it
  // from the URL too (replace, no history step), so a stale link or a saved filter self-heals.
  useEffect(() => {
    if (!reposLoaded) return;
    if (quick !== parsedQuick) navigate(`/agents${quickFilterQuery(quick)}`, true);
  }, [reposLoaded, search, repoNames.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  // The scopes first (they hold on every page), then the search box, then the quick chips.
  const scoped = filterRows(all, { ...DEFAULT_LIST_FILTER, repo, instance, q }, here);
  const visible = sortRows(applyQuickFilter(scoped, quick, here), sort);
  const setQuick = (f: QuickFilter) => navigate(`/agents${quickFilterQuery(f)}`, true); // a filter change is not a history step
  const clear = () => { setQ(""); setQuick(NO_QUICK_FILTER); };
  const narrow = useNarrow();
  const listRef = useRef<HTMLDivElement>(null);
  const layout = useListLayout(listRef);
  const fold = layout.fold;
  const cols = listColumns(fold);
  // A phone, or a list too narrow for the grid (the docked panel open): rows stack, no column header.
  const stacked = narrow || fold.stacked;
  const byAgent = useTasksByAgent(); // each row's tasks, from the Tasks page's one query
  const sectionRef = useRef<HTMLElement>(null);
  const pull = usePullToRefresh(sectionRef, refresh, narrow); // a phone: pull down from the top to refresh
  return (
    <section ref={sectionRef} aria-label="Sessions" className="space-y-3">
      {narrow && pull.phase !== "idle" && (
        <div data-slot="pull-to-refresh" data-phase={pull.phase} role="status" style={{ height: pull.offset }}
          className="text-muted-foreground flex items-end justify-center gap-1.5 overflow-hidden pb-2 text-xs">
          {pull.phase === "refreshing" ? <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            : <ArrowDown className={`size-4 transition-transform ${pull.phase === "release" ? "rotate-180" : ""}`} aria-hidden="true" />}
          {pull.phase === "refreshing" ? "Refreshing…" : pull.phase === "release" ? "Release to refresh" : "Pull to refresh"}
        </div>
      )}
      <FilterRow scoped={scoped} quick={quick} setQuick={setQuick} clear={clear} visible={visible} total={all.length} q={q} setQ={setQ} sort={sort} setSort={setSort}
        showRepos={repo === "all"} loaded={loaded} />
      <div ref={listRef} data-slot="workstream-list" data-layout={stacked ? "stacked" : "grid"} role="table" aria-label="Workstreams"
        style={{ "--list-cols": layout.template } as CSSProperties} className="bg-card overflow-hidden rounded-lg border">
        {(!loaded || visible.length > 0) && !stacked && <ListHeader cols={cols} />}
        {!loaded ? (
          Array.from({ length: SKELETON_ROWS }, (_, i) => <AgentRowSkeleton key={i} cols={cols} stacked={stacked} />)
        ) : visible.length === 0 ? (
          <div className="text-muted-foreground flex flex-col items-center gap-3 px-4 py-14 text-sm">
            No agents match.
            <Button size="sm" variant="outline" onClick={clear}>Clear filters</Button>
          </div>
        ) : visible.map((r) => <AgentRowWithTasks key={r.repo + r.branch} row={r} fold={fold} stacked={stacked} tasks={byAgent.get(agentKey(r.repo, r.branch))} />)}
      </div>
    </section>
  );
}

const NO_WIDTHS: ListWidths = { status: 0, pr: 0, signals: 0, actions: 0 };
/** Each content-sized column's natural width: per grid row, the sum of its `data-col-part` pieces
 *  and their item gaps; the widest row wins. A folded column has no header label, so each label's
 *  width is kept in `labels` from when it was last drawn — else the column unfolds, sees its label
 *  and folds again. Null when no grid row is drawn. */
function measureColumns(list: HTMLElement, labels: ListWidths): ListWidths | null {
  const rows = list.querySelectorAll<HTMLElement>(":scope > [role=row]:not([data-layout=stacked])");
  if (!rows.length) return null;
  const out = { ...NO_WIDTHS };
  for (const p of list.querySelectorAll<HTMLElement>(":scope > [data-slot=workstream-list-header] [data-col-part]")) {
    labels[p.dataset.colPart as keyof ListWidths] = Math.ceil(p.getBoundingClientRect().width);
  }
  for (const row of rows) {
    const sum = { ...NO_WIDTHS }, n = { ...NO_WIDTHS };
    for (const p of row.querySelectorAll<HTMLElement>("[data-col-part]")) {
      const k = p.dataset.colPart as keyof ListWidths;
      const w = Math.ceil(p.getBoundingClientRect().width);
      if (!(k in sum) || w <= 0) continue;
      sum[k] += w + (n[k]++ ? LIST_ITEM_GAP_PX : 0);
    }
    for (const k of Object.keys(out) as (keyof ListWidths)[]) out[k] = Math.max(out[k], sum[k], labels[k]);
  }
  return out;
}
const sameLayout = (a: ReturnType<typeof listLayout>, b: ReturnType<typeof listLayout>) =>
  a.template === b.template && a.fold.status === b.fold.status && a.fold.signals === b.fold.signals && a.fold.pr === b.fold.pr && a.fold.stacked === b.fold.stacked;

/** The list's fold and grid template (workstream.listLayout) from its width and its columns' widths.
 *  Measured in a layout effect after every render, so the first paint already has the right layout;
 *  again when the list or a measured piece resizes (through afterDockMotion, so a sliding dock never
 *  sets state per frame). While rows are stacked, the last grid measure stands. */
function useListLayout(ref: RefObject<HTMLElement | null>): ReturnType<typeof listLayout> {
  const [layout, setLayout] = useState(() => listLayout(0, NO_WIDTHS));
  const widths = useRef<ListWidths>(NO_WIDTHS);
  const labels = useRef<ListWidths>({ ...NO_WIDTHS });
  const ro = useRef<ResizeObserver | null>(null);
  const measuredAt = useRef(0);
  const measure = useRef(() => {
    const el = ref.current;
    if (!el) return;
    const px = el.clientWidth;
    const now = measureColumns(el, labels.current);
    if (now) {
      // At one list width a column's width only GROWS: a folded piece measures narrower where it
      // lands (behind the subline's +N, in the PR cell), which would unfold the column, which folds
      // it again — with no fixed point, React gave up and the page went blank (a DevTools close
      // widened the page into that band). A fold only deepens as widths grow, so this converges; a
      // resize measures afresh.
      const keep = px === measuredAt.current ? widths.current : NO_WIDTHS;
      for (const k of Object.keys(now) as (keyof ListWidths)[]) now[k] = Math.max(now[k], keep[k]);
      widths.current = now;
    }
    measuredAt.current = px;
    const next = listLayout(px, widths.current);
    setLayout((prev) => (sameLayout(prev, next) ? prev : next));
  }).current;
  const settled = useRef(() => afterDockMotion(measure)).current;
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    ro.current = new ResizeObserver(settled);
    return () => { ro.current?.disconnect(); ro.current = null; };
  }, []);
  useLayoutEffect(() => {
    measure();
    const el = ref.current;
    if (!el || !ro.current) return;
    ro.current.observe(el);
    for (const p of el.querySelectorAll("[data-col-part]")) ro.current.observe(p); // a cell that grows (a review loads, a timer ticks)
  });
  return layout;
}

/** A row-shaped placeholder, matching `AgentRow`'s grid (desktop) or stacked (phone) layout, so the
 *  list doesn't reflow once the real rows land. Like a real row, it draws a piece for EVERY column:
 *  a folded column's piece goes under the title. Without it a folded column measured as its header
 *  label alone, unfolded, measured its piece and folded again — on every commit, until React gave up
 *  and the page went blank (a docked panel left the list in that width band while it loaded). */
function AgentRowSkeleton({ cols, stacked }: { cols: ListColumn[]; stacked: boolean }) {
  if (stacked) {
    return (
      <div data-slot="workstream-row-skeleton" className="flex items-start gap-1 border-b py-3 px-4 last:border-b-0">
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-16" />
          </div>
          <Skeleton className="h-3 w-56" />
          <Skeleton className="h-3 w-full max-w-xs" />
        </div>
      </div>
    );
  }
  const folded = listColumns(NO_FOLD).filter((c) => c.key !== "workstream" && !cols.some((o) => o.key === c.key));
  const piece = (key: ListColumn["key"], className = "") => (
    <div key={key} data-col-part={key} className={`w-max shrink-0 ${className}`}><Skeleton className={`h-3.5 ${key === "actions" ? "w-8" : "w-16"}`} /></div>
  );
  return (
    <div data-slot="workstream-row-skeleton" role="row" className={`${GRID} h-14 border-b last:border-b-0`}>
      {cols.map((c) => (
        <div key={c.key} role="cell" className="min-w-0">
          {c.key === "workstream" ? (
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-40" />
              {folded.length > 0 && <div data-slot="skeleton-subline" className="flex gap-1 overflow-hidden">{folded.map((f) => piece(f.key))}</div>}
            </div>
          ) : piece(c.key, c.key === "actions" ? "ml-auto" : "")}
        </div>
      ))}
    </div>
  );
}

// What the Agents list remembers per repo scope: the chips as their URL query, and the search text.
type SavedFilters = { query: string; q: string };
const NO_SAVED_FILTERS: SavedFilters = { query: "", q: "" };
const isSavedFilters = (v: unknown): v is SavedFilters =>
  typeof v === "object" && v !== null && typeof (v as SavedFilters).query === "string" && typeof (v as SavedFilters).q === "string";

type Chip = { group: QuickGroup; value: string; label: string; dot?: DotTone };
type FilterGroup = { group: QuickGroup; label: string; chips: Chip[] };

/** One choice in a filter dropdown (or the phone's Filters sheet): a checkbox, the dot, the label and
 *  the count it would show with the other groups' choices on. `data-chip` names it as the URL does. */
function FilterOption({ chip, on, count, onToggle }: { chip: { key: string; label: string; dot?: DotTone }; on: boolean; count: ReactNode; onToggle: () => void }) {
  const id = useId();
  return (
    <label htmlFor={id} data-slot="quick-filter" data-chip={chip.key} data-state={on ? "on" : "off"}
      className="hover:bg-accent flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] max-md:h-11">
      <Checkbox id={id} checked={on} onCheckedChange={onToggle} />
      {chip.dot && <StatusDot tone={chip.dot} className="size-2" />}
      <span className="min-w-0 flex-1 truncate">{chip.label}</span>
      <span data-slot="quick-count" className="text-muted-foreground tabular-nums">{count}</span>
    </label>
  );
}

/** A hidden or archived row's pill (the time left) and its Unhide / Unarchive. Nothing when shown. */
function HiddenBadge({ row }: { row: Row }) {
  const label = hiddenLabel(row.hiddenUntil);
  if (!label) return null;
  const archived = hiddenState(row.hiddenUntil) === "archived";
  return (
    <span data-slot="hidden-badge" className="inline-flex shrink-0 items-center gap-1">
      <Pill tone="purple" slot="hidden-pill">{label}</Pill>
      <Button size="xs" variant="ghost" data-slot="unhide" onClick={(e) => { e.stopPropagation(); setHidden(row, null).catch((err) => actionFailed({ action: archived ? "Unarchive" : "Unhide", title: row.title, repo: row.repo, branch: row.branch, prNumber: row.prNumber }, err)); }}>
        {archived ? "Unarchive" : "Unhide"}
      </Button>
    </span>
  );
}

/** A filter group's choices (AND across groups, OR within one). The State group also holds the
 *  default-on "Not merged" toggle, under a divider. */
function FilterOptions({ g, quick, setQuick, scoped, loaded }: { g: FilterGroup; quick: QuickFilter; setQuick: (f: QuickFilter) => void; scoped: Row[]; loaded: boolean }) {
  const here = thisInstance();
  const skeleton = <Skeleton className="h-3 w-3" />;
  return (
    <div role="group" aria-label={g.label} data-slot="quick-filter-group" data-group={g.label.toLowerCase()} className="flex flex-col">
      {g.chips.map((c) => (
        <FilterOption key={`${c.group}:${c.value}`} chip={{ key: `${c.group}:${c.value}`, label: c.label, dot: c.dot }}
          on={(quick[c.group] as string[]).includes(c.value)} onToggle={() => setQuick(toggleQuick(quick, c.group, c.value))}
          count={loaded ? quickCount(scoped, quick, c.group, c.value, here) : skeleton} />
      ))}
      {g.group === "pr" && (
        <>
          <div role="separator" className="bg-border -mx-1 my-1 h-px" />
          <FilterOption chip={{ key: "notMerged", label: "Not merged" }} on={quick.notMerged} onToggle={() => setQuick(toggleNotMerged(quick))}
            count={loaded ? notMergedCount(scoped, quick, here) : skeleton} />
          <FilterOption chip={{ key: "hidden", label: "Hidden / Archived" }} on={quick.hidden} onToggle={() => setQuick(toggleHidden(quick))}
            count={loaded ? hiddenCount(scoped, quick, here) : skeleton} />
        </>
      )}
    </div>
  );
}

/** A filter group as a dropdown: the trigger shows the group's name and how many choices are on;
 *  the popover lists the choices and a Clear for this group only. */
function FilterDropdown(props: { g: FilterGroup; quick: QuickFilter; setQuick: (f: QuickFilter) => void; scoped: Row[]; loaded: boolean }) {
  const { g, quick, setQuick } = props;
  const active = quickGroupActive(quick, g.group);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" data-slot="quick-filter-trigger" data-group={g.label.toLowerCase()} data-active={active}
          className={`h-8 gap-1.5 px-2.5 text-[13px] font-normal ${active ? "border-foreground/30" : "text-muted-foreground"}`}>
          {g.label}
          {active > 0 && <span data-slot="quick-filter-active" className="bg-foreground text-background rounded-full px-1.5 text-[11px] leading-4 tabular-nums">{active}</span>}
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-1" data-slot="quick-filter-menu" data-group={g.label.toLowerCase()}>
        <FilterOptions {...props} />
        <div role="separator" className="bg-border -mx-1 my-1 h-px" />
        <Button variant="ghost" size="sm" data-slot="quick-filter-clear" disabled={!active} onClick={() => setQuick(clearQuickGroup(quick, g.group))}
          className="h-8 w-full justify-start px-2 text-[13px] font-normal">
          <X className="size-3.5" /> Clear
        </Button>
      </PopoverContent>
    </Popover>
  );
}

// Vercel's filter row: one dropdown per group, each with its choices' counts, combinable (AND across
// groups, OR within one); the URL query holds them, so a filtered view is a link. Search and sort sit
// beside them.
function FilterRow({ scoped, quick, setQuick, clear, visible, total, q, setQ, sort, setSort, showRepos, loaded }: {
  scoped: Row[]; quick: QuickFilter; setQuick: (f: QuickFilter) => void; clear: () => void; visible: Row[]; total: number;
  q: string; setQ: (v: string) => void; sort: ListSort; setSort: (s: ListSort) => void;
  showRepos: boolean; loaded: boolean;
}) {
  const repos = useRepos();
  // State and instance/by are columns and badges already (instance column, the orchestrated bot
  // icon); only the lane-ish, activity and repo groups earn a dropdown here.
  const groups: FilterGroup[] = [
    { group: "pr", label: "State", chips: [
      { group: "pr", value: "open", label: "Open PRs" },
      { group: "pr", value: "verified", label: "Verified" },
      { group: "pr", value: "mergeable", label: "Mergeable", dot: "queued" },
      { group: "pr", value: "merged", label: "Merged today", dot: "ready" },
      { group: "pr", value: "week", label: "Merged this week", dot: "ready" },
    ] },
    { group: "status", label: "Activity", chips: [
      { group: "status", value: "running", label: "Running", dot: "building" },
      { group: "status", value: "attention", label: "Needs attention", dot: "warning" },
    ] },
  ];
  if (showRepos && repos.length > 1) groups.push({ group: "repo", label: "Repo", chips: repos.map((r): Chip => ({ group: "repo", value: r.name, label: r.name })) });
  const narrow = useNarrow();
  const [sheet, setSheet] = useState(false);
  const clearAll = (quickActive(quick) || q) && (
    <button type="button" data-slot="clear-filters" onClick={clear} className="text-muted-foreground hover:text-foreground inline-flex h-8 items-center gap-1 px-1.5 text-[13px] max-md:h-11">
      <X className="size-3.5" /> Clear
    </button>
  );
  const dropdowns = (
    <div role="group" aria-label="Quick filters" className="flex flex-wrap items-center gap-1.5">
      {groups.map((g) => <FilterDropdown key={g.group} g={g} quick={quick} setQuick={setQuick} scoped={scoped} loaded={loaded} />)}
      {clearAll}
    </div>
  );
  // The phone's Filters sheet is already a menu: each group's choices sit in it under a caption.
  const sheetGroups = (
    <div role="group" aria-label="Quick filters" className="space-y-3">
      {groups.map((g) => (
        <div key={g.group} className="space-y-1">
          <div className="text-muted-foreground px-2 text-xs font-medium">{g.label}</div>
          <FilterOptions g={g} quick={quick} setQuick={setQuick} scoped={scoped} loaded={loaded} />
        </div>
      ))}
      {clearAll}
    </div>
  );
  const sortSelect = (
          <Select value={sort} onValueChange={(v) => setSort(v as ListSort)}>
            <Tip label={`Sort: ${SORT_LABELS[sort]}`}>
              <SelectTrigger className="h-8 w-40" aria-label="Sort"><span className="text-muted-foreground text-xs">Sort</span><SelectValue /></SelectTrigger>
            </Tip>
            <SelectContent>{(Object.keys(SORT_LABELS) as ListSort[]).map((k) => <SelectItem key={k} value={k}>{SORT_LABELS[k]}</SelectItem>)}</SelectContent>
          </Select>
  );
  const searchBox = (
        <label className="bg-card focus-within:ring-ring/40 flex h-8 min-w-48 flex-1 items-center gap-2 rounded-md border px-2.5 focus-within:ring-2 sm:max-w-72 max-md:h-11 max-md:min-w-0">
          <Search className="text-muted-foreground size-4 shrink-0" strokeWidth={1.5} />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search agents…" aria-label="Search workstreams"
            className="h-auto rounded-none border-0 bg-transparent px-0 py-0 focus-visible:ring-0 flex-1 md:text-[13px]" />
          {q && <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="text-muted-foreground hover:text-foreground max-md:-mr-2 max-md:inline-flex max-md:size-11 max-md:items-center max-md:justify-center"><X className="size-3.5" /></button>}
        </label>
  );
  if (narrow) {
    // A phone: the search box and a Filters button (with how many chips are on) on one line; the
    // chips and the sort live in a bottom sheet. The count stays in view.
    const active = QUICK_GROUPS.reduce((n, g) => n + quick[g].length, 0) + (quick.notMerged ? 0 : 1);
    return (
      <div data-slot="filter-bar" className="space-y-2">
        <div className="flex items-center gap-2">
          {searchBox}
          <Button variant="outline" className="h-11 shrink-0" data-slot="filters-button" aria-haspopup="dialog" onClick={() => setSheet(true)}>
            <ListFilter className="size-4" />Filters{active > 0 && <span data-slot="filters-active" className="bg-foreground text-background rounded-full px-1.5 text-[11px] tabular-nums">{active}</span>}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-xs tabular-nums" data-slot="agents-count">{loaded ? `${visible.length} of ${total}` : <Skeleton className="h-3 w-16" />}</span>
        </div>
        <BottomSheet open={sheet} onClose={() => setSheet(false)} title="Filters" slot="filter-sheet">
          {sheetGroups}
          <div className="flex items-center justify-between gap-2">{sortSelect}<Button onClick={() => setSheet(false)}>Show {visible.length}</Button></div>
        </BottomSheet>
      </div>
    );
  }
  return (
    <div data-slot="filter-bar">
      <div className="flex flex-wrap items-center gap-2">
        {searchBox}
        {dropdowns}
        <div className="ml-auto flex items-center gap-2">
          <span className="text-muted-foreground text-xs tabular-nums" data-slot="agents-count">{loaded ? `${visible.length} of ${total}` : <Skeleton className="h-3 w-16" />}</span>
          {sortSelect}
        </div>
      </div>
    </div>
  );
}

// ---- the row ----

// One template for every row: the list's `--list-cols` (useListLayout). gap / padding:
// workstream.LIST_GAP_PX / LIST_PAD_PX.
const GRID = "grid items-center gap-x-3 px-4 grid-cols-[var(--list-cols)]";
/** The checks & review badges, compact: the Checks & review cell and its folded copies. */
const SIGNALS = "[&_[data-slot=badge]]:px-1.5 [&_[data-slot=badge]]:py-0 [&_[data-slot=badge]]:text-[10px] [&_[data-slot=badge]_svg]:size-2.5";

/** Lines added/removed, compact: green `+N`, red `-N` — a PR's own diffstat (gh, free) or, for a
 *  branch with no PR yet, the worktree's `git diff` against base (useSummary). */
function Diffstat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span data-slot="diffstat" className="shrink-0 tabular-nums">
      <span className="text-emerald-700 dark:text-emerald-400">+{additions}</span>{" "}
      <span className="text-destructive">−{deletions}</span>
    </span>
  );
}

function ListHeader({ cols }: { cols: ListColumn[] }) {
  return (
    <div role="row" data-slot="workstream-list-header" className={`${GRID} text-muted-foreground h-9 border-b text-xs`}>
      {cols.map((c) => (
        <div key={c.key} role="columnheader" data-col={c.key} className={`truncate ${c.key === "actions" ? "text-right" : ""}`}>
          {c.key === "workstream" ? c.label : <span data-col-part={c.key} className="inline-block w-max">{c.label}</span>}
        </div>
      ))}
    </div>
  );
}

/** The tone maps live with the shared agent parts (AgentParts.tsx); re-exported for old imports. */
export { TONE_DOT, TONE_LABEL } from "./AgentParts";

/** The agent page a row opens (pure, in workstream.ts; re-exported for the views that import it here). */
export { detailPath };

// A click on the row (not on one of its controls) opens the agent page. Menus portal out of the
// row's DOM but React still bubbles their clicks here — hence the contains().
const INTERACTIVE = "button, a, input, textarea, select, dialog, [role=menu], [role=menuitem], [role=dialog]";
function openOnRowClick(row: Row) {
  return (e: MouseEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (!e.currentTarget.contains(t) || t.closest(INTERACTIVE)) return;
    const to = detailPath(row);
    if (to) navigate(to);
  };
}

/** The newest thing asked of the agent — what Vercel's row shows as the commit message. */
export function latestInstruction(row: Row): string {
  const last = row.transcript?.[row.transcript.length - 1];
  const text = last ? (last.instruction ?? promptInstruction(last.prompt)) : row.prompt;
  return (text || "").replace(/\s+/g, " ").trim();
}

/** A row and, when opened, the tasks its agent works on (task_agent links), under it. Open is per
 *  row and per browser tab only: a list of tasks is a peek, not a view to keep. */
function AgentRowWithTasks({ row, fold, stacked, tasks = NO_TASKS }: { row: Row; fold: ListFold; stacked: boolean; tasks?: TaskView[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggle = <TasksToggle count={tasks.length} open={open} onToggle={() => setOpen((o) => !o)} controls={id} />;
  return (
    <>
      <AgentRow row={row} fold={fold} stacked={stacked} tasksToggle={toggle} />
      {open && tasks.length > 0 && (
        <div id={id} role="row" data-slot="row-tasks" data-branch={row.branch} className="bg-background/60 border-b px-4 py-2.5 pl-10 last:border-b-0">
          <div role="cell"><TaskLinks tasks={tasks} /></div>
        </div>
      )}
    </>
  );
}
const NO_TASKS: TaskView[] = [];

export function AgentRow({ row, fold = NO_FOLD, stacked = false, tasksToggle }: { row: Row; fold?: ListFold; stacked?: boolean; tasksToggle?: ReactNode }) {
  const isDone = row.lane === "DONE";
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [terminalOpen, setTerminalOpen] = useTerminalOpen(row); // "New chat" pops its conversation open on arrival
  const tone = rowTone(row);
  const reasons = attentionReasons(row);
  // Hoisted (not left to ThreadChips' own hook) so the subline knows, before it renders, whether
  // the chip will draw anything — an item that renders nothing must not be in the dot-joined list.
  const threadSources = useThreadSources(row.repo, row.branch);
  const multiInstance = instanceChoices().length > 1; // instance is a phone-only subline detail, not its own column
  const instance = rowInstance(row, thisInstance());
  const to = detailPath(row);
  const model = modelBadge(row.agentMeta?.model, row.worktreePath || row.prNumber ? modelFor(row) : undefined);
  const error = row.agentStatus === "error" ? row.agentError : undefined;
  const note = row.agentStatus === "running" ? row.agentNote : undefined; // a turn held for a usage limit
  const hasMenu = !isDone;
  // A PR's own diffstat (gh, free) when there is one; otherwise the worktree's `git diff` against
  // base (useSummary — shared with the card, cached/polled there already).
  const localSummary = useSummary(row.prNumber ? undefined : row);
  const diffAdditions = row.prNumber ? row.prAdditions : localSummary?.additions;
  const diffDeletions = row.prNumber ? row.prDeletions : localSummary?.deletions;
  const hasDiff = Boolean((diffAdditions ?? 0) > 0 || (diffDeletions ?? 0) > 0);
  const diffstat = hasDiff && <Diffstat additions={diffAdditions ?? 0} deletions={diffDeletions ?? 0} />;
  // Right-click (or the keyboard's menu key / Shift+F10 on a focused row) opens the ⋯ menu's items
  // where the pointer is; from the keyboard there is no pointer, so it opens at the row's left edge.
  // Never from a finger: a long-press fires contextmenu too, and popped the menu while you were only
  // scrolling or holding — on touch the menu opens from the ⋯ alone (see the stacked row below).
  const lastPointer = useRef("");
  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (!hasMenu || (e.target as HTMLElement).closest("a, input, textarea")) return; // links keep the browser's menu
    if (lastPointer.current === "touch") { e.preventDefault(); return; }
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    setMenuAt(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 16, y: r.bottom });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" && to) navigate(to);
  };
  const closeMenu = () => { setMenuAt(null); if (!document.activeElement || document.activeElement === document.body) ref.current?.focus({ preventScroll: true }); };
  // Create PR needs commits of its own — the same worktree summary the diffstat reads.
  const hasWork = row.prNumber ? true : (localSummary?.commits.length ?? 0) > 0;
  // The state-aware quick icons sit left of the preview cell; they only PEEK at the review cache.
  const quick = hasMenu && <QuickActionButtons row={row} hasWork={hasWork} peek />;
  const menu = hasMenu && <WorkstreamActions row={row} hasWork={hasWork} compact menuOnly contextAt={menuAt} onContextClose={closeMenu} />;
  // The checks & review chips, one overflow item each: a chip that does not fit goes into the +N card.
  const signals: SublineItem[] = [
    // No auto-merge badge here: the PR cell's state pill right beside this already reads "Auto-merge".
    row.prNumber && !isDone && { key: "checks", sep: "none", part: "signals", node: <ConditionBadges row={row} showAutoMerge={false} /> },
    row.prNumber && !isDone && { key: "review", sep: "none", part: "signals", node: <ReviewCluster row={row} /> },
    !row.prNumber && row.mergeClean === "conflict" && { key: "conflicts", sep: "none", part: "signals", node: <Pill tone="red">Conflicts</Pill> },
    browserKillLabel(row.browserKilled) && { key: "browser", sep: "none", part: "signals", node: <BrowserKillBadge record={row.browserKilled} /> },
  ].filter(Boolean) as SublineItem[];
  if (hiddenLabel(row.hiddenUntil)) signals.unshift({ key: "hidden", sep: "none", part: "signals", node: <HiddenBadge row={row} /> });
  // The PR cell's pill and number; the folded checks join them, or all of it joins the subline.
  const prItems: SublineItem[] = [];
  const prLink = row.prNumber && <PrNumberLink row={row} />;
  prItems.push({ key: "state", sep: "none", part: "pr", node: <StatePill row={row} /> });
  if (prLink) prItems.push({ key: "pr", sep: "none", part: "pr", node: prLink });
  if (fold.pr) prItems.push(...signals);
  // The stacked (phone) row's own meta line — branch/model/PR/preview/diffstat/instance — dot-joined
  // the same way the desktop Subline is: an item that would render nothing (an empty ThreadChips) is
  // left out of the array entirely, and sublineDots resolves the rest so the line never starts or
  // ends with "·" and never doubles one up (Finn, #397).
  const metaItems: (SublineSepItem & { key: string; node: ReactNode })[] = [
    threadSources.length > 0 && { key: "threads", sep: "none" as const, node: <ThreadChips repo={row.repo} branch={row.branch} /> },
    { key: "branch", node: <span className="min-w-0 font-mono break-all">{row.branch}</span> },
    model && { key: "model", node: <span data-slot="model-label">{model.label}</span> },
    prLink && { key: "pr", sep: "none" as const, node: prLink },
    !isDone && { key: "preview", sep: "none" as const, node: <PrPreviewInline row={row} /> },
    diffstat && { key: "diffstat", node: diffstat },
    instance && multiInstance && { key: "instance", node: <span data-slot="instance-chip">{instance}</span> },
  ].filter(Boolean) as (SublineSepItem & { key: string; node: ReactNode })[];
  const metaDots = sublineDots(metaItems);
  if (stacked) return (
    // A phone (or a narrow list): a taller, card-like row with no fixed-width columns — everything wraps instead of
    // scrolling sideways. Line 1 is title + status; line 2 is branch/model/PR/preview/diffstat. The
    // quick actions and ⋯ menu used to sit in their own trailing column — fixed-width touch targets
    // squeezing the title/branch text into a narrow strip that truncated badly. They now sit at the
    // end of the state/condition-badges line instead (icon-only, no forced touch-target size), so the
    // content column gets the row's full width. State/condition badges, reasons and a run error
    // follow as their own wrapping lines.
    <div
      ref={ref} role="row" tabIndex={0} data-slot="workstream-row" data-layout="stacked" data-branch={row.branch}
      aria-label={row.title}
      onClick={openOnRowClick(row)} onKeyDown={onKeyDown}
      // A phone: no menu from a long-press or contextmenu at all, only the browser's own on a link.
      // No selection or iOS callout either, which looked like a menu popping; links keep their callout.
      onContextMenu={(e) => { if (!(e.target as HTMLElement).closest("a, input, textarea")) e.preventDefault(); }}
      className={`active:bg-accent/40 flex items-start select-none [-webkit-touch-callout:none] [&_a]:[-webkit-touch-callout:default] gap-1 border-b py-3 px-4 text-sm outline-none last:border-b-0 ${to ? "cursor-pointer" : ""}`}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div role="cell" className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5"><RepoBadge repo={row.repo} /><span className="min-w-0 truncate font-medium">{row.title}</span><VerifiedBadge row={row} />{tasksToggle}</span>
          {/* No elapsed/duration here (StatusDuration): a stacked row is tight on width, and the
              dot + label alone already say what the status card explains in full on hover/tap. */}
          <StatusLabel row={row} tone={tone} />
        </div>
        <div role="cell" className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
          {metaItems.map((i, idx) => (
            <Fragment key={i.key}>
              {metaDots[idx]!.before && <span aria-hidden="true">·</span>}
              {i.node}
              {metaDots[idx]!.after && <span aria-hidden="true">·</span>}
            </Fragment>
          ))}
        </div>
        {/* No description lines here (the orchestrator's plan, a grant): a stacked row keeps its chips only. */}
        {!isDone && <UpkeepNote upkeep={row.upkeep} running={row.agentStatus === "running"} />}
        <div role="cell" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          <StatePill row={row} />
          {/* No auto-merge badge here either: the state pill just above already reads "Auto-merge". */}
          {row.prNumber && !isDone && <ConditionBadges row={row} showAutoMerge={false} />}
          {row.prNumber && !isDone && <ReviewCluster row={row} />}
          {!row.prNumber && row.mergeClean === "conflict" && <Pill tone="red">Conflicts</Pill>}
          <BrowserKillBadge record={row.browserKilled} />
          <HiddenBadge row={row} />
          {(quick || menu) && <div data-slot="row-actions" className="ml-auto flex shrink-0 items-center gap-1">{quick}{menu}</div>}
        </div>
        {reasons.length > 0 && <div role="cell" data-slot="row-reasons" className="text-geist-warning-fg text-xs">{reasons.join(" · ")}</div>}
        {error && <div role="cell" data-slot="row-error" className="text-geist-red line-clamp-3 text-xs break-words">{error}</div>}
        {note && <div role="cell" data-slot="row-note" className="text-geist-warning-fg text-xs">{note}</div>}
      </div>
      {!isDone && <TerminalDialog row={row} open={terminalOpen} onClose={() => setTerminalOpen(false)} />}
    </div>
  );
  return (
    <div
      ref={ref} role="row" tabIndex={0} data-slot="workstream-row" data-branch={row.branch}
      aria-label={row.title} aria-haspopup={hasMenu ? "menu" : undefined}
      onClick={openOnRowClick(row)} onContextMenu={onContextMenu} onKeyDown={onKeyDown}
      onPointerDown={(e) => { lastPointer.current = e.pointerType; }}
      // `content-visibility: auto`: a row off screen skips its layout and paint, so a dock slide (the
      // page frame changes width every frame) lays out only the rows you see. 56px is its fixed height.
      className={`${GRID} hover:bg-accent/40 focus-visible:bg-accent/40 h-14 border-b md:[content-visibility:auto] md:[contain-intrinsic-size:auto_56px] text-sm outline-none last:border-b-0 ${to ? "cursor-pointer" : ""}`}
    >
      <div role="cell" className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5"><RepoBadge repo={row.repo} /><span className="min-w-0 truncate font-medium">{row.title}</span><VerifiedBadge row={row} />{tasksToggle}</div>
        <Subline className={`mt-1 ${SIGNALS}`} items={[
          // A folded column leads the subline: the status label, then the PR with its checks. The
          // elapsed time/duration does NOT fold with it: the status hover card shows it beside its header.
          fold.status && { key: "status", sep: "after", node: <StatusLabel row={row} tone={tone} /> },
          ...(fold.pr ? prItems.map((i, k) => (k === prItems.length - 1 ? { ...i, sep: "after" as const } : i)) : []),
          // Gated on there being a thread to show: an empty ThreadChips must not occupy a slot, or
          // the dot meant for the item after it would land with nothing before it (Finn, #397).
          threadSources.length > 0 && { key: "threads", sep: "none", node: <ThreadChips repo={row.repo} branch={row.branch} iconOnly /> },
          model && { key: "model", node: <Tip label={model.title}><span data-slot="model-label">{model.label}</span></Tip> },
          !isDone && { key: "preview", sep: "none", node: <PrPreviewInline row={row} /> },
          diffstat && { key: "diffstat", node: diffstat },
          error && { key: "error", node: <span data-slot="row-error" className="text-geist-red">{error}</span> },
          note && { key: "note", node: <span data-slot="row-note" className="text-geist-warning-fg">{note}</span> },
        ]} />
      </div>
      {!fold.status && <div role="cell" className="min-w-0"><RunStatus row={row} tone={tone} reasons={reasons} /></div>}
      {!fold.pr && (
        <div role="cell" className="min-w-0">
          {/* Folded, the checks & review follow the PR number. */}
          <Subline slot="row-pr-line" className={SIGNALS} items={fold.signals ? [...prItems, ...signals] : prItems} />
        </div>
      )}
      {!fold.signals && (
        <div role="cell" data-slot="row-signals" className="min-w-0">
          <Subline slot="row-signals-line" className={SIGNALS} items={signals} />
        </div>
      )}
      <div role="cell" className="flex justify-end">
        <div data-col-part="actions" className="flex w-max items-center gap-1">
          {quick}
          {!isDone && <PreviewCell row={row} />}
          {menu}
          {!isDone && <TerminalDialog row={row} open={terminalOpen} onClose={() => setTerminalOpen(false)} />}
        </div>
      </div>
    </div>
  );
}

/** One item of the grid row's subline. `sep` places its "·" (before it by default); `part` names
 *  the column whose width it counts toward (useListLayout measures it wherever it sits). */
type SublineItem = { key: string; node: ReactNode; sep?: "before" | "after" | "none"; part?: keyof ListWidths };
const SUBLINE_GAP_PX = 4; // gap-1
const CHIP_FALLBACK_PX = 28; // the +N chip's width before it is first drawn

/** The subline: one line, never clipped mid-item. Items that do not fit leave the flow (still drawn
 *  invisibly, so they stay measurable) and a trailing `+N` chip lists them in full
 *  (workstream.sublineOverflow decides which). Widths are read when they settle (afterDockMotion). */
function Subline({ items, slot = "row-subline", className = "" }: { items: (SublineItem | false | null | undefined | "" | 0)[]; slot?: string; className?: string }) {
  const list = items.filter(Boolean) as SublineItem[];
  const ref = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const keys = list.map((i) => i.key).join(",");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const parts = [...el.querySelectorAll<HTMLElement>(":scope > [data-subline-item]")];
      const chip = el.querySelector<HTMLElement>(":scope > [data-slot=subline-more]");
      const gap = parseFloat(getComputedStyle(el).columnGap);
      const out = sublineOverflow(parts.map((p) => p.offsetWidth), el.clientWidth, Number.isFinite(gap) ? gap : SUBLINE_GAP_PX, chip?.offsetWidth || CHIP_FALLBACK_PX);
      const next = out.map((i) => parts[i]!.dataset.sublineItem!);
      setHidden((prev) => (prev.join(",") === next.join(",") ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => afterDockMotion(measure));
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  }, [keys]);
  const dot = <span aria-hidden="true">·</span>;
  const over = list.filter((i) => hidden.includes(i.key));
  const dots = sublineDots(list);
  return (
    // relative + overflow-hidden: a hidden item is drawn out of the flow and never over the next cell.
    <div ref={ref} data-slot={slot} data-overflow-line="" className={`text-muted-foreground relative flex min-w-0 items-center gap-1 overflow-hidden text-xs whitespace-nowrap ${className}`}>
      {list.map((i, idx) => (
        <span key={i.key} data-subline-item={i.key} data-slot={i.key === "status" ? "folded-status" : undefined}
          aria-hidden={hidden.includes(i.key) || undefined} data-col-part={i.part}
          className={`flex shrink-0 items-center gap-1 ${hidden.includes(i.key) ? "invisible absolute top-0 left-0" : ""}`}>
          {dots[idx]!.before && dot}{i.node}{dots[idx]!.after && dot}
        </span>
      ))}
      {over.length > 0 && <SublineMore items={over} />}
    </div>
  );
}

/** The `+N` chip: hover opens its card on a mouse, a click or tap pins it open until a second one
 *  (or Esc, or a click outside) closes it — a hover card ignores touch, so this is a popover. Neither
 *  the tap nor a click in the card opens the row. */
function SublineMore({ items }: { items: SublineItem[] }) {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false); // opened by a click or tap: leaving with the pointer keeps it open
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hover = (on: boolean) => (e: { pointerType: string }) => {
    if (e.pointerType !== "mouse" || pinned.current) return;
    clearTimeout(closing.current);
    if (on) setOpen(true);
    else closing.current = setTimeout(() => setOpen(false), 150);
  };
  useEffect(() => () => clearTimeout(closing.current), []);
  // preventDefault skips Radix's own toggle: the hover may already have opened the card, so a click
  // pins it rather than toggling it shut.
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();
    clearTimeout(closing.current);
    pinned.current = !pinned.current;
    setOpen(pinned.current);
  };
  const onOpenChange = (o: boolean) => { if (!o) pinned.current = false; setOpen(o); };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" data-slot="subline-more" aria-label={`${items.length} more: ${items.map((i) => i.key).join(", ")}`}
          onClick={onClick} onPointerEnter={hover(true)} onPointerLeave={hover(false)}
          className="bg-muted text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex h-4 shrink-0 items-center rounded-sm px-1.5 text-[11px] font-medium tabular-nums outline-none focus-visible:ring-2">
          +{items.length}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="bottom" data-slot="subline-more-card" className="w-auto max-w-80 p-0 text-xs"
        onOpenAutoFocus={(e) => e.preventDefault()} onClick={(e) => e.stopPropagation()}
        onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
        {/* One item a line; an item's own leading "·" (the PR preview link draws one) is hidden here. */}
        <ul className="divide-y">
          {items.map((i) => <li key={i.key} data-subline-hidden={i.key} className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 px-3 py-2 break-words [&>[aria-hidden=true]:first-child]:hidden">{i.node}</li>)}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** The status cell: dot + label, and the duration, side by side — the dedicated Status column and
 *  the stacked (phone) row, neither of which folds piece by piece. */
export function RunStatus({ row, tone, reasons }: { row: Row; tone: RowTone; reasons: string[] }) {
  return (
    <div data-slot="run-status" data-col-part="status" className="flex w-max items-center gap-2 whitespace-nowrap">
      <StatusLabel row={row} tone={tone} />
      <StatusDuration row={row} />
    </div>
  );
}
