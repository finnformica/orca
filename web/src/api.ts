import type { LaunchReceipt, RunMeta } from "../../server/agent";
import type { RepoFeatures } from "../../server/config";
import type { ChangeSummary } from "../../server/git";
import type { LiveAnswer } from "../../server/liveMetrics";
export type { LiveAnswer, LiveSample } from "../../server/liveMetrics";
import type { GithubLimits } from "../../shared/githubLimits";
import type { CiFailureEvidence, ConversationComment, MergedPr, PrDetail, PrSummary, ReviewSignal, ReviewThreadEvidence } from "../../server/gh";
import type { Usage } from "../../server/usage";
import type { PackView, WirePack } from "../../server/handoff";
import type { ActivityRow as MemoryActivityRow, LinkedMemory } from "../../server/memory";
import type { ScheduledWake } from "../../server/scheduledWake";
import type { CoreSelection, Memory, MemoryRevision, ReflectionPass } from "../../shared/memory";
import type { AgentDef, AgentTools } from "../../shared/agents";
import type { TaskAgentTurns, TaskKind, TaskView } from "../../shared/tasks";
import type { TaskDecision } from "../../shared/taskDecisions";
import { rememberAgentNames } from "../../shared/rooms";
import type { AgentOutcome, AgentProvider, AgentStep, AgentTurn, TurnCheck } from "../../shared/agent";
import type { Notification } from "../../shared/notifications";
import type { RoomEntry } from "../../shared/rooms";
import type { Conversation, InboxFacets, InboxRow, Notice, ThreadActions, ThreadItem, ThreadLinkRecord } from "../../shared/inbox";

export type InboxPage = { rows: InboxRow[]; facets: InboxFacets; older: string | null; dbUnavailable?: boolean };
export type InboxQuery = { before?: string; source?: string; person?: string; unread?: boolean; muted?: boolean };
export type InboxThread = ThreadActions & { conversation: Conversation; items: ThreadItem[]; workstream?: { repo: string; branch: string } };
import type { BridgeInfo, MechanicalMerge, MergePolicy, SyncResult, TurnShots } from "./workstream";

/** One part of a repo's board: the per-repo route's answer, or why it failed (`GET /api/board`). */
export type BoardPart<T> = { ok: true; v: T } | { ok: false; error: string };
export type BoardRepo = {
  agents: BoardPart<LiveAgent[]>; prs: BoardPart<PrSummary[]>; enrichment: BoardPart<Record<string, Record<string, unknown>>>;
  /** Only when the call asked for merged PRs. */
  merged?: BoardPart<MergedPr[]>;
};
export type Board = { repos: Record<string, BoardRepo> };

export type LiveAgent = {
  branch: string;
  worktreePath: string;
  /** The worktree's HEAD sha. */
  head?: string;
  agentStatus: "idle" | "running" | "done" | "error";
  agentError?: string;
  /** A turn held after a usage limit: "All Claude logins at their limit; resumes at …". */
  agentNote?: string;
  agentResult?: string;
  agentOutcome?: AgentOutcome;
  agentMeta?: RunMeta;
  /** Messages queued for this branch and not yet sent (the agents poll attaches it). */
  queued?: number;
  agentCheck?: TurnCheck;
  agentStartedAt?: number;
  agentFinishedAt?: number;
  agentProvider?: AgentProvider;
  agentRunId?: string;
  agentPrompt?: string;
  sessionId?: string;
  mergeClean?: "clean" | "conflict";
  // Reported by ANOTHER instance (see /api/agents): the worktree is on that machine, so anything
  // naming a local path — Copy CLI, the worktree path itself — doesn't apply here.
  remote?: boolean;
  instance?: string;
};

import { MERGED_WEEK_MS, asTurnPage } from "./workstream";
import type { FeatureState, ServerFeature } from "../../shared/serverKeys";
import { trackedFetch as get } from "./lib/refresh";
import { apiFetch, apiUrl } from "./lib/server";

/** `serverKeys` on /api/config: per server-key feature, whether the answering bridge's environment
 *  has its variables (shared/serverKeys.ts). Names only, never a value. */
export type ServerKeysState = Partial<Record<ServerFeature, FeatureState>>;

/** `dbUnavailable`: the bridge answered without the database — the turns are what it journaled
 *  locally (server/outbox.ts), to be synced when the database is back. */
export type TurnPage = { turns: AgentTurn[]; older: string | null; dbUnavailable?: boolean };

export type QueuedMessage = {
  id: number; repo: string; branch: string; instruction: string; attachments: string[]; createdAt: number;
  /** The id of the same sender's queued message this one replaced (server/db.ts `queueMessage`). */
  replaces?: number;
};

export type InstanceHealth = {
  instance: string; hostname: string; cores: number; cpuPct: number; load1: number; load5: number;
  /** The iowait share of the same interval cpuPct covers. Absent off Linux or on the bridge's first
   *  sample after a restart. */
  iowaitPct?: number;
  memUsedGb: number; memTotalGb: number; memPressurePct?: number; memPressure?: boolean;
  disk?: { usedGb: number; totalGb: number }; uptimeS: number;
  at: number;
  /** What this machine costs per hour (config → EC2 on-demand estimate → 0).
   *  Absent from an older bridge. */
  rate?: { hourlyUsd: number; source: "config" | "estimate" | "none"; instanceType?: string; region?: string };
  /** This calendar month's (UTC) cost: the rate over the hours the samples show it up. Absent with no rate. */
  month?: { usd: number; upHours: number; since: number; unknownHours?: number; usdMax?: number; assumedHours?: number; ledgerFrom?: number | null; billingSince?: number };
  /** Absent from an older bridge. */
  runningAgents?: number;
  /** Which of deploy/harden.sh's protections the box is missing (server/protections.ts), and the
   *  newest OOM kill in its kernel log (null: none; absent: unreadable). Absent off Linux. */
  protections?: { missing: { key: string; label: string }[]; lastOomKill?: number | null; at: number };
  /** The box-wide heavy-command queue (server/heavy.ts). Absent from an older bridge. */
  heavy?: HeavyQueueView;
};
export type HeavyEntry = { id: string; kind: string; command: string; repo?: string; branch?: string; queuedAt: number; startedAt?: number; cpu?: number; memoryGb?: number };
/** `cpu`: the running commands' CPU costs against the budget. Absent from the first cut. `memory`:
 *  their memory caps (GB) against the budget; no `budget` when the box has none. Absent from older bridges. */
export type HeavyQueueView = { running: HeavyEntry[]; queued: HeavyEntry[]; limits: Record<string, number>; cpu?: { used: number; budget: number }; memory?: { used: number; budget?: number };
  /** The leak detector's newest pass: heavy processes in the agents' slice with no slot. Absent before the first pass and from older bridges. */
  unqueued?: { at: number; count: number; names: string[] } };
/** One recorded sample of an instance's vitals (instance_metric), for the chip's history graphs. */
export type MetricPoint = { at: number; cpuPct: number; load1: number; memUsedGb: number; memTotalGb: number; diskUsedGb?: number; /** Absent from a bridge older than migration 13 — unknown, not 0. */
  runningAgents?: number;
  /** Agent runs OOM-killed in their own scope since the previous sample (absent = none). */
  oomKills?: number };
export type PreviewSvc = { name: string; port: number; url: string; localUrl?: string; open: boolean; running: boolean; ready: boolean; error?: string; startedAt: number };

/** A stored secret as Settings shows it: never its value (server/db.ts SecretRow). */
export type SecretInfo = { scope: string; name: string; source?: string; keyId: string; createdAt: number; updatedAt: number; lastUsedAt?: number; public: boolean };

const post = (path: string, body: unknown) =>
  apiFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(res);

async function res(r: Response) {
  const data = await r.json();
  if (!r.ok) throw new Error(data.error ?? `${r.status}`);
  return data;
}

import type { IntegrationsOverview } from "../../shared/integrationSettings";
import type { FormView } from "../../shared/forms";
export type { IntegrationsOverview } from "../../shared/integrationSettings";

export type GithubAccount = { login: string; active: boolean; name?: string; email?: string; configured: { name?: string; email?: string }; repos: string[]; avatarUrl?: string };

export type RepoInfo = {
  name: string; baseBranch: string; slackChannel?: string; hasRemote: boolean; prLabels?: { name: string; default?: boolean }[];
  previewLabel?: string; mergePolicy?: MergePolicy;
  /** Where the check gate runs: this box (`local`) or GitHub CI (`github`). */
  check?: "local" | "github";
  defaultModel?: string; runsOn?: string; features?: RepoFeatures;
  /** GitHub owner from origin, when it has one. */
  owner?: string;
};
const q = (repo: string, extra = "") => `?repo=${encodeURIComponent(repo)}${extra}`;

/** One named agent's status (`GET /api/orchestrator[?agent=]`, server/orchestrator.ts AgentStatus). */
export type AgentStatus = {
  key: string; running: boolean; paused: boolean; notes: string; model: string; contextPct?: number; shell?: boolean; lastWakeUsd?: number; hint?: string; startedAt?: number; queued?: number;
  /** A wake held after a usage limit: "All Claude logins at their limit; resumes at …". */
  held?: string;
  agent?: string; displayName?: string; branch?: string; state?: "idle" | "working" | "waiting" | "blocked" | "done"; stateNote?: string;
};

export const api = {
  config: (): Promise<{ repos: RepoInfo[]; staleHours: number; agentProviders: AgentProvider[]; apiPort: number; instance?: string; instances?: string[]; instanceHourlyUsd?: Record<string, number>; terminal?: Record<string, boolean>; voice?: boolean; ui?: { showBoard: boolean }; instanceUrls?: Record<string, string>; bridge?: BridgeInfo; serverKeys?: ServerKeysState }> => get("/api/config").then(res),
  /** Settings' Machine cost: one instance's USD/hour; null clears it (back to the EC2 estimate / 0). */
  setInstanceRate: (instance: string, hourlyUsd: number | null): Promise<{ ok: true }> => post("/api/config/instance-rate", { instance, hourlyUsd }),
  setInstanceTerminal: (instance: string, on: boolean): Promise<{ ok: true }> => post("/api/config/terminal", { instance, on }),
  setShowBoard: (showBoard: boolean): Promise<{ ok: true }> => post("/api/config/ui", { showBoard }),
  setRepoCheck: (repo: string, check: "local" | "github"): Promise<{ ok: true }> => post("/api/config/repo-check", { repo, check }),
  setServerIdentity: (name: string, color: string): Promise<{ ok: true }> => post("/api/config/identity", { name, color }),
  usage: (): Promise<Usage | null> => get("/api/usage").then(res),
  /** The unified inbox (shared/inbox.ts): one window of rows, newest first, with the filter facets. */
  inbox: (q: InboxQuery = {}): Promise<InboxPage> =>
    get(`/api/inbox?${new URLSearchParams(Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, v === true ? "1" : String(v)]))}`).then(res),
  /** Reply where the event came from (the orca post path); the reply is a durable delivery. */
  /** The inbox's half of the one unread count, and the notification kinds muted there. */
  inboxUnread: (): Promise<{ others: number; mutedKinds: string[] }> => get("/api/inbox/unread").then(res),
  /** An unknown sender's messages a `notify` pairing link recorded since `since` (ms), newest first. */
  inboxNotices: (since: number): Promise<{ notices: Notice[] }> => get(`/api/inbox/notices?since=${Math.max(0, Math.floor(since))}`).then(res),
  inboxReply: (eventId: string, text: string): Promise<{ eventId: string; delivery?: number }> => post("/api/inbox/reply", { eventId, text }),
  inboxRead: (ids: string[], read = true): Promise<{ ok: true }> => post("/api/inbox/read", { ids, read }),
  inboxMute: (eventId: string, muted: boolean): Promise<{ ok: true }> => post("/api/inbox/mute", { eventId, muted }),
  /** Bind the event's conversation to a workstream: later replies there reach it. */
  inboxLink: (eventId: string, repo: string, branch: string): Promise<{ link?: ThreadLinkRecord }> => post("/api/inbox/link", { eventId, repo, branch }),
  /** One conversation across inbound and outbound (`c` is shared/inbox.ts `conversationParam`). */
  inboxThread: (c: string): Promise<InboxThread> => get(`/api/inbox/thread?c=${encodeURIComponent(c)}`).then(res),
  /** Every thread link: the source chips on workstream cards. */
  threadLinks: (): Promise<{ links: ThreadLinkRecord[] }> => get("/api/inbox/threads").then(res),
  /** The GitHub page: this host's signed-in gh accounts, the identity each commits as, the repos on each. */
  githubAccounts: (): Promise<{ accounts: GithubAccount[] }> => get("/api/github/accounts").then(res),
  /** Settings > Integrations: everything the page shows, in one read; each write is one POST. */
  integrations: (): Promise<IntegrationsOverview> => get("/api/integrations").then(res),
  integrationPost: (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => post(`/api/integrations/${path}`, body),
  // Handoff packs (server/handoff.ts) on the CURRENT server; the import goes to another server's
  // absolute URL from this browser — the boxes never call each other.
  // Forms in the chat (`orca ask-form`) and the secret store: on the orchestrator's instance.
  form: (id: string): Promise<{ form: FormView } | null> => get(`/api/orchestrator/forms/${encodeURIComponent(id)}`).then((r) => (r.status === 404 ? null : res(r))),
  submitForm: async (id: string, values: Record<string, unknown>): Promise<{ form: FormView }> => {
    const r = await apiFetch(`/api/orchestrator/forms/${encodeURIComponent(id)}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error ?? `${r.status}`), { errors: data.errors as Record<string, string> | undefined });
    return data;
  },
  cancelForm: (id: string): Promise<{ form: FormView }> => post(`/api/orchestrator/forms/${encodeURIComponent(id)}/cancel`, {}),
  saveSecret: (body: { name: string; scope?: string; value: string }): Promise<{ ref: string; created: boolean }> => post("/api/orchestrator/secrets", body),
  /** The stored secrets' names (never a value), for a picker such as the Cloudflare Connect form's. */
  secretNames: (): Promise<{ secrets: { scope: string; name: string }[] }> => get("/api/orchestrator/secrets").then(res),
  /** Settings > Secrets: every stored secret (never a value) and the key's id and source. */
  secrets: (): Promise<{ secrets: SecretInfo[]; key: { id: string; source: string } }> => get("/api/orchestrator/secrets").then(res),
  /** Mark a secret public (the reply scrub skips it) or private. */
  markSecret: (name: string, pub: boolean): Promise<{ ref: string; public: boolean }> => post("/api/orchestrator/secrets/mark", { name, public: pub }),
  /** One value for the user's eyes: Settings' Reveal (`ref`) or an `orca secret show` card (`token`).
   *  Always THIS page's own bridge, never `apiFetch`'s chosen server: the route refuses anything but a
   *  same-origin request from an Orca page (server/secretRoutes.ts). */
  revealSecret: (by: { ref: string } | { token: string }): Promise<{ ref: string; value: string }> =>
    fetch("/api/secrets/reveal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(by), cache: "no-store" }).then(res),
  /** Deletes a secret the chat composer itself stored (never one a `/secret` card chip only refers to). */
  deleteSecret: (ref: string): Promise<{ deleted: string }> => apiFetch(`/api/orchestrator/secrets?name=${encodeURIComponent(ref)}`, { method: "DELETE" }).then(res),
  // The Memory page (server/memoryRoutes.ts). `search` is the page's own query string (shared/memory.ts).
  memories: (search: string): Promise<MemoryList> => get(`/api/memory${search}`).then(res),
  memory: (id: number): Promise<MemoryDetail> => get(`/api/memory/${id}`).then(res),
  memoryActivity: (): Promise<{ revisions: MemoryActivityRow[] }> => get("/api/memory/activity").then(res),
  memoryReflections: (): Promise<{ passes: ReflectionPass[] }> => get("/api/memory/reflections").then(res),
  // No agent = the default agent (the server picks it).
  memoryCore: (agent = ""): Promise<MemoryCore> => get(`/api/memory/core${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`).then(res),
  writeMemory: (body: { owner: string; title: string; body: string; tags?: string[]; importance?: number }): Promise<{ memory: Memory }> => post("/api/memory", body),
  changeMemory: (id: number, body: Record<string, unknown> & { action: "edit" | "pin" | "unpin" | "trust" | "state" | "revert" }): Promise<{ memory: Memory }> => post(`/api/memory/${id}`, body),
  // The Tasks page (server/taskRoutes.ts). Open tasks, plus the done ones: a done task with an open PR
  // still awaits delivery, and the open list alone never shows it. Two reads, so old done tasks
  // never push an open one past the server's limit.
  tasks: async (): Promise<TaskView[]> => {
    const [open, done] = await Promise.all([get("/api/tasks").then(res), get("/api/tasks?status=done").then(res)]) as { tasks: TaskView[] }[];
    return [...open!.tasks, ...done!.tasks.filter((d) => !open!.tasks.some((t) => t.id === d.id))];
  },
  task: (id: number): Promise<{ task: TaskView }> => get(`/api/tasks/${id}`).then(res),
  /** Each linked worker's and errand's newest turns (archived ones too), for the outcome summary. */
  taskReports: (id: number): Promise<{ reports: TaskAgentTurns[] }> => get(`/api/tasks/${id}/reports`).then(res),
  createTask: (body: { title: string; text?: string; kind?: TaskKind; repo?: string }): Promise<{ task: TaskView }> => post("/api/tasks", body),
  updateTask: (id: number, body: { status?: "pending" | "in_progress" | "done"; note?: string; report?: string; noPr?: boolean; title?: string; text?: string; kind?: TaskKind; repo?: string | null }): Promise<{ task: TaskView }> =>
    post(`/api/tasks/${id}`, body),
  linkTask: (id: number, body: { agents?: string[]; prs?: string[]; remove?: boolean }): Promise<{ task: TaskView }> => post(`/api/tasks/${id}/link`, body),
  taskDecisions: (id: number): Promise<{ decisions: TaskDecision[] }> => get(`/api/tasks/${id}/decisions`).then(res),
  chooseDecision: (id: number, uid: string, option: string): Promise<{ decisions: TaskDecision[]; sent: string }> =>
    post(`/api/tasks/${id}/decisions/${encodeURIComponent(uid)}/choose`, { option }),
  handoffs: (): Promise<{ self: string; packs: PackView[] }> => get("/api/handoffs").then(res),
  /** One pack; null once it is deleted (404). */
  handoffPack: (id: string): Promise<{ self: string; pack: PackView } | null> => get(`/api/handoffs/${encodeURIComponent(id)}`).then((r) => (r.status === 404 ? null : res(r))),
  createHandoff: (body: { to: string; title: string; message?: string; repo?: string; branch?: string; chats?: number[] }): Promise<{ pack: PackView }> => post("/api/handoffs", body),
  exportHandoff: (id: string): Promise<WirePack> => apiFetch(`/api/handoffs/${encodeURIComponent(id)}/export`, { cache: "no-store" }).then(res),
  markHandoffSent: (id: string, to: string): Promise<{ ok: boolean }> => post(`/api/handoffs/${encodeURIComponent(id)}/sent`, { to }),
  handoffBadge: (): Promise<{ unsent: number }> => get("/api/handoffs/badge").then(res),
  githubLimits: (): Promise<GithubLimits> => get("/api/github/limits").then(res),
  markHandoffsSeen: (): Promise<{ ok: boolean }> => post("/api/handoffs/seen", {}),
  deleteHandoff: (id: string): Promise<{ ok: boolean }> => apiFetch(`/api/handoffs/${encodeURIComponent(id)}`, { method: "DELETE" }).then(res),
  importHandoff: (targetUrl: string, pack: WirePack): Promise<{ duplicate: boolean; files: number }> =>
    fetch(`${targetUrl}/api/handoff/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pack) }).then(res),
  setGithubAccount: (login: string, fields: { name?: string; email?: string }): Promise<{ accounts: GithubAccount[] }> => post("/api/github/accounts", { login, ...fields }),
  // Take a hydra login out of its rotation or put it back; `instance` names the host it's signed
  // in on (hydra state is per host) — the usage card's own, today.
  setProfileEnabled: (name: string, enabled: boolean, instance?: string): Promise<{ profiles: Usage["profiles"] }> =>
    post("/api/usage/profile", { name, enabled, instance }),
  // Force a token refresh for a login reporting "token stale" (`hydra refresh <name> --force`) —
  // the fix for the stale chip that would otherwise need SSH.
  refreshProfile: (name: string, instance?: string): Promise<{ profiles: Usage["profiles"] }> =>
    post("/api/usage/refresh", { name, instance }),
  // `instance` places the worktree on that instance (the bridge forwards there); the reply says where it landed.
  createWorktree: (repo: string, prompt: string, provider: AgentProvider, instance?: string): Promise<{ branch: string; worktreePath: string; title: string; instance?: string }> =>
    post("/api/workstreams", { repo, prompt, provider, instance }),
  summary: (repo: string, worktree: string, base?: string): Promise<ChangeSummary> =>
    get(`/api/summary${q(repo, `&worktree=${encodeURIComponent(worktree)}${base ? `&base=${encodeURIComponent(base)}` : ""}`)}`).then(res),
  promote: (repo: string, b: { worktreePath: string; branch: string; title: string; provider: AgentProvider; task?: string; sessionId?: string; outcome?: AgentOutcome; body?: string; draft?: boolean; labels?: string[] }): Promise<{ number: number; url: string }> =>
    post("/api/promote", { repo, ...b }),
  markReady: (repo: string, pr: number): Promise<{ ok: true }> => post("/api/prs/ready", { repo, pr }),
  /** Merge the base into the branch on its own instance; a changelog-only conflict is unioned and
   *  pushed there with no agent (server/verbs.ts `settleConflict`). */
  settleConflict: (repo: string, branch: string): Promise<{ outcome: MechanicalMerge; files: string[] }> => post("/api/conflicts/settle", { repo, branch }),
  // Rename a card: for a PR this edits the GitHub title (the card's title source); always records it in
  // enrichment. suggestTitle asks the provider to name it from the prompt (or the PR body for adopted PRs).
  suggestTitle: (repo: string, b: { provider: AgentProvider; prompt?: string; pr?: number; branch?: string; worktreePath?: string }): Promise<{ title: string }> =>
    post("/api/suggest-title", { repo, ...b }),
  rename: (repo: string, b: { branch: string; title: string; pr?: number }): Promise<{ ok: true }> =>
    post("/api/rename", { repo, ...b }),
  // If the repo disallows GitHub auto-merge (or GitHub refuses to arm it on an already-clean PR), the
  // server either queues the PR in Orca's own merge-when-green queue instead of failing (`queued:
  // true`) — the UI picks this up from the next enrichment poll (`row.mergeWhenGreen`), which already
  // reads as the purple "Auto-merge" state — or merges it directly (`merged: true`).
  autoMerge: (repo: string, pr: number): Promise<{ ok: true; queued?: boolean; merged?: boolean; text?: string }> => post("/api/prs/auto-merge", { repo, pr }),
  mergeWhenGreen: (repo: string, pr: number, branch?: string): Promise<{ text: string }> => post("/api/prs/merge-when-green", { repo, pr, branch, by: "user" }),
  cancelMergeWhenGreen: (repo: string, pr: number, branch?: string): Promise<{ text: string }> =>
    post("/api/prs/merge-when-green", { repo, pr, branch, cancel: true }),
  disableAutoMerge: (repo: string, pr: number): Promise<{ ok: true }> => post("/api/prs/disable-auto-merge", { repo, pr }),
  convertToDraft: (repo: string, pr: number): Promise<{ ok: true }> => post("/api/prs/draft", { repo, pr }),
  // `instance` adopts the branch on THAT instance (a preview can run where the session doesn't).
  adopt: (repo: string, branch: string, instance?: string): Promise<{ branch: string; worktreePath: string }> => post("/api/worktrees/adopt", { repo, branch, instance }),
  // Move a workstream's worktree to another instance; the bridge routes it to wherever it is now.
  moveWorkstream: (repo: string, branch: string, to: string): Promise<{ branch: string; worktreePath: string; instance: string }> =>
    post("/api/workstreams/move", { repo, branch, to }),
  handoff: (repo: string, branch: string, content: string): Promise<{ path: string }> => post("/api/handoff", { repo, branch, content }),
  // The durable enrichment + chat history (server/db.ts) — what localStorage used to hold.
  enrichment: (repo: string): Promise<Record<string, Record<string, unknown>>> => get(`/api/enrichment${q(repo)}`).then(res),
  patchEnrichment: (repo: string, branch: string, fields: Record<string, unknown>): Promise<{ ok: true }> =>
    post("/api/enrichment", { repo, branch, fields }),
  // Hide a card until `until` (ms; HIDDEN_FOREVER = archive), or show it again (null).
  hideWorkstream: (repo: string, branch: string, until: number | null): Promise<{ ok: true }> =>
    post("/api/workstreams/hide", { repo, branch, until }),
  importEnrichment: (entries: { repo: string; branch: string; fields: Record<string, unknown> }[]): Promise<{ imported: number }> =>
    post("/api/enrichment/import", { entries }),
  turns: (repo: string, branch: string): Promise<AgentTurn[]> =>
    get(`/api/turns${q(repo, `&branch=${encodeURIComponent(branch)}`)}`).then(res),
  /** Every screenshot the branch's turns reported, newest turn first (`workstreamShots`). */
  shots: (repo: string, branch: string): Promise<TurnShots[]> =>
    get(`/api/shots${q(repo, `&branch=${encodeURIComponent(branch)}`)}`).then(res),
  /** The chat's agent-to-agent messages, for its room tabs (shared/rooms.ts, docs/design/agent-rooms.md). */
  rooms: (repo: string, branch: string): Promise<{ entries: RoomEntry[]; dbUnavailable?: boolean }> =>
    get(`/api/rooms${q(repo, `&branch=${encodeURIComponent(branch)}`)}`).then(res),
  /** One page of a conversation: the newest `limit` turns, or the `limit` before the `before` cursor
   *  a previous page returned (`older`, null at the conversation's first turn). The chat opens on the
   *  tail and walks back as you scroll up, instead of loading hundreds of turns to show the last few. */
  turnPage: (repo: string, branch: string, opts: { limit: number; before?: string }): Promise<TurnPage> =>
    get(`/api/turns${q(repo, `&branch=${encodeURIComponent(branch)}&limit=${opts.limit}${opts.before ? `&before=${encodeURIComponent(opts.before)}` : ""}`)}`)
      .then(res).then((body) => asTurnPage<AgentTurn>(body)), // a pre-paging bridge answers with the whole array
  /** URL for the tab's ONE live feed (every chat's steps and turn events, multiplexed — see
   *  lib/events.ts). A URL, not a fetch, because EventSource opens it itself and reconnects on its own. */
  eventsUrl: (): string => apiUrl("/api/events"),
  /** Instructions typed while a run was in flight, waiting to be sent. */
  queued: (repo: string, branch: string): Promise<QueuedMessage[]> =>
    get(`/api/queued${q(repo, `&branch=${encodeURIComponent(branch)}`)}`).then(res),
  cancelQueued: (repo: string, id: number): Promise<{ ok: true }> => post("/api/queued/cancel", { repo, id }),
  /** Catch-up after a dropped stream: steps recorded since `since` for one run. */
  turnSteps: (repo: string, branch: string, runId: string, since: number): Promise<{ steps: AgentStep[]; seq: number; finished: boolean }> =>
    get(`/api/turns/steps${q(repo, `&branch=${encodeURIComponent(branch)}&runId=${encodeURIComponent(runId)}&since=${since}`)}`).then(res),
  /** Interrupt the running agent for a worktree, keeping the worktree and session (see /api/agent/stop). */
  stopAgent: (key: string): Promise<{ ok: true; runId?: string }> => post("/api/agent/stop", { key }),
  /** `/compact` in a conversation's own Claude session (a card's, or the orchestrator's under its
   *  reserved repo). 409 while the session is mid-turn. */
  compact: (repo: string, branch: string): Promise<{ runId: string }> => post("/api/compact", { repo, branch }),
  // The orchestrator: one conversation that delegates to workstreams (server/orchestrator.ts). Its
  // turns are read through the ordinary chat routes under its reserved repo/branch.
  // `agent` names a named agent (docs/design/named-agents-and-memory.md §7); none = the Chief of Staff.
  orchestrator: (agent?: string): Promise<AgentStatus> => get(`/api/orchestrator${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`).then(res),
  // Each read also teaches the chat the agents' display names (shared/rooms.ts sideLabel).
  // `defaultAgent`: the panel's main chat (an older bridge answers none: the Chief of Staff).
  orchestratorAgents: (): Promise<{ agents: AgentStatus[]; defaultAgent?: string; cleanReportsTo: string }> =>
    get("/api/orchestrator/agents").then(res).then((r: { agents: AgentStatus[]; defaultAgent?: string; cleanReportsTo: string }) => { rememberAgentNames(r.agents); return r; }),
  // Settings > Agents: every agent's row (server/agents.ts), and the verbs its checklist offers.
  agentDefs: (): Promise<{ agents: AgentDef[]; verbs: string[]; defaultAgent?: string; defaultSetting?: string }> => get("/api/orchestrator/agent-defs").then(res),
  setDefaultAgent: (name: string): Promise<{ ok: true }> => post("/api/orchestrator/default-agent", { name }),
  addAgentDef: (input: { name: string; displayName: string; role: string; model?: string; tools: AgentTools }): Promise<{ agent: AgentDef }> =>
    post("/api/orchestrator/agents", input),
  editAgentDef: (name: string, edit: { displayName?: string; role?: string; model?: string | null; tools?: AgentTools }): Promise<{ agent: AgentDef }> =>
    post(`/api/orchestrator/agent-defs/${encodeURIComponent(name)}`, edit),
  archiveAgentDef: (name: string): Promise<{ ok: true }> => post(`/api/orchestrator/agent-defs/${encodeURIComponent(name)}/archive`, {}),
  orchestratorModel: (model: string, agent?: string): Promise<{ ok: true }> => post("/api/orchestrator/model", { model, ...(agent ? { agent } : {}) }),
  orchestratorMessage: (text: string, attachments: string[] = [], agent?: string): Promise<{ status: "running" | "queued" }> =>
    post("/api/orchestrator/message", { text, attachments, ...(agent ? { agent } : {}) }),
  slack: (repo: string, text: string): Promise<{ ok: true }> => post("/api/slack", { repo, text }),
  // The notification centre (one table, any instance answers). `since` (ms) is the catch-up cursor
  // after the live stream was dropped; the live rows themselves arrive on /api/events.
  notifications: (since?: number): Promise<Notification[]> => get(`/api/notifications${since ? `?since=${since}` : ""}`).then(res),
  notificationsRead: (ids: number[] | "all"): Promise<{ ok: true; changed: number }> => post("/api/notifications/read", ids === "all" ? { all: true } : { ids }),
  agents: (repo: string): Promise<LiveAgent[]> => get(`/api/agents${q(repo)}`).then(res),
  prs: (repo: string): Promise<PrSummary[]> => get(`/api/prs${q(repo)}`).then(res),
  // The last 7 days, so the Agents page's "Merged this week" has its rows. The client still decides
  // what "today" is (workstream.mergedToday, its own local midnight): that belongs to the person
  // reading the board, not to the timezone of whatever machine the bridge runs on.
  mergedPrs: (repo: string): Promise<MergedPr[]> =>
    get(`/api/prs/merged${q(repo, `&since=${Date.now() - MERGED_WEEK_MS}`)}`).then(res),
  /** The whole board, every repo, in ONE call (server `boardAnswer`): what `agents`, `prs`,
   *  `enrichment` and (with `merged`) `mergedPrs` give per repo. `merged` is the same 7-day window. */
  board: (merged: boolean): Promise<Board> =>
    get(`/api/board${merged ? `?merged=${Date.now() - MERGED_WEEK_MS}` : ""}`).then(res),
  prDetail: (repo: string, n: number): Promise<PrDetail> => get(`/api/prs/${n}${q(repo)}`).then(res),
  prDiff: (repo: string, n: number): Promise<{ diff: string }> => get(`/api/prs/${n}/diff${q(repo)}`).then(res),
  reviewEvidence: (repo: string, n: number): Promise<ReviewThreadEvidence[]> => get(`/api/prs/${n}/review-evidence${q(repo)}`).then(res),
  reviewSignal: (repo: string, n: number): Promise<ReviewSignal> => get(`/api/prs/${n}/review-signal${q(repo)}`).then(res),
  prComments: (repo: string, n: number, since?: string): Promise<ConversationComment[]> =>
    get(`/api/prs/${n}/comments${q(repo)}${since ? `&since=${encodeURIComponent(since)}` : ""}`).then(res),
  ciEvidence: (repo: string, n: number): Promise<CiFailureEvidence[]> => get(`/api/prs/${n}/ci-evidence${q(repo)}`).then(res),
  localDiff: (repo: string, worktree: string): Promise<{ diff: string }> =>
    get(`/api/diff${q(repo, `&worktree=${encodeURIComponent(worktree)}`)}`).then(res),
  merge: (repo: string, pr: number, worktreePath?: string): Promise<{ ok: true }> => post("/api/merge", { repo, pr, worktreePath }),
  closePr: (repo: string, pr: number, worktreePath?: string, branch?: string): Promise<{ ok: true }> =>
    post("/api/prs/close", { repo, pr, worktreePath, branch }),
  mergeLocal: (repo: string, branch: string, worktreePath?: string): Promise<{ ok: true }> => post("/api/merge-local", { repo, branch, worktreePath }),
  addPreviewLabel: (repo: string, pr: number): Promise<{ ok: true }> => post("/api/prs/label", { repo, pr }),
  // Previews are placed explicitly: a worktree path alone can't say which instance holds it once a
  // branch is checked out on both (the session's instance and the preview's may differ).
  preview: (repo: string, key: string, worktree: string, instance?: string, branch?: string): Promise<PreviewSvc[]> => post("/api/preview", { repo, key, worktree, instance, branch }),
  previewMaster: (repo: string): Promise<{ worktreePath: string; svcs: PreviewSvc[] }> => post("/api/preview/master", { repo }),
  previewStatus: (key: string, instance?: string): Promise<PreviewSvc[]> => get(`/api/preview?key=${encodeURIComponent(key)}${instance ? `&instance=${encodeURIComponent(instance)}` : ""}`).then(res),
  previews: (): Promise<{ key: string; instance?: string; svcs: PreviewSvc[] }[]> => get("/api/previews").then(res),
  previewStop: (key: string, instance?: string): Promise<{ ok: true }> => post("/api/preview/stop", { key, instance }),
  // A machine's vitals (the header's instance chip); `instance` asks another instance for its own.
  health: (instance?: string): Promise<InstanceHealth> => get(`/api/health${instance ? `?instance=${encodeURIComponent(instance)}` : ""}`).then(res),
  // Its recorded vitals over the last `hours` (default 24), read from Postgres by whichever instance answers.
  healthLive: (instance: string | undefined, hours: number): Promise<LiveAnswer> => get(`/api/health/live?hours=${hours}${instance ? `&instance=${encodeURIComponent(instance)}` : ""}`).then(res),
  healthHistory: (instance: string, hours = 24): Promise<MetricPoint[]> => get(`/api/health/history?instance=${encodeURIComponent(instance)}&hours=${hours}`).then(res),
  syncWorktrees: (repo: string): Promise<SyncResult[]> => post("/api/worktrees/sync", { repo }),
  discardWorktree: (repo: string, worktreePath: string, branch?: string, deleteBranch?: boolean): Promise<{ ok: true }> =>
    post("/api/worktrees/remove", { repo, worktreePath, branch, deleteBranch }),
  runAgent: (worktreePath: string, prompt: string, provider: AgentProvider = "claude", options: { instance?: string; resume?: string; history?: AgentTurn[]; handoffFrom?: AgentProvider; branch?: string; action?: string; evidenceChars?: number; instruction?: string; model?: string } = {}): Promise<LaunchReceipt> =>
    post("/api/agents/run", { worktreePath, prompt, provider, ...options }),
  // Returns `{ status: "queued" }` instead of a receipt when a run is already in flight and this is a
  // follow-up — the bridge holds it and sends it when that run finishes.
  agent: (repo: string, key: string, prompt: string, options: { worktree?: string; provider?: AgentProvider; resume?: string; history?: AgentTurn[]; handoffFrom?: AgentProvider; branch?: string; action?: string; evidenceChars?: number; attachments?: string[]; instruction?: string; model?: string } = {}): Promise<LaunchReceipt | { status: "queued"; queued: QueuedMessage }> =>
    post("/api/agent", { repo, key, prompt, ...options }),
  // Compatibility helper for existing callers/tests while agent actions migrate to `agent`.
  claude: (repo: string, key: string, prompt: string, worktree?: string, resume?: string): Promise<{ status: string }> =>
    post("/api/claude", { repo, key, prompt, worktree, resume }),
  uploadAttachments: async (files: File[]): Promise<string[]> => {
    const form = new FormData();
    for (const f of files) form.append("files", f);
    return (await apiFetch("/api/attachments", { method: "POST", body: form }).then(res)).paths;
  },
  // A stored attachment as a File again: a cancelled queued message's files go back into the
  // composer as chips, and a send uploads them like any fresh file.
  attachmentFile: async (id: string, name: string): Promise<File> => {
    const r = await apiFetch(`/api/attachments/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Error(`attachment ${name}: HTTP ${r.status}`);
    const blob = await r.blob();
    return new File([blob], name, { type: blob.type });
  },
  // A recorded clip → its transcript (server/voice.ts). The bridge holds the key.
  transcribe: async (audio: Blob, name: string): Promise<string> => {
    const form = new FormData();
    form.append("audio", audio, name);
    return (await apiFetch("/api/voice/transcribe", { method: "POST", body: form }).then(res)).text;
  },
};

export type MemoryList = { memories: Memory[]; today: Record<string, number>; owners: string[]; limits: { perDay: number } };
export type MemoryDetail = { memory: Memory; links: LinkedMemory[]; revisions: MemoryRevision[]; wakes: ScheduledWake[] };
export type MemoryCore = CoreSelection & { budget: number; pinnedWarn: number };
export type { MemoryActivityRow };
