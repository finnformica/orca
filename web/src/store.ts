// Source of truth is the LIVE system across ALL configured repos: worktrees + running
// agents, open PRs, enrichment and merged PRs for every repo in ONE call (GET /api/board),
// aggregated into unified rows tagged by repo. That live data is *enriched* (prompt, title,
// local-promote flag, Slack timestamps) with what git/gh can't recover, keyed by repo+branch.
// Enrichment and the chat transcript now live in the bridge's SQLite store (server/db.ts); this
// module keeps a synchronous in-memory mirror of it. localStorage holds only per-browser UI state
// (theme, composer drafts) — see the migration below for the one-shot handover.
import { useEffect, useSyncExternalStore } from "react";
import { onRefresh } from "@/lib/refresh";
import { afterFirstRender } from "@/lib/queryClient";
import { currentRoute, type Route } from "@/lib/route";
import { api, type Board, type BoardPart, type BoardRepo, type LiveAgent, type PreviewSvc, type RepoInfo } from "./api";
import type { CiStatus, ConversationComment, Mergeable, MergedPr, PrSummary, ReviewStatus, ReviewThreadEvidence } from "../../server/gh";
import {
  addressNeedsAgent, addressPrPrompt, chatPrompt, continuation, deriveKanbanState, followDecision, mergedPrIsHistory, newestMergedPerBranch, followUpPrompt, instanceOrder, launchPrompt,
  mergeSettled, newDraftMessage, rerunFailedPrompt, resolveConflictsPrompt, reviewDigest, rowTitle, slackApiText, slackClipboard, textOrPlaceholder, titleFromPrompt, verifiedLane, verifiedMark, verifiedState, withAttachments,
} from "./workstream";
import type { MergeMark, VerifiedMark } from "./workstream";
import type { BridgeInfo, ReviewDigest, TerminalTargetContext } from "./workstream";
import { apiBase } from "./lib/server";
import type { BrowserKillRecord, CheckRow, GrantScopeNote, OrchStatus, PrRef, UpkeepRecord, WorkstreamRef } from "./workstream";
import type { AgentOutcome, AgentProvider, AgentTurn } from "../../shared/agent";
import { AUTO_MODEL, defaultModelOf, providerOfModel } from "../../shared/models";
import { attachCommand, handoffPrompt } from "../../shared/agent";
import { poll } from "./lib/poll";
import { notifyLocal, setOrchestratedLookup } from "./lib/notificationStore";
import { sendToOrchestrator } from "./lib/orchestratorOutbox";
import { whilePrCloses } from "./lib/taskOverlay";

const KEY = "orca.enrichment";
const now = () => new Date().toISOString();
const EMPTY_REPOS: RepoInfo[] = [];
// useSyncExternalStore snapshots must be referentially stable between notifications. A literal
// `["claude"]` fallback creates a new array on every read and can trigger an infinite render loop
// while /api/config is still loading (a blank screen on cold startup).
const DEFAULT_AGENT_PROVIDERS: AgentProvider[] = ["claude"];

const listeners = new Set<() => void>();
// A monotonic version bumped on every notify — useWorkstreams subscribes to it (not to `live`
// alone) so optimistic drafts and enrichment patches re-render immediately, not just on refresh.
let version = 0;
const notify = () => { version++; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };

// ---- config ----
let cfg: { repos: RepoInfo[]; staleHours: number; agentProviders: AgentProvider[]; apiPort?: number; instance?: string; instances?: string[]; instanceHourlyUsd?: Record<string, number>; terminal?: Record<string, boolean>; voice?: boolean; ui?: { showBoard: boolean }; instanceUrls?: Record<string, string>; bridge?: BridgeInfo } | null = null;
export const configReady = api.config()
  // On a page that does not draw from the board, its first load waits for the app's first render, so
  // its burst does not queue ahead of the page's own fetches (lib/queryClient.ts `afterFirstRender`).
  .then(async (c) => { cfg = c; notify(); await migrateLocalEnrichment(); void (boardFirst(currentRoute()) ? Promise.resolve() : afterFirstRender()).then(refresh); })
  .catch(() => { cfg = { repos: EMPTY_REPOS, staleHours: 24, agentProviders: DEFAULT_AGENT_PROVIDERS }; configFailed = true; notify(); });
/** The pages whose data IS the board's rows (the Agents list, the Board, the Overview's numbers, an
 *  agent page's row): the board loads first there. Elsewhere (Inbox, the orchestrator, Settings…) the
 *  page's own fetch goes first. Measured: either order wins 200-400 ms for the page it favours. */
export const boardFirst = (route: Route): boolean => ["overview", "agents", "board", "pr", "local"].includes(route.name);
// The bridge didn't answer the first request: the installed app opened from its cached shell with no
// way to reach Orca. The Shell shows the offline screen (Try again) instead of an empty board.
let configFailed = false;
export const useConfigFailed = (): boolean => useSyncExternalStore(subscribe, () => configFailed);

const MIGRATED_KEY = "orca.enrichment.migrated";

/** Hand this browser's pre-DB enrichment to the bridge, once. Transcripts come across as real turns
 *  (see db.importEnrichment), so history predating the DB isn't lost. Idempotent — a second browser
 *  with overlapping keys can't overwrite what the DB already owns.
 *
 *  The old `orca.enrichment` blob is KEPT (frozen) rather than deleted, and a separate flag records
 *  that migration ran. This is the rollback net: reverting to pre-DB code finds that blob exactly
 *  where it left it and keeps working. It never grows again (writes go to the DB now), so it doesn't
 *  reintroduce the quota pressure that motivated the move. */
export async function migrateLocalEnrichment(): Promise<void> {
  const raw = localStorage.getItem(KEY);
  if (!raw || localStorage.getItem(MIGRATED_KEY)) return; // nothing to do, or already migrated
  try {
    const parsed: unknown = JSON.parse(raw);
    const entries = Object.entries(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, Record<string, unknown>> : {})
      .flatMap(([key, fields]) => {
        const sep = key.indexOf("::");
        return sep < 0 ? [] : [{ repo: key.slice(0, sep), branch: key.slice(sep + 2), fields }];
      });
    if (entries.length) await api.importEnrichment(entries);
    localStorage.setItem(MIGRATED_KEY, now()); // mark done; leave orca.enrichment as a frozen backup
  } catch (e) {
    // Leave the blob AND the unset flag in place so a later load retries — losing the only copy of
    // pre-DB enrichment (before the DB has it) is the one outcome to avoid.
    console.error("orca: enrichment migration failed", e);
  }
}

/** The bridge's port — the terminal WebSocket targets it directly (the Bun-run Vite dev proxy can't
 *  forward a WS upgrade). Falls back to the page's own port, which is correct for the built app. */
export const apiPort = (): string => String(cfg?.apiPort ?? location.port);
/** Which bridge answered /api/config (a branch preview's own, or main's) — for BridgeLabel. */
export const useBridge = (): BridgeInfo | undefined => useSyncExternalStore(subscribe, () => cfg?.bridge);

const repoInfo = (repo: string) => cfg?.repos.find((r) => r.name === repo);
export const useRepos = (): RepoInfo[] => useSyncExternalStore(subscribe, () => cfg?.repos ?? EMPTY_REPOS);
/** Whether the repo list has actually landed — `useRepos()` alone can't tell "not loaded yet" from
 *  "loaded, no repos", and a caller that drops a stale filter value needs to know which. */
export const useReposLoaded = (): boolean => useSyncExternalStore(subscribe, () => cfg !== null);
export const agentProviders = (): AgentProvider[] => cfg?.agentProviders ?? DEFAULT_AGENT_PROVIDERS;
export const useAgentProviders = (): AgentProvider[] => useSyncExternalStore(subscribe, agentProviders);
export const baseBranch = (repo: string) => repoInfo(repo)?.baseBranch ?? "main";
export const slackChannel = (repo: string) => repoInfo(repo)?.slackChannel;
/** Whether the repo opted into preview services (RepoFeatures.previews) — the bridge still enforces
 *  this; the client reads it only to grey out the Add-preview control before a click round-trips. */
export const previewsEnabled = (repo: string) => repoInfo(repo)?.features?.previews ?? false;
/** Whether this repo has the deploy-preview workflow configured at all (a `previewLabel`) or has
 *  opted into Orca's own local previews — either is reason enough to show the GitHub PR-preview
 *  control; a repo with neither hides it entirely rather than offering a button that 404s. */
export const previewConfigured = (repo: string) => Boolean(repoInfo(repo)?.previewLabel) || previewsEnabled(repo);
export const staleHours = () => cfg?.staleHours ?? 24;
/** Each machine's configured USD/hour (`instanceHourlyUsd`) — Settings' Machine cost card. */
const NO_RATES: Record<string, number> = {};
export const useInstanceRates = (): Record<string, number> => useSyncExternalStore(subscribe, () => cfg?.instanceHourlyUsd ?? NO_RATES);
/** Set (null: clear) one machine's rate on the bridge, then in the config mirror. */
export async function setInstanceRate(instance: string, hourlyUsd: number | null): Promise<void> {
  await api.setInstanceRate(instance, hourlyUsd);
  if (!cfg) return;
  const next = { ...(cfg.instanceHourlyUsd ?? {}) };
  if (hourlyUsd === null) delete next[instance]; else next[instance] = hourlyUsd;
  cfg = { ...cfg, instanceHourlyUsd: next };
  notify();
}
/** Which machines serve the web terminal (`terminal` in the app config) — Settings' Terminal card and
 *  the instance cards' Terminal action. The bridge enforces it; this only shows it. */
const NO_TERMINALS: Record<string, boolean> = {};
export const useInstanceTerminals = (): Record<string, boolean> => useSyncExternalStore(subscribe, () => cfg?.terminal ?? NO_TERMINALS);
/** Where each machine's terminal is, for `terminalTarget`: the browser connects to each one directly. */
export const terminalContext = (): TerminalTargetContext =>
  ({ page: location, apiBase: apiBase(), apiPort: apiPort(), here: cfg?.instance, urls: cfg?.instanceUrls ?? {} });
/** Turn one machine's web terminal on or off on the bridge, then in the config mirror. */
export async function setInstanceTerminal(instance: string, on: boolean): Promise<void> {
  await api.setInstanceTerminal(instance, on);
  if (!cfg) return;
  const next = { ...(cfg.terminal ?? {}) };
  if (on) next[instance] = true; else delete next[instance];
  cfg = { ...cfg, terminal: next };
  notify();
}
/** The Board view's nav entry and route (`ui.showBoard` in the app config): on unless the config
 *  says false, and on before the config loads, so a board URL does not flash the Agents view. */
export const useShowBoard = (): boolean => useSyncExternalStore(subscribe, () => cfg?.ui?.showBoard !== false);
/** Whether the bridge can transcribe voice (it holds the OpenAI key), so the composer shows its mic. */
export const useVoiceInput = (): boolean => useSyncExternalStore(subscribe, () => cfg?.voice === true);
/** Show or hide the Board view for every browser, then in the config mirror. */
export async function setShowBoard(showBoard: boolean): Promise<void> {
  await api.setShowBoard(showBoard);
  if (!cfg) return;
  cfg = { ...cfg, ui: { ...cfg.ui, showBoard } };
  notify();
}
/** Set where a repo's check gate runs, then in the config mirror. */
export async function setRepoCheck(repo: string, check: "local" | "github"): Promise<void> {
  await api.setRepoCheck(repo, check);
  if (!cfg) return;
  // On the repo's own object (a new array, so subscribers re-render): a copy would freeze the rest of
  // its fields at this moment.
  const info = cfg.repos.find((r) => r.name === repo);
  if (info) info.check = check;
  cfg = { ...cfg, repos: [...cfg.repos] };
  notify();
}
/** This bridge's instance name, and every instance a workstream can be placed on, in display order
 *  (`instanceOrder`: cloud, then local, then any others alphabetically — not "this one first").
 *  Empty means a single machine — placement UI stays hidden. */
export const thisInstance = (): string | undefined => cfg?.instance;
export const instanceChoices = (): string[] => cfg?.instance ? instanceOrder([...new Set([cfg.instance, ...(cfg.instances ?? [])])]) : [];
/** Where a new workstream in a repo goes unless you pick: the repo's default, else here. */
export const defaultInstanceFor = (repo: string): string | undefined => repoInfo(repo)?.runsOn ?? cfg?.instance;

// ---- enrichment (repo+branch-keyed) ----
export type Enrichment = {
  prompt?: string; title?: string; promoted?: boolean; sessionId?: string; agentProvider?: AgentProvider; preferredProvider?: AgentProvider; preferredModel?: string; transcript?: AgentTurn[]; following?: boolean;
  followSig?: string; // last follow state Orca acted on (see runFollowers) — persisted so a reload doesn't re-fire
  followUps?: string[]; // every follow-up prompt SENT for this branch, oldest→newest — recorded on send (see followUp), kept until the branch is merged/discarded. Never lost to a launch/agent error, and drives the composer's ↑/↓ history recall.
  handedReviewThreadIds?: string[];
  commentsSeenAt?: string; // ISO: conversation comments up to here have been handed to the agent (see addressReview)
  slackNotifiedAt?: string; slackLastBumpedAt?: string; createdAt?: string;
  orchestrated?: boolean; // started or continued by the orchestrator, which is woken when its run ends
  orchStatus?: OrchStatus; // the orchestrator's `orca status` record: plan, what it waits on, merge class
  grantScope?: GrantScopeNote; // an outside sender's grant (server-set): its runs are in scoped mode
  previewInstance?: PreviewPlacement; // written by the bridge that started the preview, cleared on stop
  mergeWhenGreen?: MergeMark; // marked by `orca merge --when-green` / the PR menu (server/mergeQueue.ts)
  verified?: VerifiedMark | null; // the user's hand-set "I tested this PR" marker (Verified button, `orca status --verified`)
  upkeep?: UpkeepRecord; // automatic PR upkeep's last attempt (server/upkeep.ts)
  cleanupBlocked?: { why?: string; at?: string }; // the reaper left the worktree: it holds work (server/verbs.ts cleanupRepo)
  browserKilled?: BrowserKillRecord; // the browser watchdog killed a browser this branch's run started (server/browserWatch.ts)
  hiddenUntil?: number; // the `workstream.hidden_until` column, read in by the bridge: hidden / archived (workstream.ts hiddenState)
};
/** Where a branch's preview runs: the instance, and its key there (a worktree path ON that instance —
 *  "Test on cloud" for a laptop worktree previews the box's own checkout of the branch). */
export type PreviewPlacement = { instance: string; key: string; startedAt?: string };
// The bridge owns enrichment (server/db.ts); this map is a local MIRROR of it. Reads stay synchronous
// — `enrichOf` is called from render and from poll handlers — while writes go through the server and
// are re-hydrated on the next poll. The mirror is updated optimistically first so the UI never waits
// on a round-trip for a value it just set.
let enrichMap: Record<string, Enrichment> = {};
const ekey = (repo: string, branch: string) => `${repo}::${branch}`;
const enrichOf = (repo: string, branch: string): Enrichment => enrichMap[ekey(repo, branch)] ?? {};
/** Read a branch's enrichment straight off the mirror — for views (and tests) that need it outside
 *  an assembled Row. Synchronous by design; the mirror is kept in step by the agents poll. */
export const enrichmentFor = enrichOf;
setOrchestratedLookup((repo, branch) => Boolean(branch && enrichOf(repo, branch).orchestrated));

// Fields written locally whose POST hasn't come back yet. A poll that started before the write can
// return data that predates it, so hydration re-applies these on top — otherwise the mirror silently
// reverts. That reversion is not cosmetic: `runFollowers` records `followSig` BEFORE firing so a
// steady blocker acts once, and losing it re-fires the same action on the very next poll.
const pendingWrites = new Map<string, Enrichment>();

/** Replace the mirror for one repo from a server payload. Other repos' entries are untouched. */
function hydrateEnrich(repo: string, byBranch: Record<string, Record<string, unknown>>) {
  const next: Record<string, Enrichment> = {};
  for (const [k, v] of Object.entries(enrichMap)) if (!k.startsWith(`${repo}::`)) next[k] = v;
  for (const [branch, fields] of Object.entries(byBranch)) next[ekey(repo, branch)] = fields as Enrichment;
  for (const [k, fields] of pendingWrites) next[k] = { ...next[k], ...fields };
  enrichMap = next;
}

function patchEnrich(repo: string, branch: string, fields: Enrichment) {
  const k = ekey(repo, branch);
  enrichMap = { ...enrichMap, [k]: { ...enrichMap[k], ...fields } };
  notify();
  const inFlight = { ...pendingWrites.get(k), ...fields };
  pendingWrites.set(k, inFlight);
  // Deletion travels as null: JSON.stringify drops undefined keys, so `{ followSig: undefined }`
  // would otherwise reach the server as an empty patch and never clear the field.
  const wire = Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, v === undefined ? null : v]));
  void api.patchEnrichment(repo, branch, wire)
    .catch((e) => console.error("orca: enrichment write failed", e))
    // Only retire this write if no later one superseded it (identity check, not key presence).
    .finally(() => { if (pendingWrites.get(k) === inFlight) pendingWrites.delete(k); });
}
/** Drop a branch from the mirror. The server ARCHIVES the workstream on merge/close/discard — the
 *  history is kept, it just stops being live board state. */
function deleteEnrich(repo: string, branch: string) {
  const { [ekey(repo, branch)]: _drop, ...rest } = enrichMap;
  pendingWrites.delete(ekey(repo, branch)); // nothing left to re-apply over a hydration
  enrichMap = rest;
  notify();
}

// Branches mid-removal (close/discard) — optimistically hidden so a poll that lands between "PR
// closed" and "worktree removed" doesn't flash the row back as a bare Local worktree.
const hiding = new Set<string>();
async function withHidden(repo: string, branch: string, op: () => Promise<void>) {
  const k = ekey(repo, branch);
  hiding.add(k); notify();
  try { await op(); } finally { hiding.delete(k); notify(); }
}
/** Hide these cards while `op` runs elsewhere (a task's close archives them on the bridge), then
 *  read the board again before they may show. A failure shows them again at once. */
export async function hideRowsWhile<T>(refs: Pick<Row, "repo" | "branch">[], op: () => Promise<T>): Promise<T> {
  const keys = refs.map((r) => ekey(r.repo, r.branch)).filter((k) => !hiding.has(k));
  for (const k of keys) hiding.add(k);
  notify();
  try {
    const out = await op();
    await refresh().catch(() => {});
    return out;
  } finally { for (const k of keys) hiding.delete(k); notify(); }
}

// ---- optimistic drafts ----
// Shown as a Local card the instant you submit — before the server has derived a title, cut a
// branch, and made the worktree (a short selected-provider summary + git). Once the real worktree lands
// in `live`, the optimistic card is dropped and the real one takes over. Undo tears it down whether
// the worktree exists yet or not.
export type OptimisticDraft = {
  id: string; repo: string; prompt: string; title: string;
  cancelled?: boolean; created?: { branch: string; worktreePath: string };
};
let optimistic: OptimisticDraft[] = [];
let optSeq = 0;

// ---- live state (all repos), from one board call ----
// Local-agent status, open PRs, and merged history change on very different cadences: agents + PRs
// come with every poll (fast while work is active, keeps runs and Follow responsive), merged history
// only on a slow TTL (it barely changes). Each part keeps its own {ok} so one part's transient
// failure never lets GC read another part's branches as "gone". `live` is the merge of the parts'
// latest good values — so a poll without merged PRs doesn't drop the retained ones.
type RepoLive = { repo: string; hasRemote: boolean; agents: LiveAgent[]; prs: PrSummary[]; merged: MergedPr[] };
type Slice<T> = { v: T; ok: boolean };
const agentsByRepo = new Map<string, Slice<LiveAgent[]>>();
const prsByRepo = new Map<string, Slice<PrSummary[]>>();
const mergedByRepo = new Map<string, Slice<MergedPr[]>>();
let live: RepoLive[] = [];

// Approximate client-side poll counters. (The server counts the GitHub calls themselves — see
// server/metrics.ts / /api/diagnostics; these track how often each stream fires from the browser.)
const pollCounts = { agents: 0, prs: 0, merged: 0 };
export const clientPollCounts = () => ({ ...pollCounts });

/** Store a settled slice. A failed one keeps the last good value: storing its empty fallback made
 *  every row of the repo leave the board for one poll (the Overview's counts read 0, then came back). */
function keepGood<T>(by: Map<string, Slice<T>>, name: string, s: Slice<T>): void {
  const prev = by.get(name);
  by.set(name, s.ok || !prev ? s : { ok: false, v: prev.v });
}

function rebuildLive() {
  live = (cfg?.repos ?? []).map((r) => ({
    repo: r.name, hasRemote: r.hasRemote,
    agents: agentsByRepo.get(r.name)?.v ?? [],
    prs: prsByRepo.get(r.name)?.v ?? [],
    merged: mergedByRepo.get(r.name)?.v ?? [],
  }));
}

// Persist provider-native session ids and completed portable turns off the agents stream. Native ids
// make same-provider resume lossless; the transcript is what lets a different provider take over the
// worktree. The title stays the selected-provider summary of the PROMPT set at creation — deriving it
// from the agent's final response ("Done! I've added…") produced awkward, sentence-fragment titles.
function persistAgentEnrichment() {
  for (const rl of live) {
    for (const a of rl.agents) {
      const e = enrichOf(rl.repo, a.branch);
      const fields: Enrichment = {};
      if (a.sessionId && e.sessionId !== a.sessionId) fields.sessionId = a.sessionId;
      if (a.agentProvider && e.agentProvider !== a.agentProvider) fields.agentProvider = a.agentProvider;
      if (a.agentRunId && a.agentProvider && a.agentPrompt && (a.agentStatus === "done" || a.agentStatus === "error")) {
        const transcript = e.transcript ?? [];
        if (!transcript.some((t) => t.id === a.agentRunId)) {
          fields.transcript = [...transcript, {
            id: a.agentRunId, provider: a.agentProvider, prompt: a.agentPrompt,
            response: a.agentResult ?? a.agentError ?? "The run ended without a final response.",
            structured: a.agentOutcome,
            sessionId: a.sessionId, failed: a.agentStatus === "error" ? true : undefined,
            startedAt: a.agentStartedAt, finishedAt: a.agentFinishedAt,
          }].slice(-25);
        }
      }
      if (Object.keys(fields).length) patchEnrich(rl.repo, a.branch, fields);
    }
  }
}

// Leading + TRAILING coalescing: while a poll of a stream is in flight, a second request doesn't
// stack a duplicate GitHub call — but it also can't be fobbed off with the in-flight poll's result,
// which reflects state from BEFORE the caller asked (the caller may have just created/merged
// something). So it gets exactly one fresh poll chained after the current one finishes. This is what
// makes an imperative refresh() reliably reflect a just-applied mutation.
export function coalesced(run: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let trailing: Promise<void> | null = null;
  const fn = (): Promise<void> => {
    if (!inFlight) { inFlight = run().finally(() => { inFlight = null; }); return inFlight; }
    // Swallow the in-flight poll's rejection before chaining: `.then(onFulfilled)` alone would skip
    // the `trailing = null` reset when it rejects, leaving a rejected promise wedged in the slot that
    // every later caller is handed forever (refresh() never notifies again until a reload).
    if (!trailing) trailing = inFlight.catch(() => {}).then(() => { trailing = null; return fn(); });
    return trailing;
  };
  return fn;
}

// When the bridge last answered the board's poll (0 = not yet): the top bar's stale indicator reads
// it, so a phone that slept or lost the tailnet says its numbers are old instead of looking current.
let lastSyncAt = 0;
export const useLastSync = (): number => useSyncExternalStore(subscribe, () => lastSyncAt);

// The whole board in ONE call (GET /api/board): a browser has six HTTP/1.1 connections per host,
// and four calls per repo (52 for 13 repos) queued behind each other and ahead of the page's own
// fetches (PR #518). Each part keeps its own {ok}, so one part's transient
// failure never reads as "those branches are gone".
let boardMissing = false; // the bridge is older than /api/board: the per-repo calls instead

/** The board from a bridge older than /api/board: the four calls per repo it always answered. */
async function perRepoBoard(merged: boolean): Promise<Board> {
  const part = <T>(p: Promise<T>): Promise<BoardPart<T>> =>
    p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
  const entries = await Promise.all((cfg?.repos ?? []).map(async (r) => {
    const [agents, prs, enrichment, mergedPart] = await Promise.all([
      part(api.agents(r.name)), part(api.prs(r.name)), part(api.enrichment(r.name)),
      merged ? (r.hasRemote ? part(api.mergedPrs(r.name)) : Promise.resolve({ ok: true as const, v: [] as MergedPr[] })) : undefined,
    ]);
    return [r.name, { agents, prs, enrichment, ...(mergedPart ? { merged: mergedPart } : {}) }] as const;
  }));
  return { repos: Object.fromEntries(entries) };
}

async function fetchBoard(merged: boolean): Promise<Board> {
  if (!boardMissing) {
    try { return await api.board(merged); } catch (e) {
      if (!(e instanceof Error && e.message === "not found")) throw e;
      boardMissing = true;
    }
  }
  return perRepoBoard(merged);
}

async function loadBoard(merged: boolean): Promise<void> {
  if (merged) lastMergedAt = Date.now();
  // A failed call is a failed part for every repo: each keeps its last good value.
  const board = await fetchBoard(merged).catch((): Board => ({ repos: {} }));
  const slice = <T>(p: BoardPart<T> | undefined, fallback: T): Slice<T> => p?.ok ? { ok: true, v: p.v } : { ok: false, v: fallback };
  const repos = cfg?.repos ?? [];
  pollCounts.agents++;
  pollCounts.prs++;
  if (merged) pollCounts.merged++;
  for (const r of repos) {
    const b: BoardRepo | undefined = board.repos[r.name];
    keepGood(agentsByRepo, r.name, slice(b?.agents, [] as LiveAgent[]));
    keepGood(prsByRepo, r.name, slice(b?.prs, [] as PrSummary[]));
    if (merged) keepGood(mergedByRepo, r.name, slice(b?.merged, [] as MergedPr[]));
  }
  if (repos.some((r) => board.repos[r.name]?.agents.ok)) lastSyncAt = Date.now();
  rebuildLive();
  // Enrichment rides the board: it keeps the mirror in step with the run status it decorates. A
  // failed part leaves the mirror as-is — it must never read as "this branch has no enrichment" and
  // blank out titles mid-session.
  for (const r of repos) {
    const e = board.repos[r.name]?.enrichment;
    if (e?.ok) hydrateEnrich(r.name, e.v);
  }
  persistAgentEnrichment();
  runFollowers(); // auto-drive any followed PRs off the status we just polled
  // No notify() here: the coordinator (refreshAll / the tick) notifies once after the poll settles.
}

// Leading + trailing coalescing (above). A caller that asks for merged PRs while a poll without them
// is in flight sets the flag again after that poll read it, so the chained poll carries them.
let wantMerged = false;
let lastMergedAt = 0; // when a poll last asked for merged PRs (the tick's TTL)
const boardPoll = coalesced(async () => { const merged = wantMerged; wantMerged = false; await loadBoard(merged); });
/** One board poll; `merged` adds the merged PRs (slow to change: the tick reads them on a TTL). */
export function pollBoard(merged = false): Promise<void> {
  if (merged) wantMerged = true;
  return boardPoll();
}

// Flips once the first refresh settles — see useWorkstreamsLoaded.
let liveLoaded = false;

// One render off the fully-settled view — never mid-flight (see loadBoard).
async function refreshAll(streams: Promise<void>[]): Promise<void> {
  await Promise.all(streams);
  // A poll tick that beats the config polls zero repos: that is not "loaded, nothing there".
  if (cfg) liveLoaded = true;
  notify();
}

/** Imperative full refresh (after a mutation) — the whole board with merged PRs, then GC once on a consistent view. */
export function refresh(): Promise<void> {
  return refreshAll([pollBoard(true)]);
}
// "Refresh everything" (the top bar's Updated chip): the whole board, and every review
// signal already loaded (the rows' review clusters, the PR page's Review panel) fetched again.
onRefresh(() => Promise.all([refresh(), refreshReviewSignals(), refreshChecks()]));

let pollTick = 0;
const MERGED_TTL_MS = 90_000;
setInterval(() => {
  pollTick++;
  const active = optimistic.length > 0 || live.some((repo) =>
    repo.agents.some((agent) => agent.agentStatus === "running")
    || repo.prs.some((pr) => enrichOf(repo.repo, pr.branch).following));
  // A hidden tab polls nothing (a phone in a pocket, a background tab); showing it again refreshes
  // at once (below). Keep transitions responsive; idle boards poll every 32s.
  if (document.visibilityState === "hidden") return;
  const every = active ? 1 : 4;
  // Merged history changes slowly — it rides the board call only once its TTL passed.
  const mergedDue = Date.now() - lastMergedAt >= MERGED_TTL_MS;
  if (pollTick % every === 0 || mergedDue) void refreshAll([pollBoard(mergedDue)]);
}, 8_000);
// Back from hidden: catch up now rather than on the next tick, so the stale indicator clears fast.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && cfg) void refreshAll([pollBoard()]);
});

// No enrichment GC. It existed to bound a 5MB localStorage bucket; the bridge's SQLite store keeps
// history on purpose (a merged branch's conversation is exactly what a future chain would reference),
// and the server ARCHIVES a workstream on merge/close/discard so it drops out of the live view
// without being destroyed. Rows are assembled from live PRs + worktrees, so an enrichment entry with
// no branch behind it renders nothing.
// ponytail: branches deleted outside Orca leave a live workstream row that nothing archives. It costs
// a few bytes and shows up nowhere; one UPDATE sweeps them if that ever matters.

// ---- active PR following ----
// A "followed" card is on autopilot: each poll, if its PR has a blocker (conflict / failing CI /
// requested changes) OR a coworker has left new feedback since we last acted, and no agent is
// already working the branch, Orca fires the same action you'd click. The state it last acted on is
// a signature persisted in enrichment (`followSig`) — so it fires once per distinct state, a new
// comment re-triggers, a steady state doesn't stack runs, and a page reload can't replay a storm of
// launches. Followed rows fire from `live` (not the assembled rows) so this stays poll-driven.

/** Toggle whether Orca actively follows a PR's card (auto-fixing conflicts/CI/review, addressing new
 *  comments). Clears the acted-on signature when turning off so re-enabling addresses current state. */
export function toggleFollow(row: Row) {
  const following = !enrichOf(row.repo, row.branch).following;
  patchEnrich(row.repo, row.branch, following ? { following } : { following, followSig: undefined });
}

// A branch can appear twice in `agents`: the live LOCAL worktree AND a stale row another instance
// (often just this machine under a previous, drifted hostname) left in the shared inventory. Prefer
// the local one — a remote duplicate must never shadow it, or the card shows the remote's stale
// status and hides Copy CLI (whose `cd` path is local). Keyed by branch, local wins over remote.
function worktreesByBranch(agents: LiveAgent[]): Map<string, LiveAgent> {
  const byBranch = new Map<string, LiveAgent>();
  for (const a of agents) {
    const prev = byBranch.get(a.branch);
    if (!prev || (prev.remote && !a.remote)) byBranch.set(a.branch, a);
  }
  return byBranch;
}

function runFollowers() {
  for (const rl of live) {
    const wtByBranch = worktreesByBranch(rl.agents);
    for (const pr of rl.prs) {
      const e = enrichOf(rl.repo, pr.branch);
      if (!e.following) continue;
      if (pr.staleAt) continue; // the last known state: never act on it
      if (wtByBranch.get(pr.branch)?.agentStatus === "running") continue; // let the current run finish
      const { action, sig } = followDecision(pr, e.followSig);
      if (e.followSig !== sig) patchEnrich(rl.repo, pr.branch, { followSig: sig }); // record before firing → no double-fire
      if (!action) continue;
      const wt = wtByBranch.get(pr.branch);
      const row: Row = {
        repo: rl.repo, hasRemote: rl.hasRemote, branch: pr.branch, title: rowTitle(e.title, pr.title, pr.branch), prompt: e.prompt ?? "",
        lane: "IN_REVIEW", worktreePath: wt?.worktreePath, sessionId: e.sessionId ?? wt?.sessionId,
        agentProvider: e.agentProvider ?? wt?.agentProvider, preferredProvider: e.preferredProvider, preferredModel: e.preferredModel, transcript: e.transcript,
        prNumber: pr.number, prUrl: pr.url, following: true,
        // addressPr decides its sections from the row, so the blocker state must travel with it.
        ciStatus: pr.ciStatus, mergeable: pr.mergeable, reviewStatus: pr.reviewStatus, mergeClean: wt?.mergeClean,
        failingChecks: pr.failingChecks, feedback: pr.feedback,
      };
      void addressPr(row, false).catch(() => {}); // one run for whatever the PR needs
    }
  }
}

// ---- assembled rows ----
export type Lane = "LOCAL" | "DRAFT" | "IN_REVIEW" | "VERIFIED" | "MERGEABLE" | "DONE";
export type Row = {
  isDraft?: boolean;
  /** Hidden until (ms) or archived (HIDDEN_FOREVER): out of the main view (workstream.ts hiddenState). */
  hiddenUntil?: number;
  repo: string;
  hasRemote: boolean;
  branch: string;
  title: string;
  /** The PR's own title, kept alongside `title` only so a row can show it (e.g. a tooltip) when the
   *  workstream title — which always wins as `title` — differs from or hides it. */
  prTitle?: string;
  prompt: string;
  lane: Lane;
  worktreePath?: string;
  agentStatus?: LiveAgent["agentStatus"];
  agentError?: string;
  /** A turn held after a usage limit: the short line the card shows. */
  agentNote?: string;
  agentResult?: string;
  agentOutcome?: AgentOutcome;
  agentMeta?: LiveAgent["agentMeta"];
  agentCheck?: LiveAgent["agentCheck"];
  /** Messages queued for the branch and not yet sent. */
  queued?: number;
  agentStartedAt?: number;
  agentProvider?: AgentProvider;
  preferredProvider?: AgentProvider;
  preferredModel?: string;
  sessionId?: string;
  transcript?: AgentTurn[];
  mergeClean?: "clean" | "conflict";
  /** This worktree lives on another instance — local-path shortcuts don't apply. */
  remote?: boolean;
  instance?: string;
  promoted?: boolean;
  prNumber?: number;
  /** The PR's target branch — what its diffstat is measured against. */
  prBase?: string;
  /** The PR's own diffstat (gh), for a row with no worktree to measure `git diff` against. */
  prAdditions?: number;
  prDeletions?: number;
  prUrl?: string;
  previewUrl?: string;
  /** The PR already carries the repo's preview label — the deploy preview is building but hasn't
   *  posted its URL yet. Drives the "Deploying preview" pending state (see PrPreviewControl). */
  hasPreviewLabel?: boolean;
  ciStatus?: CiStatus;
  reviewStatus?: ReviewStatus;
  mergeable?: Mergeable;
  /** The PR state's last sync (ms), set only when it is older than the normal interval. */
  prStaleAt?: number;
  autoMergeEnabled?: boolean;
  /** GitHub's own merge method for its auto-merge request (squash/merge/rebase) — the status
   *  pill's tooltip names it. */
  autoMergeMethod?: string;
  /** Marked merge-when-green by Orca's own queue (#169), from enrichment — a second, independent
   *  way the status pill reads "Auto-merge" even when GitHub's own flag is off. */
  mergeWhenGreen?: MergeMark;
  /** The user's own Verified marker (enrichment). The lane and pill read it against `prHead`. */
  verified?: VerifiedMark | null;
  following?: boolean;
  /** The orchestrator started or continued this one, and hears when its agent finishes. */
  orchestrated?: boolean;
  /** The orchestrator's `orca status` record for it (plan, waiting on, merge class). */
  orchStatus?: OrchStatus;
  /** An outside sender's grant started or steered it: "started from Discord by …, scoped mode". */
  grantScope?: GrantScopeNote;
  /** Automatic PR upkeep's last attempt — the card's "auto-addressing: …" / "gave up" line. */
  upkeep?: UpkeepRecord;
  /** Its running preview's placement, from the server — so a fresh page finds it without a click. */
  previewInstance?: PreviewPlacement;
  followUps?: string[];
  failingChecks?: string[];
  /** The PR's head commit — the status card names the commit CI failed on. */
  prHead?: string;
  /** Cleanup did not reap the merged/closed worktree, and why (enrichment, server-written). */
  cleanupBlocked?: { why?: string; at?: string };
  /** The browser watchdog killed a browser one of its runs started (enrichment, server-written). */
  browserKilled?: BrowserKillRecord;
  feedback?: string[];
  mergedAt?: string;
  slackNotifiedAt?: string;
  slackLastBumpedAt?: string;
};

function laneFor(row: Row, pr?: PrSummary): Lane {
  if (pr) {
    if (pr.isDraft) return "DRAFT";
    return verifiedLane(deriveKanbanState(pr) === "MERGEABLE" ? "MERGEABLE" : "IN_REVIEW", verifiedState(row.verified, pr.head, pr.number));
  }
  if (row.worktreePath && row.promoted) return row.mergeClean === "clean" ? "MERGEABLE" : "IN_REVIEW";
  return "LOCAL"; // pre-PR worktree
}

/** Every PR the board already polled (open + merged, all repos) for the composer's # picker — the
 *  same cached slices the lanes render from, so typing never costs a GitHub call. Remote repos come
 *  through the same forwarded /api/prs. Rebuilt only when the store's version moves. */
let prRefsAt = -1;
let prRefsCache: { refs: PrRef[]; repoCount: number } = { refs: [], repoCount: 0 };
export function usePrRefs(): { refs: PrRef[]; repoCount: number } {
  const v = useSyncExternalStore(subscribe, () => version);
  if (v !== prRefsAt) {
    prRefsAt = v;
    const refs: PrRef[] = live.flatMap((rl) => [
      ...rl.prs.map((p): PrRef => ({
        repo: rl.repo, number: p.number, title: p.title,
        state: p.isDraft ? "draft" : p.reviewStatus === "approved" ? "approved" : "open",
      })),
      ...rl.merged.filter((m) => !rl.prs.some((p) => p.number === m.number))
        .map((m): PrRef => ({ repo: rl.repo, number: m.number, title: m.title, state: "merged", mergedAt: m.mergedAt })),
    ]);
    prRefsCache = { refs, repoCount: live.length };
  }
  return prRefsCache;
}

/** Every live workstream on the board (all repos, all instances, with or without a PR) for the same
 *  picker. Optimistic cards are left out: their branch is a placeholder id. */
let wsRefsAt = -1;
let wsRefsCache: WorkstreamRef[] = [];
export function useWorkstreamRefs(): WorkstreamRef[] {
  const v = useSyncExternalStore(subscribe, () => version);
  if (v !== wsRefsAt) {
    wsRefsAt = v;
    const placeholders = new Set(optimistic.map((o) => o.id));
    wsRefsCache = assembleRows().filter((r) => !placeholders.has(r.branch))
      .map((r): WorkstreamRef => ({ repo: r.repo, branch: r.branch, title: r.title, instance: r.instance, prNumber: r.prNumber }));
  }
  return wsRefsCache;
}

// ---- review signal (lazy, per visible PR) ----
// The row's review cluster and the PR page's Review panel read gh.reviewSignal — one GraphQL call
// per PR, so it is fetched only when a component that shows it mounts, never for every row on
// every poll. Cached per PR; refetched when the PR's review state or feedback count moves (the
// /api/prs poll already carries both) or after REVIEW_SIGNAL_TTL.
const REVIEW_SIGNAL_TTL = 5 * 60_000;
type SignalEntry = { digest?: ReviewDigest; threads?: ReviewThreadEvidence[]; sig: string; at: number; inflight?: boolean };
const reviewSignals = new Map<string, SignalEntry>();

function useReviewSignalEntry(repo: string, prNumber: number | undefined, sig: string): SignalEntry | undefined {
  const key = prNumber ? `${repo}#${prNumber}` : "";
  const entry = useSyncExternalStore(subscribe, () => (key ? reviewSignals.get(key) : undefined));
  useEffect(() => {
    if (!key || !prNumber) return;
    const e = reviewSignals.get(key);
    if (e && (e.inflight || (e.sig === sig && Date.now() - e.at < REVIEW_SIGNAL_TTL))) return;
    reviewSignals.set(key, { digest: e?.digest, threads: e?.threads, sig, at: Date.now(), inflight: true });
    notify();
    api.reviewSignal(repo, prNumber)
      .then((s) => reviewSignals.set(key, { digest: reviewDigest(s), threads: s.threads, sig, at: Date.now() }))
      .catch(() => reviewSignals.set(key, { digest: e?.digest, threads: e?.threads, sig, at: Date.now() })) // keep the last good one; retry after the TTL
      .finally(notify);
  }, [key, repo, prNumber, sig]);
  return entry;
}

function refreshReviewSignals(): Promise<unknown> {
  return Promise.allSettled([...reviewSignals.entries()].filter(([, e]) => !e.inflight).map(([key, e]) => {
    const at = key.lastIndexOf("#");
    const repo = key.slice(0, at), n = Number(key.slice(at + 1));
    return api.reviewSignal(repo, n)
      .then((s) => reviewSignals.set(key, { digest: reviewDigest(s), threads: s.threads, sig: e.sig, at: Date.now() }))
      .catch(() => {})
      .finally(notify);
  }));
}

export const useReviewDigest = (repo: string, prNumber: number | undefined, sig = ""): ReviewDigest | undefined =>
  useReviewSignalEntry(repo, prNumber, sig)?.digest;
/** The digest if the cache already holds one — NEVER fetches. The Agents list's row buttons read it,
 *  so a list of N PRs doesn't fire N review calls for them (the row's review cluster does its own,
 *  lazily); undefined until something else has loaded it. */
export const useCachedReviewDigest = (repo: string, prNumber: number | undefined): ReviewDigest | undefined =>
  useSyncExternalStore(subscribe, () => (prNumber ? reviewSignals.get(`${repo}#${prNumber}`)?.digest : undefined));
/** The PR's inline review threads (resolved / outdated included) from the SAME cached fetch as the
 *  digest — the PR page's conversation folds them like GitHub does. */
export const useReviewThreads = (repo: string, prNumber: number | undefined, sig = ""): ReviewThreadEvidence[] | undefined =>
  useReviewSignalEntry(repo, prNumber, sig)?.threads;
export const _resetReviewSignals = () => reviewSignals.clear();

// ---- CI checks (lazy, on hover) ----
// The CI chip's hover card lists a PR's checks — the same gh.prDetail data the PR detail Checks
// card already loads. Unlike the review signal above, a row's chip does NOT fetch on mount (most
// rows are never hovered); `ensureChecks` is called only when a chip's hover card opens, and the
// result is cached per PR so a second hover, or another chip for the same PR, costs no request.
const CHECKS_TTL = 5 * 60_000;
// `checks` is undefined until a fetch has actually landed — never defaulted to [], which a PR with
// genuinely zero checks also reads as, so "loading" and "loaded, no checks" can't be told apart.
type ChecksEntry = { checks?: CheckRow[]; at: number; inflight?: boolean };
const checksCache = new Map<string, ChecksEntry>();

/** Fetch (or refresh) a PR's checks into the cache. A call already in flight, or a fresh enough
 *  entry, is left alone — safe to call on every hover-open. */
export function ensureChecks(repo: string, prNumber: number): void {
  const key = `${repo}#${prNumber}`;
  const e = checksCache.get(key);
  if (e && (e.inflight || Date.now() - e.at < CHECKS_TTL)) return;
  checksCache.set(key, { checks: e?.checks, at: Date.now(), inflight: true });
  notify();
  api.prDetail(repo, prNumber)
    .then((d) => checksCache.set(key, { checks: d.checks, at: Date.now() }))
    .catch(() => checksCache.set(key, { checks: e?.checks, at: Date.now() })) // keep the last good one
    .finally(notify);
}

/** The cached checks for a PR — never fetches on its own; undefined until `ensureChecks` has
 *  loaded one (or it was never asked for). */
export const useCachedChecks = (repo: string, prNumber: number | undefined): CheckRow[] | undefined =>
  useSyncExternalStore(subscribe, () => (prNumber ? checksCache.get(`${repo}#${prNumber}`)?.checks : undefined));

/** "Refresh everything" also re-fetches every PR's checks already in the cache — never the ones
 *  nobody hovered. */
function refreshChecks(): Promise<unknown> {
  return Promise.allSettled([...checksCache.entries()].filter(([, e]) => !e.inflight).map(([key]) => {
    const at = key.lastIndexOf("#");
    const repo = key.slice(0, at), n = Number(key.slice(at + 1));
    return api.prDetail(repo, n)
      .then((d) => checksCache.set(key, { checks: d.checks, at: Date.now() }))
      .catch(() => {})
      .finally(notify);
  }));
}
export const _resetChecksCache = () => checksCache.clear();

export function useWorkstreams(): Row[] {
  useSyncExternalStore(subscribe, () => version); // re-render on any store change (live, enrichment, optimistic)
  return assembleRows();
}

/** Whether the first agents+PRs refresh has settled — `useWorkstreams()` returns `[]` both before
 *  that and once it has genuinely nothing, so the Overview's stat tiles read this for their loading
 *  skeleton rather than treating an empty row list as "zero of everything". */
export function useWorkstreamsLoaded(): boolean {
  useSyncExternalStore(subscribe, () => version);
  return liveLoaded;
}
/** Test-only: `liveLoaded` is a module singleton that stays true for the rest of the run once the
 *  first refresh settles, so a test of the pre-load skeleton must reset it first. */
export const _resetWorkstreamsLoaded = () => { liveLoaded = false; };

/** Build the board rows from the current live/enrichment/optimistic state. Pure over module state,
 *  so a non-React test can read assembled rows after a poll (see remoteDuplicate.test.ts). */
export function assembleRows(): Row[] {
  const snapshot = live;
  const rows: Row[] = [];
  // Optimistic drafts first — they own the top of the Local lane until their real worktree lands.
  const optBranches = new Set<string>();
  for (const o of optimistic) {
    optBranches.add(`${o.repo}::${o.created?.branch}`);
    rows.push({
      repo: o.repo, hasRemote: repoInfo(o.repo)?.hasRemote ?? false, branch: o.id,
      title: o.title, prompt: o.prompt, lane: "LOCAL", agentStatus: "running",
    });
  }
  for (const rl of snapshot) {
    const prByBranch = new Map(rl.prs.map((p) => [p.branch, p]));
    const wtByBranch = worktreesByBranch(rl.agents);
    // A merged PR stands for its branch only while nothing has happened there since; a reused
    // branch (new run, new commits, a newer open PR) shows its live row instead (mergedPrIsHistory).
    // `m.headBehindPr` rides along from `/api/prs/merged` (the server ran the git check this
    // browser can't) so a worktree merely behind the PR's last push isn't mistaken for reuse.
    const merged = newestMergedPerBranch(rl.merged).filter((m) => {
      const wt = wtByBranch.get(m.branch), openPr = prByBranch.has(m.branch);
      return !mergedPrIsHistory(m, wt || openPr ? { ...wt, openPr, headBehindPr: m.headBehindPr } : undefined);
    });
    const mergedBranches = new Set(merged.map((m) => m.branch));
    for (const branch of new Set([...prByBranch.keys(), ...wtByBranch.keys()])) {
      if (optBranches.has(`${rl.repo}::${branch}`)) continue; // its optimistic card is still standing in
      if (hiding.has(ekey(rl.repo, branch))) continue; // being closed/discarded — don't flash it back
      if (mergedBranches.has(branch)) continue; // merged PR → its Done row wins; skip the lingering worktree

      const pr = prByBranch.get(branch);
      const wt = wtByBranch.get(branch);
      const e = enrichOf(rl.repo, branch);
      const row: Row = {
        repo: rl.repo, hasRemote: rl.hasRemote, branch,
        title: rowTitle(e.title, pr?.title, branch),
        prTitle: pr?.title,
        prompt: e.prompt ?? "",
        worktreePath: wt?.worktreePath, agentStatus: wt?.agentStatus, agentError: wt?.agentError, agentNote: wt?.agentNote,
        agentResult: wt?.agentResult, agentOutcome: wt?.agentOutcome, agentMeta: wt?.agentMeta, agentCheck: wt?.agentCheck, queued: wt?.queued, agentStartedAt: wt?.agentStartedAt,
        agentProvider: e.agentProvider ?? wt?.agentProvider,
        preferredProvider: e.preferredProvider,
        preferredModel: e.preferredModel,
        sessionId: e.sessionId ?? wt?.sessionId, // prefer the persisted id (survives restarts)
        transcript: e.transcript,
        mergeClean: wt?.mergeClean, remote: wt?.remote, instance: wt?.instance, promoted: e.promoted,
        prNumber: pr?.number, prBase: pr?.base, prAdditions: pr?.additions, prDeletions: pr?.deletions,
        prUrl: pr?.url, previewUrl: pr?.previewUrl, hasPreviewLabel: pr?.hasPreviewLabel, isDraft: pr?.isDraft,
        ciStatus: pr?.ciStatus, reviewStatus: pr?.reviewStatus, mergeable: pr?.mergeable, autoMergeEnabled: pr?.autoMergeEnabled, autoMergeMethod: pr?.autoMergeMethod,
        prStaleAt: pr?.staleAt,
        following: e.following, followUps: e.followUps, orchestrated: e.orchestrated, orchStatus: e.orchStatus, grantScope: e.grantScope, upkeep: e.upkeep, previewInstance: e.previewInstance, mergeWhenGreen: e.mergeWhenGreen, verified: e.verified ?? undefined, hiddenUntil: e.hiddenUntil,
        failingChecks: pr?.failingChecks, prHead: pr?.head, cleanupBlocked: e.cleanupBlocked ?? undefined, browserKilled: e.browserKilled ?? undefined, feedback: pr?.feedback,
        slackNotifiedAt: e.slackNotifiedAt, slackLastBumpedAt: e.slackLastBumpedAt,
        lane: "DRAFT",
      };
      row.lane = laneFor(row, pr);
      rows.push(row);
    }
    for (const m of merged) {
      rows.push({
        repo: rl.repo, hasRemote: rl.hasRemote, branch: m.branch, title: rowTitle(enrichOf(rl.repo, m.branch).title, m.title, m.branch), prTitle: m.title, prompt: "",
        lane: "DONE", prNumber: m.number, prUrl: m.url, mergedAt: m.mergedAt,
      });
    }
  }
  return rows;
}

// ---- actions (scoped by each row's repo) ----
// Optimistic: paint the Local card + Undo affordance immediately, then create the worktree and launch
// the agent in the background. Returns the draft synchronously so the caller can wire up Undo without
// waiting on the server. If Undo fires before the worktree exists, we tear it down once it lands.
/** `chat`: the first message is a conversation (chatPrompt), not a work order (launchPrompt) — the
 *  "New chat" path. Same optimistic card + background worktree; `onCreated` fires with the branch
 *  once it exists so the caller can open its terminal. */
export function createWorkstream(repo: string, prompt: string, images: File[] = [], model: string = defaultModelFor(repo), opts: { chat?: boolean; onCreated?: (branch: string) => void; instance?: string } = {}): OptimisticDraft {
  const draft: OptimisticDraft = { id: `opt-${optSeq++}`, repo, prompt, title: titleFromPrompt(prompt) };
  optimistic = [...optimistic, draft];
  notify();
  if (model === AUTO_MODEL && !opts.chat) { void createViaOrchestrator(draft, images, opts); return draft; }
  // Placement travels with the first two calls (create, then launch); after that the bridge finds
  // the worktree's home in the inventory and routes every action there on its own.
  const instance = opts.instance && opts.instance !== defaultInstanceFor(repo) ? opts.instance : undefined;
  if (model === AUTO_MODEL) model = defaultModelFor(repo); // a chat is a conversation with a model you chose, not a task to triage
  const provider = providerOfModel(model) ?? "claude";
  void (async () => {
    try {
      const [paths, created] = await Promise.all([
        images.length ? api.uploadAttachments(images) : Promise.resolve([]),
        api.createWorktree(repo, prompt, provider, instance),
      ]);
      const { branch, worktreePath, title } = created; // selected provider derives the title
      draft.created = { branch, worktreePath };
      patchEnrich(repo, branch, { prompt, title, agentProvider: provider, preferredModel: model, createdAt: now() });
      opts.onCreated?.(branch);
      if (draft.cancelled) { // Undo pressed while creating — discard the worktree we just made.
        await api.discardWorktree(repo, worktreePath, branch, true).catch(() => {});
        deleteEnrich(repo, branch);
      } else {
        const promptText = textOrPlaceholder(prompt, paths.length > 0);
        const first = opts.chat ? chatPrompt(promptText) : launchPrompt({ title, branch, prompt: promptText }, baseBranch(repo));
        void api.runAgent(worktreePath, withAttachments(first, paths), provider, { branch, action: opts.chat ? "followup" : "launch", instruction: prompt, model, instance: created.instance ?? instance })
          .then((receipt) => patchEnrich(repo, branch, { agentProvider: provider, sessionId: receipt.sessionId }))
          .catch(() => {});
      }
    } finally {
      await refresh();                                       // pull the real worktree into `live`…
      optimistic = optimistic.filter((o) => o.id !== draft.id); // …then drop the stand-in
      notify();
    }
  })();
  return draft;
}

// How long the optimistic card waits for the orchestrator to spawn the workstream before giving up
// on matching it (the card then simply appears from the poll like any other).
const ORCHESTRATOR_SPAWN_WAIT_MS = 3 * 60_000;
export const spawnPoll = { ms: 3000 }; // mutable so a test needn't wait three seconds per tick
/** A New draft left to the orchestrator: the prompt goes to it as a `[new draft]` message and it
 *  writes the brief, picks the model and spawns — so the card is still painted at once here, and
 *  stands in until a worktree this repo didn't have before shows up in the poll.
 *  ponytail: "the first new branch in this repo" is the match; a worker the orchestrator spawned
 *  for something else in the same minute would be taken for it. Tag the spawn if that bites. */
async function createViaOrchestrator(draft: OptimisticDraft, images: File[], opts: { onCreated?: (branch: string) => void; instance?: string }) {
  const before = new Set(live.find((r) => r.repo === draft.repo)?.agents.map((a) => a.branch));
  // After an Undo, keep watching for the spawn it was for (so it can be torn down), but not forever.
  let undoneAt: number | undefined;
  const cancelledUntil = () => (undoneAt ??= Date.now()) + 60_000;
  try {
    // Through the outbox: the orchestrator's panel shows the [new draft] message at once, like any ask.
    await sendToOrchestrator(newDraftMessage(draft.repo, draft.prompt, opts.instance !== defaultInstanceFor(draft.repo) ? opts.instance : undefined), images);
    const deadline = Date.now() + ORCHESTRATOR_SPAWN_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, spawnPoll.ms));
      if (draft.cancelled && Date.now() > cancelledUntil()) break; // undone, and its spawn never showed
      await refresh();
      const fresh = live.find((r) => r.repo === draft.repo)?.agents.find((a) => !before.has(a.branch));
      if (!fresh) continue;
      draft.created = { branch: fresh.branch, worktreePath: fresh.worktreePath };
      opts.onCreated?.(fresh.branch);
      break;
    }
    // Undo pressed while the orchestrator was still at it: the workstream it made is torn down.
    if (draft.cancelled && draft.created) await discardDraft({ repo: draft.repo, branch: draft.created.branch, worktreePath: draft.created.worktreePath } as Row);
  } finally {
    optimistic = optimistic.filter((o) => o.id !== draft.id);
    notify();
  }
}

/** Undo a just-created draft: kill the run + remove the worktree/branch if it exists yet, else flag
 *  it so createWorkstream discards it the moment the worktree lands. */
export async function undoDraft(draft: OptimisticDraft) {
  draft.cancelled = true;
  optimistic = optimistic.filter((o) => o.id !== draft.id);
  notify();
  if (draft.created) await discardDraft({ repo: draft.repo, branch: draft.created.branch, worktreePath: draft.created.worktreePath } as Row);
}

/** The agent a card will use for its next action: the user's pin (when that provider is installed),
 *  else the provider that last ran, else Claude. Read by every agent action AND Follow autopilot, so
 *  one pinned choice drives Follow up / Fix CI / Resolve conflicts / Address review consistently. */
export function providerFor(row: Row): AgentProvider {
  const pinned = providerOfModel(row.preferredModel) ?? row.preferredProvider;
  if (pinned && agentProviders().includes(pinned)) return pinned;
  return row.agentProvider ?? "claude";
}

/** What an unpinned card runs on: the repo's configured default, else Fable 5.1. */
export const defaultModelFor = (repo: string): string => repoInfo(repo)?.defaultModel ?? defaultModelOf("claude");

/** The model a card's next run uses — the pin, else the repo default (or the last-run provider's
 *  first catalog model when that isn't Claude). This is what the picker shows. */
export function modelFor(row: Row): string {
  if (row.preferredModel && agentProviders().includes(providerOfModel(row.preferredModel) ?? "claude")) return row.preferredModel;
  const provider = providerFor(row);
  return provider === "claude" ? defaultModelFor(row.repo) : defaultModelOf(provider);
}

/** Pin the card to a model (persisted per branch); the model implies the agent. A pin whose CLI
 *  differs from the one that last ran makes the next action hand off through launchOnRow's portable
 *  transcript — so switching agents mid-workstream stays lossless; the worktree/git remain the truth. */
export function setCardModel(row: Row, model: string) {
  patchEnrich(row.repo, row.branch, { preferredModel: model, preferredProvider: providerOfModel(model) ?? "claude" });
}


/** Ask the pinned provider to name this card (2–5 words) from its prompt, or — for a PR opened outside
 *  Orca — its title + body. Used by the Rename dialog's "Suggest" button; the name stays editable. */
export const suggestTitle = (row: Row): Promise<string> =>
  api.suggestTitle(row.repo, { provider: providerFor(row), prompt: row.prompt || undefined, pr: row.prNumber, branch: row.branch, worktreePath: row.worktreePath }).then((r) => r.title);

/** Rename a card. For a PR the card's title comes from GitHub, so this edits the PR title there; the
 *  name is always recorded in enrichment too (shown for pre-PR locals). refresh() pulls the fresh PR
 *  so the new title lands promptly rather than after the next poll. */
export async function rename(row: Row, title: string): Promise<void> {
  await api.rename(row.repo, { branch: row.branch, title, pr: row.prNumber });
  patchEnrich(row.repo, row.branch, { title });
  await refresh();
}

/** How to (re)enter the pinned agent's CLI for a card. Honours the pin, and never hands one provider's
 *  session id to another. Three outcomes: a known session id → resume it; no id but the pinned agent
 *  HAS run in this worktree → continue its latest; `fresh` → the pinned agent has never run here (e.g.
 *  right after switching the pin), so start a new session rather than emit a `--continue` that errors
 *  with "no conversation to continue". Used by Copy CLI and Promote's PR-description writer. */
export function resumeTarget(row: Row): { provider: AgentProvider; sessionId?: string; fresh: boolean } {
  const provider = providerFor(row);
  // The active session pointer belongs to whoever ran last; an id stored with no provider is Claude's.
  const sessionOwner = row.agentProvider ?? "claude";
  const activeId = provider === sessionOwner ? row.sessionId : undefined;
  // Else fall back to the newest transcript turn recorded under this provider (a session that ran
  // earlier, before switching the pin away and back).
  const turnId = (row.transcript ?? []).filter((t) => t.provider === provider).at(-1)?.sessionId;
  const sessionId = activeId ?? turnId;
  if (sessionId) return { provider, sessionId, fresh: false };
  // No id. Only `--continue` if this provider genuinely ran here (strict — an undefined agentProvider
  // means nothing ran, so an adopted PR / just-switched pin gets a fresh session, not a failing continue).
  const ranHere = row.agentProvider === provider || (row.transcript ?? []).some((t) => t.provider === provider);
  return { provider, fresh: !ranHere };
}

// Opening instruction for a handed-off interactive session: orient from the transcript + live worktree
// without doing work, then wait — so you carry on prompting the new model in-context.
const HANDOFF_SEED_INSTRUCTION =
  "Get up to speed from the transcript above and the current worktree (files, git status, recent commits, test results). Then wait for my next instruction — don't make changes yet.";

/** Resolve everything attachCommand needs to (re)enter this row's pinned agent: its worktree (adopted
 *  if missing), the native-resume target, and — when the pinned agent has never run here but there IS
 *  prior context (a model switch / handoff) — a seed file written from the portable transcript, so a
 *  NEW session is primed with it and a maxed-out/previous model is never resumed. Shared by Copy CLI
 *  and Open terminal so the two lanes launch identically. */
async function resolveAttach(row: Row): Promise<{ worktreePath: string; provider: AgentProvider; sessionId?: string; fresh: boolean; seedFile?: string }> {
  const worktreePath = row.worktreePath ?? (await ensureWorktree(row));
  const target = resumeTarget(row);
  const e = enrichOf(row.repo, row.branch);
  const transcript = e.transcript ?? row.transcript ?? [];
  let seedFile: string | undefined;
  if (target.fresh && transcript.length) {
    const from = e.agentProvider ?? row.agentProvider;
    const seed = handoffPrompt(transcript, HANDOFF_SEED_INSTRUCTION, from, target.provider);
    seedFile = (await api.handoff(row.repo, row.branch, seed)).path;
  }
  return { worktreePath, ...target, seedFile };
}

/** The terminal command to (re)enter this workstream's pinned agent, for Copy CLI. */
export async function cliCommand(row: Row): Promise<string> {
  return attachCommand(await resolveAttach(row));
}


export function rerunAgent(row: Row) {
  if (!row.worktreePath) return Promise.resolve();
  const latest = row.agentOutcome ?? row.transcript?.at(-1)?.structured;
  return launchOnRow(row, row.worktreePath, rerunFailedPrompt({ original: row.prompt, error: row.agentError, outcome: latest }), providerFor(row), { action: "rerun", instruction: "Retry the failed run" }).then(refresh);
}

export async function promote(row: Row, opts?: { draft?: boolean; labels?: string[] }) {
  if (!row.worktreePath) return;
  if (row.hasRemote) {
    const outcome = row.agentOutcome ?? row.transcript?.slice().reverse().find((turn) => turn.structured)?.structured;
    const { provider, sessionId } = resumeTarget(row); // PR body written by the pinned agent
    await api.promote(row.repo, {
      worktreePath: row.worktreePath, branch: row.branch, title: row.title,
      provider, task: row.prompt, sessionId, outcome,
      draft: opts?.draft, labels: opts?.labels,
    });
  } else {
    patchEnrich(row.repo, row.branch, { promoted: true }); // local repos have no PR — just mark ready
  }
  await refresh();
}

/** Move a row's worktree to another instance. The card re-appears there on the next poll. */
export async function moveWorkstream(row: Row, to: string): Promise<void> {
  await api.moveWorkstream(row.repo, row.branch, to);
  await refresh();
}

/** Ensure a local worktree exists for a row (adopts the branch if needed). Returns its path. */
export async function ensureWorktree(row: Row, instance?: string): Promise<string> {
  // The row's own worktree serves when it is on the instance asked for (or none was asked for).
  if (row.worktreePath && (!instance || (row.instance ?? thisInstance()) === instance)) return row.worktreePath;
  const { worktreePath } = await api.adopt(row.repo, row.branch, instance);
  patchEnrich(row.repo, row.branch, { title: row.title });
  return worktreePath;
}

// Where each preview (by its key) was placed, so status and stop reach the same instance — a branch
// checked out on both instances makes the key alone ambiguous. The SERVER records it (enrichment's
// `previewInstance`, written by the bridge that starts it), so a refreshed page or another device
// finds it; this map only covers the moment between a click and the next hydrate.
const previewPlacement = new Map<string, string | undefined>();
const placementOf = (key: string): string | undefined =>
  Object.values(enrichMap).find((e) => e.previewInstance?.key === key)?.previewInstance?.instance ?? previewPlacement.get(key);
/** The key a card's preview is polled under: the recorded placement's (possibly another instance's
 *  checkout), else the card's own worktree. */
export const previewKeyOf = (row: Row): string | undefined => row.previewInstance?.key ?? row.worktreePath;

/** Check out the branch locally (if needed) and spin up its preview services. Returns the preview
 *  key (the worktree path) so the caller can poll/stop it. */
export async function testLocally(row: Row, instance?: string): Promise<{ key: string; svcs: PreviewSvc[] }> {
  // Where the preview runs is YOUR choice, independent of where the session lives: a laptop short
  // on CPU can run it on the box and open it over the tailnet. Default: the session's own instance.
  const where = instance ?? row.instance ?? thisInstance();
  const worktreePath = await ensureWorktree(row, where);
  previewPlacement.set(worktreePath, where);
  return { key: worktreePath, svcs: await api.preview(row.repo, worktreePath, worktreePath, where, row.branch) };
}

// ---- master previews ("test master": preview a repo's base branch itself) ----
// The whole lifecycle lives HERE, as module state, not in the popover's components. The popover
// unmounts its rows every time it closes, so any state held there is lost mid-spin-up — which is
// why the preview "reset" on click-off. Keeping it in the store (polled at module level, read via
// useSyncExternalStore) means the detached preview keeps running AND the UI reconnects to it, and
// lets the always-mounted menu trigger reflect a spinner/badge without the popover being open.
export type MasterPreview = { key?: string; svcs: PreviewSvc[]; busy: boolean; error: string | null };
const EMPTY_MASTER: MasterPreview = { svcs: [], busy: false, error: null };
const masters = new Map<string, MasterPreview>();
const masterTimers = new Map<string, () => void>(); // repo → stop its poll

export const useMaster = (repo: string): MasterPreview =>
  useSyncExternalStore(subscribe, () => masters.get(repo) ?? EMPTY_MASTER);
/** Snapshot of every repo's master preview — for the menu trigger's aggregate spinner/badge. */
export const useMasters = (): MasterPreview[] => useSyncExternalStore(subscribe, mastersSnapshot);
let mastersCache: { key: number; value: MasterPreview[] } = { key: -1, value: [] };
function mastersSnapshot(): MasterPreview[] {
  // Stable reference between notifies (useSyncExternalStore compares with Object.is), rebuilt only
  // when `version` bumps — so the trigger re-renders on real changes, not on every poll of an unrelated row.
  if (mastersCache.key !== version) mastersCache = { key: version, value: [...masters.values()] };
  return mastersCache.value;
}

// Immutable update: replace the entry (never mutate in place) so useSyncExternalStore sees the change.
const setMaster = (repo: string, patch: Partial<MasterPreview>) => {
  masters.set(repo, { ...(masters.get(repo) ?? EMPTY_MASTER), ...patch });
  notify();
};

function pollMaster(repo: string) {
  if (masterTimers.has(repo)) return; // already polling this repo
  const tick = async () => {
    const key = masters.get(repo)?.key;
    if (!key) return;
    let svcs: PreviewSvc[];
    try { svcs = await api.previewStatus(key); } catch { return; }
    if (masters.get(repo)?.key !== key) return; // stopped/restarted while in flight
    const crashed = svcs.find((s) => !s.running);
    // A crashed service leaves its siblings running + ports held; reap the whole group and surface
    // the log, dropping back to Retry — mirrors the old per-row auto-reap.
    if (crashed) void stopMaster(repo, crashed.error ?? "a service failed to start");
    else setMaster(repo, { svcs });
  };
  masterTimers.set(repo, poll(tick, 2500));
}

/** Spin up (or restart) a preview of the repo's base branch. Sets `busy` immediately so the trigger
 *  spins the instant it's clicked, then polls in the background until stopped. */
export async function startMaster(repo: string): Promise<void> {
  setMaster(repo, { busy: true, error: null, svcs: [] });
  try {
    const { worktreePath, svcs } = await api.previewMaster(repo);
    setMaster(repo, { key: worktreePath, svcs, busy: false });
    pollMaster(repo);
  } catch (e) {
    setMaster(repo, { busy: false, svcs: [], error: e instanceof Error ? e.message : String(e) });
  }
}

/** Tear down a repo's base preview (manual Stop, or an auto-reap after a crash carries the error). */
export async function stopMaster(repo: string, error: string | null = null): Promise<void> {
  const t = masterTimers.get(repo);
  if (t) { t(); masterTimers.delete(repo); }
  const key = masters.get(repo)?.key;
  setMaster(repo, { key: undefined, svcs: [], busy: false, error });
  if (key) { try { await api.previewStop(key); } catch { /* already gone */ } }
}

/** Launch a follow-up agent run in the PR's worktree (adopting one if needed), resuming its session. */
/** Cap on the per-branch follow-up history — enough to walk with ↑, small enough to stay tiny. */
const FOLLOWUP_HISTORY = 25;

export async function followUp(
  row: Row,
  instruction: string,
  images: File[] = [],
  options: { provider?: AgentProvider } = {},
) {
  // Record the SENT prompt in enrichment first thing — before the upload/adopt/launch, any of which
  // can throw (a failed worktree adopt, a claude launch error) or "succeed" only to have the headless
  // run error moments later. Kept until the branch is merged/discarded (deleteEnrich wipes the key),
  // so a follow-up is never lost to a downstream failure, and ↑ in the composer can resend it.
  const prev = enrichOf(row.repo, row.branch).followUps ?? [];
  const followUps = prev.at(-1) === instruction ? prev : [...prev, instruction].slice(-FOLLOWUP_HISTORY);
  patchEnrich(row.repo, row.branch, { followUps });
  const paths = images.length ? await api.uploadAttachments(images) : [];
  const wt = await ensureWorktree(row);
  // The bridge QUEUES this if a run is already in flight (rather than the 409 it used to answer with)
  // and sends it when that run finishes — so the composer's invitation to "queue the next
  // instruction" is now true.
  // chatPrompt, not followUpPrompt: a message typed in the chat is a conversation. Board actions
  // (Fix CI, Resolve conflicts, Follow up) still issue a work order.
  // If a run is in flight the bridge queues `instruction` as typed (see /api/agent) and rebuilds the
  // prompt — with its own mergeWhenGreen note — at dispatch time, so this flag only matters here.
  await launchOnRow(row, wt, withAttachments(chatPrompt(textOrPlaceholder(instruction, paths.length > 0), { mergeWhenGreen: Boolean(row.mergeWhenGreen), prNumber: row.prNumber }), paths), options.provider ?? providerFor(row), { action: "followup", attachments: paths, instruction });
  // Not awaited: the chat drops its "sending…" bubble when this resolves, and re-reads its own turns
  // and queue for that. Waiting on the whole board (every repo's agents, PRs and merged history)
  // kept a message the bridge had already queued in "sending…" for seconds.
  void refresh();
}

/** Continue natively when possible; otherwise create a target-provider session with portable history
 *  (the rung is `continuation`'s call — shared with the bridge's own verbs). */
async function launchOnRow(row: Row, worktree: string, prompt: string, provider: AgentProvider, ledger: { action?: string; evidenceChars?: number; attachments?: string[]; instruction?: string } = {}) {
  const current = enrichOf(row.repo, row.branch);
  const next = continuation({
    provider, from: current.agentProvider ?? row.agentProvider, sessionId: current.sessionId ?? row.sessionId,
    contextPct: row.agentMeta?.contextPct, transcript: current.transcript ?? row.transcript ?? [],
  });
  const receipt = await api.agent(row.repo, worktree, prompt, {
    worktree,
    provider,
    branch: row.branch,
    action: ledger.action,
    evidenceChars: ledger.evidenceChars,
    // Carried so the bridge can queue this verbatim if a run is already in flight.
    attachments: ledger.attachments,
    instruction: ledger.instruction,
    model: modelFor(row),
    ...next,
  });
  // Queued rather than launched: nothing started, so the session pointer must not move. No toast —
  // the row/chat's own queued indicator (queued messages count/chip) already shows this; this is the
  // expected outcome of a double-click or an action landing mid-turn, not a failure.
  if ("status" in receipt && receipt.status === "queued") {
    return receipt;
  }
  // Switch the active native-session pointer immediately. Its new id arrives on the next poll.
  patchEnrich(row.repo, row.branch, { agentProvider: provider, sessionId: receipt.sessionId });
  return receipt;
}

export async function markReady(row: Row) {
  if (!row.prNumber) return;
  await api.markReady(row.repo, row.prNumber);
  await refresh();
}

export async function convertToDraft(row: Row) {
  if (!row.prNumber) return;
  await api.convertToDraft(row.repo, row.prNumber);
  await refresh();
}

/** Ask GitHub to squash-merge this PR automatically once its checks + reviews pass. */
export async function autoMerge(row: Row) {
  if (!row.prNumber) return;
  await api.autoMerge(row.repo, row.prNumber);
  await refresh();
}

/** Orca's own merge queue (server/mergeQueue.ts): squash-merged once green and clean, under the
 *  repo's mergePolicy — which refuses, with its reason, a PR it keeps for a person. */
export async function mergeWhenGreen(row: Row) {
  if (!row.prNumber) return;
  await api.mergeWhenGreen(row.repo, row.prNumber, row.branch);
  await refresh();
}

/** Set or clear the user's Verified marker: "I tested this PR at its current head". Only a marker on
 *  the board — it merges nothing and posts nothing to GitHub. */
export function setVerified(row: Row, on: boolean) {
  if (!row.prNumber) return;
  patchEnrich(row.repo, row.branch, { verified: on ? verifiedMark("user", row.prHead, row.prNumber, now()) : undefined });
}

/** Hide a card until `until` (ms), archive it (HIDDEN_FOREVER) or show it again (null). The mirror
 *  changes at once; the column is written by its own route (`hiddenUntil` is not a blob field). A
 *  failed write puts the old value back (unless a later change replaced it) and rethrows for the toast. */
export async function setHidden(row: Pick<Row, "repo" | "branch">, until: number | null) {
  const k = ekey(row.repo, row.branch);
  const before = enrichMap[k]?.hiddenUntil;
  const fields: Enrichment = { hiddenUntil: until ?? undefined };
  enrichMap = { ...enrichMap, [k]: { ...enrichMap[k], ...fields } };
  const inFlight = { ...pendingWrites.get(k), ...fields };
  pendingWrites.set(k, inFlight); // a poll that started before the write must not flash it back
  notify();
  try { await api.hideWorkstream(row.repo, row.branch, until); }
  catch (e) {
    if (pendingWrites.get(k) === inFlight) { enrichMap = { ...enrichMap, [k]: { ...enrichMap[k], hiddenUntil: before } }; notify(); }
    throw e;
  }
  finally { if (pendingWrites.get(k) === inFlight) pendingWrites.delete(k); }
}

/** Turns auto-merge back off — GitHub's own, or Orca's merge-when-green queue mark left by the
 *  Enable-auto-merge fallback (the repo disallowed GitHub's), whichever is actually active. */
export async function disableAutoMerge(row: Row) {
  if (!row.prNumber) return;
  if (row.mergeWhenGreen && !row.autoMergeEnabled) await api.cancelMergeWhenGreen(row.repo, row.prNumber, row.branch);
  else await api.disableAutoMerge(row.repo, row.prNumber);
  await refresh();
}

export async function merge(row: Row) {
  if (row.prNumber) await api.merge(row.repo, row.prNumber, row.worktreePath);
  else await api.mergeLocal(row.repo, row.branch, row.worktreePath);
  deleteEnrich(row.repo, row.branch); // the branch is done — drop its enrichment (Done cards render from gh data, not enrichment)
  await refresh();
}

/** Close a PR without merging and clean up its worktree + local branch + enrichment. */
export async function closePr(row: Row) {
  if (!row.prNumber) return;
  // The card leaves at once, and every task that lists the PR shows it closed; a failure undoes both.
  await whilePrCloses(row.repo, row.prNumber, () => withHidden(row.repo, row.branch, async () => {
    await api.closePr(row.repo, row.prNumber!, row.worktreePath, row.branch);
    deleteEnrich(row.repo, row.branch);
    await refresh();
  }));
}

export async function sendSlack(row: Row, kind: "notify" | "bump") {
  const ws = { title: row.title, prNumber: row.prNumber ?? 0, prUrl: row.prUrl, previewUrl: row.previewUrl };
  // One path for every provider: post the message VERBATIM from your identity via chat.postMessage
  // (server-side). On failure, copy the message so it isn't lost, then rethrow so the UI shows the
  // error — a post that didn't land must never be stamped as notified.
  try {
    await api.slack(row.repo, slackApiText(ws, kind));
  } catch (e) {
    try { await writeSlackClipboard(row, kind); } catch { /* clipboard unavailable — the error below is still surfaced */ }
    throw e instanceof Error ? e : new Error(String(e));
  }
  patchEnrich(row.repo, row.branch, kind === "notify" ? { slackNotifiedAt: now() } : { slackLastBumpedAt: now() });
}

/** Copy the Slack message to the clipboard: the message Send message posts, as Slack pastes it.
 *  Prefer a rich write (text/html) so Slack pastes a real hyperlink; fall back to plain text on
 *  browsers without ClipboardItem. Throws when the clipboard refuses the write. */
export async function writeSlackClipboard(row: Row, kind: "notify" | "bump" = "notify"): Promise<void> {
  const { text, html } = slackClipboard({ title: row.title, prNumber: row.prNumber ?? 0, prUrl: row.prUrl, previewUrl: row.previewUrl }, kind);
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([text], { type: "text/plain" }),
    })]);
  } else {
    await navigator.clipboard.writeText(text);
  }
}

/** Stop the row's running agent: the worktree, its commits and the session stay (/api/agent/stop,
 *  the chat's Stop), so the next message resumes the same conversation. */
export async function stopAgent(row: Row) {
  if (!row.worktreePath) return;
  await api.stopAgent(row.worktreePath);
  await refresh();
}

/** Orca's own merge of the base, before any agent: true when it left no conflict (a clean merge, or a
 *  changelog-only one it unioned and pushed). A failure to ask is "no" — the agent then does it. */
async function settledWithoutAgent(row: Row): Promise<boolean> {
  const r = await api.settleConflict(row.repo, row.branch).catch(() => undefined);
  // A local, self-hiding notification (the one toast stack, #164) — news, not a problem.
  if (r?.outcome === "resolved") notifyLocal({ kind: "finished", repo: row.repo, branch: row.branch, title: row.title ?? row.branch, label: "Changelog conflict resolved", body: `Merged ${baseBranch(row.repo)}, kept both sides' entries in ${r.files.join(", ")} and pushed — no agent needed for it.` });
  return mergeSettled(r?.outcome);
}

export async function resolveConflicts(row: Row) {
  const wt = await ensureWorktree(row); // spin up a worktree for the PR if there isn't one yet
  if (await settledWithoutAgent(row)) { await refresh(); return; }
  await launchOnRow(row, wt, resolveConflictsPrompt({ branch: row.branch }, baseBranch(row.repo)), providerFor(row), { action: "conflict", instruction: `Resolve merge conflicts with ${baseBranch(row.repo)}` });
  await refresh();
}

export async function addPreviewLabel(row: Row) {
  if (!row.prNumber) return;
  await api.addPreviewLabel(row.repo, row.prNumber);
  await refresh(); // pulls the label onto the row at once, so it reads "Deploying preview" without waiting for the next poll
}

/** THE agent action for a PR: one run that resolves conflicts, fixes CI and addresses the review —
 *  whichever of those apply — so nobody has to triage which button a blocked PR needs. Evidence is
 *  fetched immediately before launch: CI logs when CI is failing, unresolved inline threads, and every
 *  conversation comment since the last hand-over (no filtering; the agent decides what needs a
 *  response). Manual runs include all current threads; Follow sends only newly actionable ones and
 *  records the hand-over (thread ids, comment cursor) only after launch acceptance. */
export async function addressPr(row: Row, manual = true) {
  const wt = await ensureWorktree(row); // spin up a worktree for the PR if there isn't one yet
  const enrichment = enrichOf(row.repo, row.branch);
  const blocked = row.mergeable === "CONFLICTING" || row.mergeClean === "conflict";
  const settled = blocked && await settledWithoutAgent(row);
  const conflicting = blocked && !settled;
  const ciFailing = row.ciStatus === "failing";
  const [details, collected, comments] = await Promise.all([
    ciFailing && row.prNumber ? api.ciEvidence(row.repo, row.prNumber).catch(() => []) : Promise.resolve([]),
    row.prNumber ? api.reviewEvidence(row.repo, row.prNumber).catch(() => undefined) : Promise.resolve(undefined),
    row.prNumber ? api.prComments(row.repo, row.prNumber, enrichment.commentsSeenAt).catch(() => [] as ConversationComment[]) : Promise.resolve([] as ConversationComment[]),
  ]);
  const handed = new Set(enrichment.handedReviewThreadIds ?? []);
  const threads = collected?.filter((thread) => manual || !handed.has(thread.id));
  // Follow only: no blocker, every unresolved thread already handed over, and nobody said anything new.
  if (!manual && !conflicting && !ciFailing && collected?.length && !threads?.length && !comments.length) return;
  const marked = (threads ?? []).map((thread) => ({ ...thread, alreadyHanded: handed.has(thread.id) }));
  const seenAt = new Date().toISOString();
  const evidenceChars = JSON.stringify(details).length + JSON.stringify(marked).length + JSON.stringify(comments).length;
  const ci = ciFailing ? { failingChecks: row.failingChecks, details } : undefined;
  // The conflict was all Orca's to settle and nothing else is outstanding: no run.
  if (settled && !addressNeedsAgent({ conflicting, ci, feedback: row.feedback, threads: marked, comments })) { await refresh(); return; }
  await launchOnRow(
    row, wt,
    addressPrPrompt({ prNumber: row.prNumber ?? 0, branch: row.branch }, {
      base: baseBranch(row.repo), conflicting, ci,
      feedback: row.feedback, threads: marked, followed: !manual, comments,
    }),
    providerFor(row),
    { action: "address", evidenceChars, instruction: "Address the PR: conflicts, CI, review" },
  );
  const fields: Enrichment = {};
  if (threads?.length) fields.handedReviewThreadIds = [...new Set([...handed, ...threads.map((thread) => thread.id)])].slice(-100);
  if (comments.length) fields.commentsSeenAt = seenAt; // recorded only after launch acceptance, like the thread ids
  if (Object.keys(fields).length) patchEnrich(row.repo, row.branch, fields);
  await refresh();
}

/** Stop a preview on the instance that runs it: `instance` when the caller knows it (the running-
 *  previews menu lists it), else its recorded placement. */
export const stopPreview = (key: string, instance?: string) => {
  const where = instance ?? placementOf(key);
  previewPlacement.delete(key);
  return api.previewStop(key, where);
};
export const previewStatus = (key: string) => api.previewStatus(key, placementOf(key));
export const summary = (repo: string, worktreePath: string, base?: string) => api.summary(repo, worktreePath, base);

export async function discardDraft(row: Row) {
  if (!row.worktreePath) return;
  await withHidden(row.repo, row.branch, async () => {
    await api.previewStop(row.worktreePath!).catch(() => {});
    // Only delete the branch for pre-PR locals; never delete a branch that has an open PR.
    await api.discardWorktree(row.repo, row.worktreePath!, row.branch, !row.prNumber);
    deleteEnrich(row.repo, row.branch);
    await refresh();
  });
}
