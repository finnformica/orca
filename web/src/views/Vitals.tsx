// The two vitals cards, Vercel-style. Usage: Claude (per hydra login, plus the fleet) and Codex as
// rows of ring + label + value / limit. Instance: one card per machine, its current vitals as a
// details grid and CPU % / memory GB as line graphs over a chosen range from /api/health/history.
// Both read the shared polls in lib/vitals, so the Overview and the Usage page never poll twice.
// The header's meter (HeaderUsageMeter, below: one chip per hydra login; the phone's aggregate chip)
// reads the SAME poll; the aggregate chip opens a HoverCard around this exact UsageCard.
import { useLayoutEffect, useRef, useState } from "react";
import { useAtom } from "jotai";
import { AlertTriangle, Check, ChevronDown, ChevronUp, Loader2, RefreshCw, Server, X } from "lucide-react";
import { api } from "@/api";
import { instanceRangeAtom, usageExpandedAtom } from "@/lib/atoms";
import { notifyLocal } from "@/lib/notificationStore";
import { useCoarse, useNarrow } from "@/lib/viewport";
import { applyProfileToggle, optimisticProfileToggle, refreshUsageNow, refreshVitals, revertProfileToggle, useHealth, useHealthHistory, useHealthLive, useUsage, useUsageLoaded } from "@/lib/vitals";
import { Button } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Tip } from "@/components/ui/tip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { afterDockMotion } from "@/lib/dock";
import { thisInstance } from "../store";
import { HISTORY_RANGES, ago, countMax, liveCharts, nearestAt, usesLiveSource, headerAccounts, headerUsage, usageChipsFit, type HeaderAccount, heavyHeader, instanceStatus, heavyQueueRows, hostHints, unqueuedHeavyText, instanceSeries, loginStatus, monthCostLabel, niceMax, protectionsWarning, routingBroken, usageGroups, type UsageGroup } from "../workstream";
import { ChartSkeleton, Detail, Empty, LineChart, Pill, Ring, Segmented, StackedChart, StatusDot, UsageSkeleton, VCard, type StackBand } from "@/components/console";

/** The Overview's and the Usage page's card — one component, one behaviour: the high-level rows (the
 *  fleet + Codex) always show, and Vercel's chevron (or the header row) expands the per-login breakdown.
 *  The choice is one remembered toggle (`orca.ui.v1.usageExpanded`), shared by both pages. */
export function UsageCard({ className, bodyClass }: { className?: string; bodyClass?: string } = {}) {
  const usage = useUsage();
  const loaded = useUsageLoaded();
  const groups = usageGroups(usage);
  const [expanded, setExpanded] = useAtom(usageExpandedAtom);
  const logins = groups.filter((g) => g.key.startsWith("login:")).length;
  const canToggle = logins > 0;
  const toggle = () => setExpanded(!expanded);
  const shown = expanded ? groups : groups.filter((g) => !g.key.startsWith("login:"));
  return (
    <VCard slot="usage-card" title="Current windows" aside={<span className="text-muted-foreground text-xs">Claude &amp; Codex limits</span>}
      onHeaderClick={canToggle ? toggle : undefined} expanded={canToggle ? expanded : undefined} className={className} bodyClass={bodyClass}>
      {routingBroken(usage) && (
        <div data-slot="routing-warning"
          className="bg-geist-warning-bg text-geist-warning-fg flex items-start gap-2 border-b px-4 py-2 text-xs">
          <Tip label="Claude Code's updater rewrote ~/.local/bin/claude. Re-run hydra's install.sh --shim on the bridge's machine." side="bottom">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          </Tip>
          <span>Claude routing off: hydra is installed but the bridge's <code>claude</code> isn't its shim, so every run lands on the default login.</span>
        </div>
      )}
      {!loaded ? (
        <UsageSkeleton />
      ) : !groups.length ? <Empty>No provider is signed in on this machine.</Empty> : (
        <div className="p-2">
          {shown.map((g) => <UsageGroupRows key={g.key} group={g} />)}
          {canToggle && (
            <button type="button" data-slot="usage-toggle" aria-expanded={expanded} onClick={toggle}
              className="text-muted-foreground hover:text-foreground flex w-full items-center justify-center gap-1 py-1.5 text-xs">
              {expanded ? <>Show less <ChevronUp className="size-3.5" /></> : <>Show {logins} login{logins === 1 ? "" : "s"} <ChevronDown className="size-3.5" /></>}
            </button>
          )}
        </div>
      )}
    </VCard>
  );
}

/** The top bar's Claude usage, immediately left of "Ask the orchestrator" (desktop). With hydra it is
 *  ONE row of per-account chips, as chorca shows them (`headerAccounts`): ring, short login name and
 *  the current window's percent; a delayed Tip gives the window, its reset and hydra's state (no
 *  native title). A disabled, signed-out or stale login is muted. A click on any chip opens the same
 *  usage card popover, anchored to the row — never a navigation. When the header has no room for the
 *  row, it is the aggregate chip instead (`HeaderUsageFit`). With no hydra it is the aggregate chip (`AggregateUsageChip`):
 *  EXACTLY the number UsageCard's headline row shows, and a hover opens that same UsageCard.
 *  Renders nothing until the first poll answers, or with no Claude login signed in. */
export function HeaderUsageMeter() {
  const usage = useUsage();
  const loaded = useUsageLoaded();
  if (!loaded) return null;
  const accounts = headerAccounts(usage);
  if (!accounts.length) return <AggregateUsageChip slot="header-usage" className="max-md:hidden" />;
  return <HeaderUsageFit accounts={accounts} />;
}

/** The per-account row while the header has room for it, else the aggregate chip (Finn: collapse
 *  where the header's space shrinks, not only on a phone). The decision is `usageChipsFit` over the
 *  header's real widths: a docked panel, the nav or a long breadcrumb all count. It measures after a
 *  dock or nav slide ends (`afterDockMotion`), never once a frame. A click on any account chip opens
 *  the same usage card popover the aggregate chip opens, anchored to the row — never a navigation
 *  (Finn 2026-12-15: PR 555 fixed only the collapsed aggregate chip; this row still went to the
 *  Overview). The per-chip Tip hover is unchanged. */
function HeaderUsageFit({ accounts }: { accounts: HeaderAccount[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(true);
  const fitNow = useRef(true);
  const widths = useRef({ full: 0, agg: 0 });
  const measure = useRef(() => {});
  const [open, setOpen] = useState(false);
  const byClick = useRef(false);
  const key = accounts.map((a) => a.name).join("\n");
  useLayoutEffect(() => {
    const el = box.current;
    const header = el?.closest<HTMLElement>('[data-slot="topbar"]');
    const group = el?.parentElement;
    if (!el || !header || !group) return;
    const run = () => {
      if (!el.isConnected || !el.offsetParent) return; // the phone hides it
      if (fitNow.current) widths.current.full = el.offsetWidth; else widths.current.agg = el.offsetWidth;
      const crowded = header.scrollWidth > header.clientWidth + 1
        || Array.from(header.querySelectorAll<HTMLElement>(".truncate")).some((t) => !el.contains(t) && t.scrollWidth > t.clientWidth + 1);
      const slack = parseFloat(getComputedStyle(group).marginLeft) || 0;
      const next = usageChipsFit({ expanded: fitNow.current, crowded, slack, fullW: widths.current.full, aggW: widths.current.agg });
      if (next !== fitNow.current) { fitNow.current = next; setFit(next); }
    };
    measure.current = run;
    if (typeof ResizeObserver === "undefined") return;
    const later = () => afterDockMotion(run);
    const nav = header.querySelector("nav");
    const ro = new ResizeObserver(later);
    ro.observe(header);
    ro.observe(el);
    if (nav) ro.observe(nav);
    // A new crumb text can truncate with no change of size.
    const mo = new MutationObserver(later);
    if (nav) mo.observe(nav, { childList: true, subtree: true, characterData: true });
    return () => { ro.disconnect(); mo.disconnect(); measure.current = () => {}; };
  }, []);
  // Other accounts make another row width: show the row and measure again.
  useLayoutEffect(() => { fitNow.current = true; setFit(true); }, [key]);
  useLayoutEffect(() => { measure.current(); }, [fit, key]);
  const change = (next: boolean) => { if (!next) byClick.current = false; setOpen(next); };
  const click = () => {
    if (open && byClick.current) return change(false);
    byClick.current = true;
    setOpen(true);
  };
  return (
    <div ref={box} data-slot="header-usage-fit" data-fit={fit ? "accounts" : "aggregate"} className="flex shrink-0 max-md:hidden">
      {fit ? (
        <HoverCard open={open} onOpenChange={change}>
          <HoverCardTrigger asChild>
            <div data-slot="header-usage" role="group" aria-label="Claude usage per account"
              aria-haspopup="dialog" aria-expanded={open} onClick={click}
              className="bg-card flex h-8 shrink-0 items-center gap-0.5 rounded-md border px-0.5 text-xs">
              {accounts.map((a) => (
                <Tip key={a.name} label={a.tip} side="bottom" wrap>
                  <button type="button" data-slot="header-usage-account" data-account={a.name} data-muted={a.muted || undefined}
                    aria-label={`Claude usage — ${a.tip}`}
                    className={cn("text-muted-foreground hover:text-foreground hover:bg-accent flex h-7 items-center gap-1.5 rounded-[5px] px-1.5", a.muted && "opacity-50")}>
                    <Ring pct={a.pct ?? 0} size={14} />
                    <span className="max-w-24 truncate">{a.name}</span>
                    <span className="tabular-nums">{a.pct === null ? "—" : `${a.pct}%`}</span>
                  </button>
                </Tip>
              ))}
            </div>
          </HoverCardTrigger>
          <HoverCardContent data-slot="header-usage-card" align="end" className="w-80 max-w-[calc(100vw-2rem)] p-0">
            <UsageCard className="border-none shadow-none" />
          </HoverCardContent>
        </HoverCard>
      ) : <AggregateUsageChip slot="header-usage" />}
    </div>
  );
}

/** The phone's top bar keeps only the aggregate chip: the per-account row does not fit at 390px.
 *  A tap opens the same usage card (a touch screen has no hover). */
export function HeaderUsagePhone() {
  const loaded = useUsageLoaded();
  if (!loaded) return null;
  return <AggregateUsageChip slot="header-usage-phone" className="md:hidden" />;
}

/** The aggregate chip: a ring + percent for EXACTLY the number UsageCard's own headline row shows
 *  (`headerUsage` reuses `usageGroups`) — never a separately computed figure that could read
 *  differently beside the card. Hover, focus or a click opens a HoverCard around the SAME `UsageCard`
 *  the Overview page shows, borderless so it isn't double-framed inside the popover (Finn: a click
 *  opens the card, it does not go to the Overview). A click on a card that a click opened closes it;
 *  a click on a card that a hover opened keeps it open. Null with no Claude login signed in / none
 *  in rotation. */
function AggregateUsageChip({ slot, className }: { slot: string; className?: string }) {
  const usage = useUsage();
  const [open, setOpen] = useState(false);
  const byClick = useRef(false);
  const reading = headerUsage(usage);
  if (!reading) return null;
  const pct = Math.round(reading.pct);
  const change = (next: boolean) => { if (!next) byClick.current = false; setOpen(next); };
  const click = () => {
    if (open && byClick.current) return change(false);
    byClick.current = true;
    setOpen(true);
  };
  return (
    <HoverCard open={open} onOpenChange={change}>
      <HoverCardTrigger asChild>
        <button type="button" data-slot={slot} tabIndex={0} aria-label={`Claude usage — ${reading.tooltip}`}
          aria-haspopup="dialog" aria-expanded={open} onClick={click}
          className={cn("bg-card text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs", className)}>
          <Ring pct={pct} size={14} />
          <span className="tabular-nums">{pct}%</span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent data-slot="header-usage-card" align="end" className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <UsageCard className="border-none shadow-none" />
      </HoverCardContent>
    </HoverCard>
  );
}

function UsageGroupRows({ group: g }: { group: UsageGroup }) {
  const [hover, setHover] = useState(false);
  const coarse = useCoarse();
  const narrow = useNarrow();
  const status = g.state ? loginStatus(g.state) : null;
  const hints = hostHints(g);
  return (
    <div data-slot="usage-group" data-group={g.key} className={`mb-1 last:mb-0 ${g.dim ? "opacity-50" : ""}`}>
      {/* One line however long the name or the reason: the status is one word right after the name
          (its reason in the tooltip), the name truncates rather than pushing the row out, and the
          email gives way first. Usage is per ACCOUNT (merged across instances), so the pill is
          whichever host's reading was picked — a host-specific problem elsewhere shows as a small
          secondary hint instead ("Stale on local"), each with its own Refresh targeting that host. */}
      <div data-slot="usage-group-header" className="flex max-w-full min-w-0 items-center justify-between gap-2 px-2 pt-1.5 pb-1" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
        <span className="flex min-w-0 items-center gap-1.5">
          <span data-slot="usage-group-title" className="min-w-0 truncate text-xs font-medium">{g.title}</span>
          {status && <Tip label={status.detail}><Pill tone={status.tone} slot="usage-state">{status.label}</Pill></Tip>}
          {g.name && status?.label === "Stale" && <RefreshProfileButton name={g.name} instance={g.instance} />}
          {g.name && (hover || coarse) && <LoginToggle name={g.name} enabled={g.state !== "disabled"} />}
          {g.name && hints.map((h) => {
            const hStatus = loginStatus(h.state);
            return (
              <Tip key={h.instance} label={hStatus.detail}>
                <span data-slot="usage-host-hint"
                  className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
                  {hStatus.label} on {h.instance}
                  {hStatus.label === "Stale" && <RefreshProfileButton name={g.name!} instance={h.instance} />}
                </span>
              </Tip>
            );
          })}
        </span>
        {g.subtitle && <span className="text-muted-foreground min-w-0 shrink-[2] truncate text-xs">{g.subtitle}</span>}
      </div>
      {g.rows.map((r) => (
        <div key={r.key} data-slot="usage-row"
          className="hover:bg-accent flex h-9 items-center gap-2.5 rounded-md px-2 text-sm">
          <Ring pct={r.pct} />
          <span className="min-w-0 flex-1 truncate">{r.label}</span>
          {(r.resetsIn || r.resetNote) && (
            // Narrow screens get the bare countdown ("4h 32m"), no "resets " prefix — keeps the row
            // on one line without wrapping instead of hiding the reset entirely.
            <span data-slot="usage-reset" className="text-muted-foreground shrink-0 truncate text-xs">
              {narrow ? (r.resetsIn ?? r.resetNote) : r.resetsIn ? `resets ${r.resetsIn}` : r.resetNote}
            </span>
          )}
          <span className="text-muted-foreground shrink-0 tabular-nums"><span className="text-foreground">{r.value}</span> / {r.limit}</span>
        </div>
      ))}
    </div>
  );
}

type SwitchState = "idle" | "loading" | "done" | "error";

/** A hydra login's rotation switch, next to its name — the caller mounts it only on hover (or
 *  always, on a touch screen), so it reserves no space on a row that isn't. OPTIMISTIC: a click
 *  flips the switch, the row's dim styling and the fleet mean in the shared usage mirror at once
 *  (`optimisticProfileToggle`) — no spinner, nothing disabled, so a rapid second click lands and
 *  wins (`applyProfileToggle` / `revertProfileToggle` are no-ops once a later click's token has
 *  superseded this one). `POST /api/usage/profile` runs in the background: its refreshed profile
 *  list is applied when it lands, and a failure rolls the switch back to its pre-click value and
 *  raises the existing failed-action notification. Hydra's rotation is per host, but the switch is
 *  one decision for the ACCOUNT: no `instance` is sent, and the bridge applies it on every host that
 *  has the login — so the row never reads "Disabled on local" beside an enabled cloud. */
function LoginToggle({ name, enabled }: { name: string; enabled: boolean }) {
  const [error, setError] = useState(false);
  const toggle = () => {
    const next = !enabled;
    const { token, prev } = optimisticProfileToggle(name, next);
    setError(false);
    api.setProfileEnabled(name, next).then(
      ({ profiles }) => applyProfileToggle(name, token, profiles),
      (e) => {
        revertProfileToggle(name, token, prev);
        const verb = next ? "Enable" : "Disable", error = e instanceof Error ? e.message : String(e);
        notifyLocal({
          kind: "action_failed", repo: "", title: `Login ${name}`, label: `${verb} failed`, body: error,
          copy: `Action: ${verb} hydra login ${name}\nError:\n${error}`,
          ask: `${verb} hydra login ${name} failed: ${error}. Please investigate and fix.`,
        });
        setError(true);
        setTimeout(() => setError(false), 2000);
      },
    );
  };
  return (
    <Tip label={enabled ? `Take ${name} out of hydra's rotation` : `Put ${name} back`}>
      <Switch size="sm" checked={enabled} data-slot="login-toggle"
        onClick={(e) => e.stopPropagation()} onCheckedChange={toggle}
        className={cn(
          "data-[state=checked]:bg-geist-blue [&>[data-slot=switch-thumb]]:bg-white",
          error && "data-[state=checked]:bg-destructive data-[state=unchecked]:bg-destructive",
        )}>
        {error && <X className="size-2.5" />}
      </Switch>
    </Tip>
  );
}

/** A stale login's fix, right on the row. Calls `POST /api/usage/refresh` against the HOST whose
 *  login is stale (`instance` — the merged row's own host, else this browser's), which re-reads
 *  usage and, when the access token has lapsed, renews it with one minimal Claude launch under that
 *  login (hydra itself never renews a token). The server answers an error when the endpoint
 *  rate-limits (429) or the login is still stale after renewing (its refresh token is gone — `hydra
 *  login`, which needs a browser); a re-read that is still stale is treated as that failure too.
 *  Then re-polls the merged fleet view so the row reflects the fix at once. */
function RefreshProfileButton({ name, instance }: { name: string; instance?: string }) {
  const [state, setState] = useState<SwitchState>("idle");
  const target = instance ?? thisInstance();
  const fail = (error: string) => {
    notifyLocal({
      kind: "action_failed", repo: "", title: `Login ${name}`, label: "Refresh failed", body: error,
      copy: `Action: Refresh hydra login ${name}\nError:\n${error}`,
      ask: `Refresh hydra login ${name} failed: ${error}. Please investigate and fix.`,
    });
    setState("error");
  };
  const refresh = async () => {
    if (state === "loading") return;
    setState("loading");
    try {
      const { profiles } = await api.refreshProfile(name, target);
      const stillStale = profiles?.find((p) => p.name === name)?.state?.startsWith("token stale");
      await refreshUsageNow();
      if (stillStale) {
        fail(`Still stale after renewing — the refresh token itself has expired. Run "hydra login ${name}"${target ? ` on ${target}` : ""}.`);
      } else {
        setState("done");
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
    setTimeout(() => setState("idle"), 2000);
  };
  return (
    <Tip label={`Renew ${name}'s expired token on ${target ?? "this host"}`}>
      <button type="button" data-slot="login-refresh" disabled={state === "loading"}
        aria-label={`Renew ${name}'s token`}
        onClick={(e) => { e.stopPropagation(); void refresh(); }}
        className="text-muted-foreground hover:text-foreground flex size-4 shrink-0 items-center justify-center">
        {state === "loading" ? <Loader2 className="size-3 animate-spin" />
          : state === "done" ? <Check className="size-3" />
          : state === "error" ? <X className="size-3" />
          : <RefreshCw className="size-3" />}
      </button>
    </Tip>
  );
}

const fmtUptime = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);

/** The Instances heading's refresh: every machine card's health and history, fetched now rather than
 *  on its next tick — a spinner until they have all answered. */
export function RefreshVitals() {
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    try { await refreshVitals(); } finally { setBusy(false); }
  };
  return (
    <Tip label="Refresh" side="bottom">
      <Button type="button" variant="soft" size="icon" data-slot="instances-refresh" aria-label="Refresh" aria-busy={busy} disabled={busy}
        onClick={() => void refresh()} className="size-7">
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
      </Button>
    </Tip>
  );
}

const pct = (v: number) => `${Math.round(v)}%`;
const count = (v: number) => String(Math.round(v));
const gb = (v: number) => `${v.toFixed(1)} GB`;

// The live charts' bands, bottom first. iowait is grey and hatched: time the CPU waited on the disk,
// not work, so it must not read as a third kind of work.
const CPU_BANDS: StackBand[] = [{ label: "Work", color: "var(--geist-blue)" }, { label: "iowait", color: "var(--geist-gray)", hatch: true }];
// Swap, not disk IO (Finn: the MB/s said nothing he could act on; the swap did — 2026-10-22's gaps in
// these charts were the box paging a preview's 3 GB out to disk). The axis is the swap file's size.
const SWAP_BANDS: StackBand[] = [{ label: "Swap", color: "var(--geist-red)" }];
const MEM_BANDS: StackBand[] = [{ label: "Used", color: "var(--geist-green)" }, { label: "Cache", color: "var(--geist-gray)" }];

/** One machine. `here`: the instance answering this page (its health needs no `?instance=`). */
export function InstanceCard({ instance, here }: { instance: string; here: boolean }) {
  // The range is ONE choice shared by every instance card (`orca.ui.v1.instanceRange`): picking
  // 6h here moves every other mounted card too, and the choice persists across reloads.
  const [hours, setHours] = useAtom(instanceRangeAtom);
  const reading = useHealth(here ? undefined : instance);
  const history = useHealthHistory(instance, hours);
  // Up to 6 hours: the bridge's own 15 s ring for CPU, memory and disk IO (false: an older bridge).
  const liveAnswer = useHealthLive(usesLiveSource(hours) ? (here ? undefined : instance) : null, hours);
  const h = reading?.health;
  const down = Boolean(reading?.down);
  const to = Date.now(), from = to - hours * 3_600_000;
  // The machine's rate and this month's cost, from its own /api/health (kept from the last answer
  // while it is down).
  const cost = monthCostLabel(h?.month, h?.rate);
  // One series for every chart AND the header stats: the newest sample (the live reading when it is
  // newer than the last recorded one) is both what the grid shows and where every line ends.
  const s = instanceSeries(history ?? [], h && { ...h, diskUsedGb: h.disk?.usedGb }, from, to, 300);
  const now = s.latest;
  const ooms = s.ooms.reduce((n, o) => n + o.n, 0);
  const memTotal = h?.memTotalGb ?? Math.max(1, ...(history ?? []).map((p) => p.memTotalGb));
  const status = instanceStatus({
    down, health: Boolean(h), now: to,
    newestSampleAt: Math.max(liveAnswer ? (liveAnswer.samples.at(-1)?.at ?? 0) : 0, history?.at(-1)?.at ?? 0) || undefined,
  });
  const tone = status === "unreachable" ? "error" : !h ? (status === "online" ? "ready" : "neutral") : h.cpuPct >= 80 || h.memUsedGb / h.memTotalGb >= 0.9 ? "warning" : "ready";
  const guard = protectionsWarning(h?.protections);
  const heavyRows = heavyQueueRows(h?.heavy);
  const live = liveAnswer ? liveCharts(liveAnswer.samples, liveAnswer.cores) : null;
  const gapMs = Math.max(3 * (liveAnswer ? liveAnswer.stepMs : 15_000), ((to - from) / 360) * 3);
  const swapMax = liveAnswer ? (liveAnswer.swapTotalGb ?? niceMax(Math.max(0.1, ...(live?.swap ?? []).map((p) => p.v[0] ?? 0)))) : 0;
  const liveOoms = (live?.ooms ?? []).reduce((n, o) => n + o.n, 0);
  const oomCaption = (n: number) => n > 0 && <span data-slot="chart-oom" className="text-[var(--geist-red)]"> · {n} OOM kill{n === 1 ? "" : "s"}</span>;
  // Load is a NUMBER in the CPU caption and tooltip, never a line: it is a queue length (which counts
  // tasks waiting on the disk too), so on the % axis it would read as part of the stack.
  const loadAt = (at: number) => nearestAt(live?.loadPerCore ?? [], at)?.v;
  const heavyTop = heavyHeader(h?.heavy);
  const leaks = h?.heavy?.unqueued;
  const leakText = unqueuedHeavyText(leaks);
  const narrow = useNarrow();
  return (
    <VCard
      slot={`instance-${instance}`}
      title={<span className="flex items-center gap-2"><Server className="text-muted-foreground size-4" />{instance}{here && <span className="text-muted-foreground font-normal">· this machine</span>}</span>}
      aside={<Segmented label="Range" value={String(hours)} onChange={(v) => setHours(Number(v))} options={HISTORY_RANGES.map((r) => ({ value: String(r.hours), label: r.label }))} />}
    >
      {guard && (
        <div data-slot="protections-warning" data-warn={guard.warn || undefined}
          className={cn("flex items-start gap-2 border-b px-4 py-2 text-xs", guard.warn ? "bg-geist-warning-bg text-geist-warning-fg" : "text-muted-foreground")}>
          {guard.warn && <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />}
          <span>{guard.text}{guard.detail && <span className="opacity-80"> {guard.detail}</span>}</span>
        </div>
      )}
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 border-b p-4 sm:grid-cols-3 lg:grid-cols-6">
        <Detail label="Status" slot="instance-status">
          <StatusDot tone={tone} />{status === "unreachable" ? "Unreachable" : status === "online" ? "Online" : "Loading…"}
        </Detail>
        <Detail label="CPU" slot="instance-cpu">{now ? (
          <>
            <span className="tabular-nums">{pct(now.cpuPct)}</span>
            {h && <span data-slot="instance-load" className="text-muted-foreground text-xs"> · load {h.load1.toFixed(1)} / {h.cores} cores</span>}
            {h && h.iowaitPct !== undefined && h.iowaitPct > 10 && (
              <span data-slot="instance-iowait" className="text-muted-foreground text-xs"> · iowait {pct(h.iowaitPct)}</span>
            )}
          </>
        ) : "—"}</Detail>
        <Detail label="Memory" slot="instance-mem">
          {now ? (h?.memPressure ? (
            <Tip label={`pressure — ${h.memPressurePct}% used`}><span className="tabular-nums">{now.memUsedGb.toFixed(1)} / {memTotal} GB</span></Tip>
          ) : <span className="tabular-nums">{now.memUsedGb.toFixed(1)} / {memTotal} GB</span>) : "—"}
        </Detail>
        <Detail label="Disk">{h?.disk ? <span className="tabular-nums">{h.disk.usedGb} / {h.disk.totalGb} GB</span> : "—"}</Detail>
        <Detail label="Uptime">{h ? fmtUptime(h.uptimeS) : "—"}</Detail>
        <Detail label="Cost · this month" slot="instance-cost">{cost ? (
          <Tip label={cost.detail}><span className="tabular-nums">{cost.value}{h?.rate?.source === "estimate" && <span className="text-muted-foreground ml-1 text-xs">est.</span>}</span></Tip>
        ) : "—"}</Detail>
      </div>
      {(heavyRows.length > 0 || (leaks?.count ?? 0) > 0) && (
        <div data-slot="heavy-queue" className="border-b px-4 py-3">
          <div className="text-muted-foreground mb-1.5 text-xs">Heavy commands · orca-run{heavyTop.cpu && <span data-slot="heavy-cpu" className="tabular-nums"> · {heavyTop.cpu}</span>}{heavyTop.memory && (
            <span data-slot="heavy-memory" data-over={heavyTop.memoryOver || undefined} className={cn("tabular-nums", heavyTop.memoryOver && "text-geist-warning-fg")}> · {heavyTop.memory}</span>
          )}{leakText && (
            <Tip label="Heavy processes in the agents' slice with no orca-run slot. The queue does not see them."><span data-slot="heavy-unqueued" data-leak={(leaks?.count ?? 0) > 0 || undefined} className={cn("tabular-nums", (leaks?.count ?? 0) > 0 && "text-geist-warning-fg")}> · {leakText}</span></Tip>
          )}</div>
          {/* Many rows (a busy queue) scroll inside the card instead of growing it. On a phone the rows
              keep their whole text and scroll sideways too; on a desktop a long command truncates. */}
          {heavyRows.length > 0 && <ScrollArea viewportClassName="max-h-64" horizontal={narrow}>
          <ul data-slot="heavy-list" className={cn("divide-y pr-2.5", narrow && "w-max min-w-full pb-2.5")}>
            {heavyRows.map((r) => (
              <li key={r.id} data-slot="heavy-row" data-state={r.state} className="flex items-center gap-2 py-1.5 text-[13px] whitespace-nowrap">
                <StatusDot tone={r.state === "queued" ? "queued" : "building"} />
                <span className="text-muted-foreground w-16 shrink-0 text-xs">{r.state === "queued" ? `queued #${r.position}` : r.state}</span>
                <span className="w-14 shrink-0 text-xs">{r.kind}</span>
                {/* The Tip's own wrapper must shrink too, or a long command pushes the row past the card. */}
                <Tip label={r.command} className={cn(!narrow && "min-w-0 flex-1")}><span data-slot="heavy-command" className={cn("font-mono text-xs", !narrow && "min-w-0 truncate")}>{r.command}</span></Tip>
                {r.overBudget && <span data-slot="heavy-over" className="text-geist-warning-fg shrink-0 text-xs">over memory budget</span>}
                <span data-slot="heavy-who" className={cn("text-muted-foreground shrink-0 text-xs", !narrow && "max-w-[40%] truncate")}>{r.who}</span>
                <span data-slot="heavy-since" className="text-muted-foreground w-16 shrink-0 text-right text-xs tabular-nums">{ago(r.since)}</span>
              </li>
            ))}
          </ul>
          </ScrollArea>}
        </div>
      )}
      {(usesLiveSource(hours) && liveAnswer === null) || history === null ? (
          <div className="grid gap-6 p-4 md:grid-cols-2">
            <ChartSkeleton slot="chart-cpu-skeleton" /><ChartSkeleton slot="chart-mem-skeleton" />
            <ChartSkeleton slot="chart-swap-skeleton" /><ChartSkeleton slot="chart-agents-skeleton" />
          </div>
        )
        : !history.length && !live?.cpu.length ? <Empty>No history recorded yet — the sampler writes once a minute.</Empty>
        : (
          <div className="grid gap-6 p-4 md:grid-cols-2">
            {live && liveAnswer ? (
              <>
                <StackedChart slot="chart-cpu" label="CPU · % of all cores" points={live.cpu} bands={CPU_BANDS} from={from} to={to} max={100} fmt={pct} gapMs={gapMs}
                  summary={(p) => `${pct(p.v[0] ?? 0)}${(p.v[1] ?? 0) >= 1 ? ` + ${pct(p.v[1] ?? 0)} iowait` : ""}${loadAt(p.at) !== undefined ? ` · load ${loadAt(p.at)!.toFixed(2)}/core` : ""}`}
                  extra={(at) => { const l = loadAt(at); return l === undefined ? [] : [{ label: "Load / cores", value: l.toFixed(2) }]; }} />
                <StackedChart slot="chart-mem" label={<>Memory{oomCaption(liveOoms)}</>} points={live.mem} bands={MEM_BANDS} from={from} to={to} max={liveAnswer.memTotalGb}
                  fmt={gb} axis={(v) => `${Math.round(v)}G`} gapMs={gapMs} summary={(p) => `${gb(p.v[0] ?? 0)} used`}
                  refs={liveAnswer.sliceMaxGb ? [{ v: liveAnswer.sliceMaxGb, label: `Agents limit ${liveAnswer.sliceMaxGb} GB` }] : []}
                  marks={live.ooms.map((o) => ({ at: o.at, label: `${o.n} agent run${o.n === 1 ? "" : "s"} out of memory` }))} />
                <StackedChart slot="chart-swap" label={liveAnswer.swapTotalGb ? `Swap · of ${liveAnswer.swapTotalGb} GB` : "Swap"} points={live.swap} bands={SWAP_BANDS} from={from} to={to} max={swapMax}
                  fmt={gb} axis={(v) => `${Math.round(v)}G`} gapMs={gapMs} summary={(p) => `${gb(p.v[0] ?? 0)} in swap`}
                  extra={(at) => { const w = nearestAt(live.iowait, at)?.v; return w === undefined ? [] : [{ label: "iowait", value: pct(w) }]; }} />
              </>
            ) : (
              <>
                <LineChart slot="chart-cpu" label="CPU" points={s.cpu} from={from} to={to} max={100} fmt={pct} />
                <LineChart slot="chart-mem" label={<>Memory used{oomCaption(ooms)}</>} points={s.mem}
                  marks={s.ooms.map((o) => ({ at: o.at, title: `${o.n} agent run${o.n === 1 ? "" : "s"} out of memory` }))} from={from} to={to} max={memTotal} fmt={(v) => `${v.toFixed(1)} GB`} axis={(v) => `${Math.round(v)}G`} color="var(--geist-green)" />
              </>
            )}
            <LineChart slot="chart-agents" label="Agents" points={s.agents} from={from} to={to} max={countMax(Math.max(0, ...s.agents.map((p) => p.v)))} fmt={count} color="var(--geist-pink)" />
          </div>
        )}
    </VCard>
  );
}
