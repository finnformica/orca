import {
  API_PORT, configDocument, featuresOf, invalidateConfig, loadConfig, setInstanceTerminal, setServerIdentity, setUiOptions, setRepoCheck, REPO_CHECKS, setDefaultAgent, modelFor, parseConfigDocument,
  providerAllowed, providersFor, repoOf, runsHere, saveConfigDocument, type OrcaConfig, type RepoConfig,
} from "./config";
import { userMessageMode } from "../shared/yield";
import * as git from "./git";
import * as gh from "./gh";
import * as agent from "./agent";
import * as attachments from "./attachments";
import * as voice from "./voice";
import * as preview from "./preview";
import * as forward from "./forward";
import { reachable } from "./peer";
import { portFree, reclaimBridgePort, waitForPortFree } from "./net";
import { RENEW_POLL_MS, loginAlert, refreshProfile, renewStaleLogins, routingInfo, setProfileEnabled, setProfileEnabledEverywhere, usage, usageAcrossInstances } from "./usage";
import * as ledger from "./ledger";
import * as db from "./db";
import * as rooms from "./rooms";
import * as outbox from "./outbox";
import * as transcript from "./transcript";
import { backfillRun } from "./backfill";
import { eventStream } from "./events";
import * as lease from "./lease";
import { writeHandoffFile } from "./state";
import { metrics, countAgentPoll } from "./metrics";
import { rateLimitState } from "./github";
import * as prSync from "./prSync";
import { githubLimits } from "../shared/githubLimits";
import { renderText, summarize } from "./diagnostics";
import { postAsUser as slackPost } from "./integrations/adapters/slack";
import * as integrations from "./integrations/registry";
import * as dispatcher from "./integrations/dispatcher";
import * as typing from "./integrations/typing";
import * as inbox from "./integrations/inbox";
import * as integrationStore from "./integrations/store";
import { filterInbox, inboundConversation, inboxFacets, inboxRows, inboxWindow, muteKey, noticeOf, notificationIdOf, notificationRows, notificationSender, OWN_EVENT, parseConversation, threadActions, threadItems, workstreamOf } from "../shared/inbox";
import { onNewEvent, replyToEvent } from "./integrations/router";
import * as integrationAdmin from "./integrations/admin";
import * as gmailOauth from "./integrations/adapters/gmail/oauth";
import { CALLBACK_PATH as GOOGLE_CALLBACK_PATH } from "./integrations/adapters/gmail/google";
import { deadNotification, webAdapter } from "./integrations/adapters/web";
import * as orchestrator from "./orchestrator";
import * as errands from "./errands";
import { ERRAND_REPO, errandTaskId } from "../shared/errands";
import * as agents from "./agents";
import { AGENT_VERBS, agentOfBranch, cleanReportsTo, defaultAgentName } from "../shared/agents";
import * as scheduledWake from "./scheduledWake";
import { handleMemory } from "./memoryRoutes";
import { handleTasks } from "./taskRoutes";
import * as decisions from "./decisions";
import * as tasks from "./tasks";
import * as primary from "./primary";
import { scrubbedEnv } from "./env";
import * as mergeQueue from "./mergeQueue";
import * as ciGate from "./ciGate";
import * as upkeep from "./upkeep";
import * as browserWatch from "./browserWatch";
import * as notify from "./notify";
import * as cgroup from "./cgroup";
import { heavySliceGb } from "./sliceLimit";
import { KIND_META } from "../shared/notifications";
import { health, historyHours, instanceRate, monthCost, startMetricsSampler } from "./health";
import { flushMachineSamples, liveAnswer, machineReport, newestLive, sliceMaxGbHere, startLiveSampler, withLiveCpu } from "./liveMetrics";
import { protectionsReport, withLiveState } from "./protections";
import * as verbs from "./verbs";
import * as repos from "./repos";
import { linkOrigins } from "./origin";
import { BusyError, checkGate, compact, launchOptions, launchQueued, newWorktree, placement, removeWorktree, startPreview } from "./verbs";
import { HIDDEN_FOREVER, MERGED_WEEK_MS, ORCHESTRATOR_BRANCH, ORCHESTRATOR_REPO, attachmentRefs, replyAttachments, workstreamShots, mergeSafe, prDescriptionPrompt, sweepText, titleFromPrompt, validPrDescription, withAttachments } from "../web/src/workstream";
import { AGENT_PROVIDERS, attachCommand, isAgentProvider, providerBinary, type AgentOutcome, type AgentProvider, type AgentStep, type AgentTurn } from "../shared/agent";
import { providerOfModel } from "../shared/models";
import * as prShots from "./prShots";
import * as terminal from "./terminal";
import { diskStore, parseShotRequest, shooter, type ShotRequest } from "./screenshot";
import * as remotePreview from "./remotePreview";
import { joinPreviewPath } from "../shared/remotePreview";
import * as heavy from "./heavy";
import * as heavyLeaks from "./heavyLeaks";
import { checkCaller, forwardedHeaders, instanceHosts, listServers, selfServer, serverGate, withIdentity, withTailscaleUser } from "./servers";
import { isAutomatic, leaseHolder } from "../shared/integrations";
import { instanceOptions } from "../shared/integrationSettings";
import { identityUpdate, serverIdentityProblems } from "../shared/serverIdentity";
import * as handoff from "./handoff";
import * as forms from "./forms";
import * as secrets from "./secrets";
import { handleSecrets } from "./secretRoutes";
import { serverFeatures } from "../shared/serverKeys";
import type { Side } from "../shared/rooms";

/** The agent an `orca send` / `orca address` names when it crosses to the worktree's instance: it is
 *  recorded on a queued row, and its still-queued message is replaced (db.queueMessage `replace`). */
const bodySender = (v: unknown): Side | undefined =>
  v && typeof v === "object" && typeof (v as Side).kind === "string" && typeof (v as Side).id === "string"
    ? { kind: (v as Side).kind, id: (v as Side).id } : undefined;
/** `orca spawn|send --secret` across the instance hop: the secrets' NAMES, never a value. */
const bodySecrets = (v: unknown): { secrets?: string[] } =>
  Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x) ? { secrets: v as string[] } : {};

/** Resume the implementation agent to write a template-exact PR body from its full context and the
 *  final git state. A self-contained fresh call is the fallback when the native session is missing
 *  or stale; invalid/empty output blocks creation instead of silently opening a title-only PR. */
async function resolvePrDescription(
  provider: typeof AGENT_PROVIDERS[number], worktreePath: string, base: string,
  input: { provided?: string; outcome?: AgentOutcome; sessionId?: string; task?: string },
): Promise<string> {
  // A user-supplied body avoids a model call entirely.
  if (input.provided?.trim()) { ledger.record({ kind: "pr-description", provider, status: "done", prDescriptionAvoided: true }); return input.provided.trim(); }
  if (input.provided !== undefined) throw new Error("PR description cannot be empty");
  const [template, summary, diff] = await Promise.all([
    git.readPrTemplate(worktreePath),
    git.changeSummary(worktreePath, base),
    git.worktreeDiff(worktreePath, base),
  ]);
  const { commits } = summary;
  if (!diff.trim()) throw new Error("Can't create a PR description because the branch has no changes from its base");
  const prompt = prDescriptionPrompt({
    template, diff, task: input.task, outcome: input.outcome,
    commits: commits.map((c) => c.subject).reverse(), // oldest-first
  });
  const startedAt = Date.now();
  let usedResume = Boolean(input.sessionId); // resuming the native session avoids a fresh full-context call
  let description = await agent.describePr(provider, prompt, { cwd: worktreePath, resume: input.sessionId });
  if (!validPrDescription(description ?? "", template) && input.sessionId) {
    usedResume = false;
    description = await agent.describePr(provider, prompt); // stale native session → self-contained same-provider retry
  }
  if (!validPrDescription(description ?? "", template)) {
    ledger.record({ kind: "pr-description", provider, status: "error", durationMs: Date.now() - startedAt, prDescriptionAvoided: false, errorKind: "invalid-description" });
    throw new Error(`The ${provider} agent did not return a complete PR description. No PR was created; retry Promote.`);
  }
  ledger.record({ kind: "pr-description", provider, status: "done", durationMs: Date.now() - startedAt, prDescriptionAvoided: usedResume });
  return description!.trim();
}

// Take the API port from a stale bridge (a prior dev run, or another checkout's instance) before
// binding — otherwise a fresh bridge with newer routes silently loses the bind and the UI proxies
// `/api` to the old code, 404ing on anything new (this is what made "Test master" report "not found").
// A branch preview's own bridge (db.previewBridge, scripts/preview-orca.sh) reads the shared database
// for its preview and does NOTHING else: none of the startup work below, which acts on this
// instance's runs, previews and metrics, and no write route (see `api`).
// A rejected promise nobody awaited is fatal in Bun by default. A pooled connection's connect timeout
// while the database is unreachable (ERR_POSTGRES_CONNECTION_TIMEOUT, raised on #onClose to no
// query) killed the laptop bridge twice in 2026-10, each time a tailnet blip, and `bun --watch` does
// not restart a crashed process. Log and carry on: withRetry reopens the pool on the next query.
// ponytail: a safety net under every fire-and-forget, not a cure for whichever one leaked.
process.on("unhandledRejection", (e) => console.error("orca: unhandled rejection", e instanceof Error ? e.message : e));
process.on("uncaughtException", (e) => console.error("orca: uncaught exception", e instanceof Error ? e.stack ?? e.message : e));
const PREVIEW_BRIDGE = db.previewBridge();
// ORCA_REUSE_PORT=1 (the box's .env, deploy/bootstrap.sh): SO_REUSEPORT, so a deploy's NEW bridge
// listens BESIDE the old one on the same port and the old is stopped only once the new answers
// (deploy/autodeploy.sh reads `bridge.pid` off /api/config) — no second with nothing on 8787. Off by
// default: on a laptop a second bridge on the port should fail loudly, not share it.
const REUSE_PORT = process.env.ORCA_REUSE_PORT === "1";
// With it, the bridge on the port is the old slot that must keep serving until this one answers: never
// reclaim the port from it.
if (!PREVIEW_BRIDGE && !REUSE_PORT && !(await portFree(API_PORT)) && reclaimBridgePort(API_PORT)) {
  console.log(`orca: reclaimed :${API_PORT} from a stale bridge`);
  await waitForPortFree(API_PORT);
}
// The database is NOT awaited: the shared Postgres lives on the cloud box, and a laptop whose box is
// down must still serve the board and run agents (turns journal to the outbox until it is back —
// server/outbox.ts). `db.open()` migrates on the first successful connect, whenever that is; until
// then queries fail fast with `DbUnavailable` and db.ts retries in the background. A migration ledger
// this code can't reconcile (another branch's step under one of main's ids, not safely re-runnable)
// still refuses to start, with instructions — at boot or at the first reconnect.
const refuse = (e: Error) => { console.error(e.message); process.exit(1); };
db.onFatal(refuse);
void db.open().catch((e) => {
  if (e instanceof db.MigrationRefused) refuse(e);
  // DbUnavailable: db.ts has said so in its one "database unreachable … running degraded" line.
  else db.logUnlessDown("orca: database open failed")(e);
});
// Background duties belong to ONE bridge per instance (server/primary.ts): whoever holds the instance's
// advisory lock. Everything below that acts on this instance's runs, previews, PRs or inventory waits
// for it (`onPrimary`) or checks it per tick (`primary.held()`); a secondary serves HTTP only. A
// preview bridge or a bridge started from a worktree never takes part.
primary.elect();
// A bridge whose own code was deleted (its worktree reaped) is stale by definition: leave.
primary.watchSource(() => shutdown("SIGTERM"));
primary.onPrimary(() => preview.reattach()); // re-adopt dev servers that outlived a crashed/hard-killed prior bridge
// Turns whose run died with a previous bridge would otherwise render "working…" forever. Leases are
// the authority on what's genuinely still running (they deliberately survive shutdown). Before
// writing one off, try to recover what it actually did from the provider's own session file — the
// agent usually kept working after the bridge died, and its answer is on disk.
const reconcile = () => db.reconcileRunning(lease.liveRunIds(), async ({ runId, sessionId }) => {
  const found = await backfillRun(runId, sessionId);
  return found?.response ? { response: found.response, structured: found.outcome } : undefined;
});
// Once this bridge is primary AND the database answers (now, at a takeover, or after an outage the
// bridge booted into): close what died. ONCE — a run cut short by the database going away again runs
// again when it is back (primary.whenUp). A preview bridge acts on none of this instance's runs.
const bootReconcile = primary.whenUp(async () => {
  if (PREVIEW_BRIDGE) return;
  const { closed, recovered } = await reconcile();
  if (closed) console.log(`orca: closed ${closed} interrupted turn(s), recovered ${recovered} from the provider's session`);
  // A wake that was in flight when the previous bridge stopped: re-queue what it was handling.
  // Each named agent's own (server/orchestrator.ts §7.1 step 8).
  const cfg = await loadConfig();
  for (const a of await orchestrator.agentRefs()) await orchestrator.recover(cfg, reconcile, { agent: a.name });
}, "orca: boot reconcile failed");
// Catch up tasks whose workstream's PR went unlinked (archived, or linked before linkPrToTasks
// existed): once per primary takeover, never forwarded (Postgres only).
primary.whenUp(async () => {
  if (PREVIEW_BRIDGE) return;
  const linked = await tasks.sweepPrLinks("orca:sweep");
  if (linked) console.log(`orca: linked ${linked} task(s) to a PR they were missing`);
}, "orca: task PR link sweep failed");

// Runs still going under a lease are adopted, not written off: when each exits, its turn is finished
// from the session file and the orchestrator hears about it, as if the bridge had never restarted.
primary.onPrimary(async () => {
  const adopted = agent.adoptLeases(async (runId, sessionId, worktreePath) => {
    const found = await backfillRun(runId, sessionId, worktreePath);
    return found?.response ? { response: found.response, structured: found.outcome } : undefined;
  }, (await orchestrator.agentRefs()).map((a) => a.dir));
  if (adopted) console.log(`orca: adopted ${adopted} run(s) still going from the previous bridge`);
  // Became primary after the database was already up (a takeover): the boot-time reconcile is ours now.
  await bootReconcile();
});
// A follow-up queued while a run was in flight launches when that run finishes. The launcher lives
// here because it needs the repo's config (model, permission mode, timeout) — agent.ts stays
// ignorant of configuration.
agent.onQueuedMessage(async (message) => {
  const cfg = await loadConfig();
  // An errand (shared/errands.ts) has no repo config: its own launcher, in its own directory.
  if (message.repo === ERRAND_REPO) return errands.launchQueued(cfg, message);
  await launchQueued(cfg, repoOf(cfg, message.repo), message);
});

// The orchestrator's wake loop: a worker it is responsible for going idle wakes it, and its own run
// ending drains what queued up meanwhile. Config is read per event, like every request. The
// notification centre hears the same event first (it swallows its own failures), so a toast never
// waits on a wake.
// A dead user manager (server/cgroup.ts) is news, never silent: agent runs start without a memory
// scope until it is back. The health watchdog (deploy/health-check.sh) restarts it.
cgroup.onUserManagerDown((down, run) => {
  void notify.emit({
    key: `user-manager-down:${db.instanceName()}:${down.since}`, kind: "box_alert",
    repo: run.repo ?? "", branch: run.branch, title: `${db.instanceName()}: user manager down`,
    body: `Agent runs start without a memory scope until it is back (${down.reason}). The health watchdog restarts it; else run sudo systemctl restart user@${process.getuid?.() ?? "<uid>"}.service.`,
  });
});

agent.onRunFinished(async (run) => {
  if (!primary.held()) return; // a secondary reports nothing — the primary's hooks are the one voice
  // The run's `## Decisions` lines in the fixed form go on its tasks' decision trees (POC).
  void decisions.recordFromRun(run);
  await notify.onRunFinished(run);
  const cfg = await loadConfig();
  let held: string | undefined;
  try {
    held = await orchestrator.onRunFinished(cfg, run);
  } finally {
    // The run ended (after the drain, which may start the next wake): end its "typing…" loops.
    void typing.check();
    // GitHub CI is the repo's gate: push, then wait for the head's check runs (the report waits too).
    if (run.ciPending) await ciGate.begin(cfg, run, held);
  }
  // Any run on a branch whose PR is already open may leave the workstream's newest shots unsynced.
  void prShots.afterRun(cfg.repos.find((r) => r.name === run.options.repo), run.options.branch);
});
// The PR-state sync (server/prSync.ts): GitHub feeds the pr_state table, every reader reads the table.
// The tick runs at the fast interval; each repo syncs only when its own interval is due.
if (!PREVIEW_BRIDGE) setInterval(() => {
  if (!primary.held()) return;
  void loadConfig().then((cfg) => prSync.tick(cfg)).catch(db.logUnlessDown("orca: PR sync pass failed"));
}, Math.max(1_000, Math.round(prSync.normalMs() / 3))).unref();
// The merge queue (server/mergeQueue.ts): every marked PR this instance drives, once a minute. A red
// or refused PR the orchestrator owns is reported to it like a worker's problem; a merge, like a finish.
mergeQueue.onReport(async (text) => orchestrator.report(await loadConfig(), text));
// GitHub CI as the check gate (server/ciGate.ts): each due gate's commit, once a minute; a verdict
// goes to the orchestrator like a box check's.
ciGate.onSettled(async (s) => orchestrator.onCiSettled(await loadConfig(), s));
setInterval(() => {
  if (!primary.held() || PREVIEW_BRIDGE) return;
  void loadConfig().then((cfg) => ciGate.tick(cfg)).catch(db.logUnlessDown("orca: CI gate pass failed"));
}, 60_000).unref();
setInterval(() => {
  if (!primary.held()) return;
  void loadConfig().then((cfg) => mergeQueue.tick(cfg)).catch(db.logUnlessDown("orca: merge queue pass failed"));
}, mergeQueue.MERGE_POLL_MS).unref();
// Self-set wakes (server/scheduledWake.ts): a due time wake fires from this minute tick; an event
// wake fires when a matching event is published. Both reach the orchestrator as its own report.
const deliverWake = async (text: string, agent: string) => orchestrator.report(await loadConfig(), text, undefined, agent);
setInterval(() => {
  if (!primary.held()) return;
  void scheduledWake.tick(deliverWake).catch(db.logUnlessDown("orca: scheduled wake pass failed"));
  // A `pr:` wake reads its own PR, so a merge outside the merge queue (the GitHub UI, another person) fires it.
  void loadConfig().then((cfg) => scheduledWake.watchPrs(cfg)).catch(db.logUnlessDown("orca: scheduled wake PR read failed"));
  // A reflection on each agent's memory when one is due (shared/memory.ts reflectionDue).
  void loadConfig().then(async (cfg) => {
    for (const a of await orchestrator.agentRefs()) await orchestrator.maybeReflect(cfg, Date.now(), a.name);
  }).catch(db.logUnlessDown("orca: reflection pass failed"));
}, 60_000).unref();
onNewEvent((e) => { void scheduledWake.onEvent(e, deliverWake).catch(db.logUnlessDown("orca: scheduled wake match failed")); });
// The heavy-command queue (server/heavy.ts): take back a slot past its max run time or whose
// `orca-run` client died without closing its connection.
setInterval(() => heavy.slots().sweep(), 15_000).unref();
// A stopped or outright-killed `orca-heavy-*.scope` sits in `systemctl --user list-units` as
// failed forever otherwise; clear each one's failed state once a minute.
if (process.platform === "linux") setInterval(() => {
  void heavy.clearFailedHeavyScopes().catch((e) => console.error(`orca: clearing failed heavy scopes failed: ${e instanceof Error ? e.message : e}`));
}, 60_000).unref();
// Only this bridge may run the orchestrator's wakes: a bridge on code too old for the election (a
// stray preview bridge, incident 2026-10-15) that launched one is stopped with it, and the wake is
// re-run here (orchestrator.evictForeignWake). Once a minute, on the primary.
const FOREIGN_WAKE_POLL_MS = 60_000;
primary.onPrimary(() => {
  const check = () => void loadConfig().then(async (cfg) => {
    for (const a of await orchestrator.agentRefs()) await orchestrator.evictForeignWake(cfg, reconcile, undefined, a.name);
  }).catch(db.logUnlessDown("orca: foreign-wake check failed"));
  check();
  setInterval(() => { if (primary.held()) check(); }, FOREIGN_WAKE_POLL_MS).unref();
});
// Automatic PR upkeep (server/upkeep.ts): an orchestrated workstream's open PR that conflicts, goes
// red or gets review threads is Address-PR'd on its own, on the instance holding its worktree. Never
// from a branch preview's bridge, which launches nothing.
if (!PREVIEW_BRIDGE) setInterval(() => {
  if (!primary.held()) return;
  void loadConfig().then((cfg) => upkeep.tick(cfg)).catch(db.logUnlessDown("orca: upkeep pass failed"));
}, upkeep.UPKEEP_POLL_MS).unref();
// The browser watchdog (server/browserWatch.ts): a browser or a browser MCP server in the agents'
// slice is killed and flagged on the workstream that started it, and a run scope of THIS bridge's
// owner (its state dir) that no lease there names is killed. Another bridge's scopes are left alone.
if (!PREVIEW_BRIDGE && process.platform === "linux") setInterval(() => {
  if (!primary.held()) return;
  try { browserWatch.sweepOrphanScopes(); } catch (e) { console.error(`orca: orphan scope sweep failed: ${e instanceof Error ? e.message : e}`); }
  void browserWatch.sweep({ record: (runId, names) => browserWatch.recordKills(runId, names).catch(db.logUnlessDown("orca: browser watchdog record failed")) })
    .catch((e) => console.error(`orca: browser watchdog failed: ${e instanceof Error ? e.message : e}`));
}, browserWatch.WATCH_INTERVAL_MS).unref();
// The heavy queue's leak detector (server/heavyLeaks.ts): heavy processes in the agents' slice with
// no slot, for the machine card and `orca machine`. It reads only and logs only on the primary, so
// every bridge here (a preview bridge too) keeps its own.
if (process.platform === "linux") setInterval(() => {
  try { heavyLeaks.sweep({ log: primary.held() }); } catch (e) { console.error(`orca: heavy leak sweep failed: ${e instanceof Error ? e.message : e}`); }
}, heavyLeaks.LEAK_INTERVAL_MS).unref();
// Warm the review queue (gh.listReviewPrs) so its slow cold fetch is paid here, not by a caller. A
// local-only repo just fails quietly.
void loadConfig().then((cfg) => cfg.repos.filter(verbs.repoHere)
  .forEach((r) => void gh.listReviewPrs(r.repoPath).catch(() => {}))).catch(() => {});

// Publish this instance's worktrees whether or not a browser is polling it: with two instances,
// the board on the OTHER machine shows this one's workstreams from the shared inventory, which
// only the owner can write. (A cloud box has no browser of its own; before this, its worktrees
// appeared only while someone's board happened to be forwarded to it.)
const INVENTORY_PUBLISH_MS = 10_000;
if (!PREVIEW_BRIDGE) setInterval(() => {
  if (!primary.held()) return;
  void loadConfig().then((cfg) => Promise.all(cfg.repos.filter(verbs.repoHere).map((r) => agentRows(r).catch(db.logUnlessDown(`orca: inventory publish failed for ${r.name}`))))).catch(() => {});
  void publishPreviews(); // the same for previews: the running-previews menu on any machine lists them
}, INVENTORY_PUBLISH_MS).unref();

/** Publish this instance's previews now (and answer the aggregate list) — on the timer, and right
 *  after a start or stop so another machine's menu needn't wait for the tick. */
// No viewer on a publish, so no loopback forwards for the others' previews.
const publishPreviews = () => loadConfig().then((cfg) => verbs.previewRows(cfg, { loopback: false }))
  .catch((e) => { db.logUnlessDown("orca: preview publish failed")(e); return []; });

// This machine's vitals into instance_metric once a minute, for the header chip's 24h graphs
// (server/health.ts). Each instance samples itself; either answers the history from Postgres.
primary.onPrimary(() => { startMetricsSampler(); });

// The secret store's scrub cache (server/secrets.ts): every stored value this bridge can decrypt,
// replaced by its name in transcripts, turns, tool output and channel posts. Read at connect and
// every minute. A preview bridge writes none of those.
if (!db.previewBridge()) secrets.startScrubCache();

// The machine card's 15 s view of the box (server/liveMetrics.ts): in memory, last 6 hours. Every
// bridge runs it (it only reads /proc), so a preview bridge's card has data too.
startLiveSampler();

// Stale hydra logins (an access token that lapsed — hydra never renews one, a Claude launch does):
// renewed on THIS host by one minimal launch each, so the rotation never routes to one. Every 30
// minutes on the primary; each instance renews its own logins (server/usage.ts renewStaleLogins).
if (!PREVIEW_BRIDGE) primary.onPrimary(() => {
  // A login the renewal cannot fix is news (usage.loginAlert): the log line alone went unread for a day.
  const renew = () => void renewStaleLogins(primary.held)
    .then((results) => { for (const r of results) { const n = loginAlert(r, db.instanceName()); if (n) void notify.emit(n); } })
    .catch(db.logUnlessDown("orca: stale-login renew failed"));
  renew();
  setInterval(renew, RENEW_POLL_MS).unref();
});

// Orphaned preview databases (a bridge crash / reaped worktree / worker test run that never dropped
// its own) and stale test-harness Docker containers — on this instance's repos only. At startup
// (whatever accumulated since the last run), then hourly; a run's own failures are logged, never
// thrown (see preview.reap).
const REAP_INTERVAL_MS = 60 * 60 * 1000;
function runReaper(): void {
  agent.pruneRuns(); // finished runs of worktrees that are gone (bridge memory)
  if (!primary.held()) return;
  void loadConfig().then((cfg) => preview.reap(cfg.repos.filter(verbs.repoHere)))
    .catch(db.logUnlessDown("orca: preview/container reap failed"));
}
primary.onPrimary(() => {
  runReaper();
  setInterval(runReaper, REAP_INTERVAL_MS).unref();
});

// The integrations layer (server/integrations/). On the primary only, with the database up: start
// the adapters this instance runs (integration.instance), then the delivery dispatcher. The
// orchestrator's deliveries are served only where it lives (orchestratorOn). Re-synced every minute,
// so an integration row added, moved or disabled takes effect without a restart.
const web = webAdapter(notify.emit);
dispatcher.configure({
  adapter: integrations.adapterFor,
  web: web.deliver,
  orchestrator: async (e) => inbox.toOrchestrator(await loadConfig(), e),
  agent: async (name, e) => inbox.toAgent(await loadConfig(), name, e),
  workstream: async (repo, branch, e) => inbox.toWorkstream(await loadConfig(), repo, branch, e),
  // The named agents live where the orchestrator does (orchestratorOn).
  serves: (kind) => (kind !== "orchestrator" && kind !== "agent") || !lastOrchestratorOn || lastOrchestratorOn === db.instanceName(),
  dead: async (d, error) => { await notify.emit(deadNotification(d, error)); },
});
dispatcher.setRunning(integrations.runningIds);
let lastOrchestratorOn: string | undefined;
const INTEGRATIONS_SYNC_MS = 60_000;
const syncIntegrations = async () => {
  if (!primary.held()) return;
  lastOrchestratorOn = (await loadConfig()).orchestratorOn;
  await integrations.sync();
};
primary.whenUp(async () => {
  await syncIntegrations();
  dispatcher.start();
  setInterval(() => void syncIntegrations().catch(db.logUnlessDown("orca: integrations sync failed")), INTEGRATIONS_SYNC_MS).unref();
  setInterval(() => void integrationStore.pruneEvents().catch(db.logUnlessDown("orca: event prune failed")), REAP_INTERVAL_MS).unref();
}, "orca: integrations start failed");

// How many of a conversation's newest turns are sent with their steps attached (older ones load on unfold).
const STEPS_FOR_TURNS = 40;
const STEPS_FOR_PAGE = 10;

// How long shutdown waits for outstanding history writes before leaving anyway.
const DRAIN_TIMEOUT_MS = 5_000;

const DIST = new URL("../web/dist/", import.meta.url).pathname;

const json = (data: unknown, status = 200) => Response.json(data, { status });
/** A principal id from a display name: "Saajan P." → "saajan-p". */
const principalSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "person";

/** A read answered without the database: the marker rides in a header (an array body has nowhere
 *  else to put it), and an object body also gets `dbUnavailable: true`. */
const degradedJson = (data: unknown, status = 200) => Response.json(
  data && typeof data === "object" && !Array.isArray(data) ? { ...data, dbUnavailable: true } : data,
  { status, headers: { "x-orca-database": db.databaseStatus() } },
);

// Reads whose honest answer, with the database unreachable, is "nothing" — everything else that
// needed it is a 503 (an empty answer to a write, or to the orchestrator's status, would mislead).
const EMPTY_WHEN_DOWN: Record<string, () => unknown> = {
  "/api/queued": () => [],
  "/api/notifications": () => [],
  "/api/inbox/unread": () => ({ others: 0, mutedKinds: [] }),
  "/api/inbox/notices": () => ({ notices: [] }),
  "/api/health/history": () => [],
  "/api/config/document": () => ({}),
};

/** What a request that hit `DbUnavailable` gets instead of a 500. */
function whenDatabaseDown(req: Request, url: URL, e: db.DbUnavailable): Response {
  const empty = req.method === "GET" ? EMPTY_WHEN_DOWN[url.pathname] : undefined;
  if (empty) return degradedJson(empty());
  return degradedJson({ error: `${e.message} — this needs the database; it will work again once it is back` }, 503);
}

const BRIDGE_BRANCH = Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: import.meta.dir, env: scrubbedEnv() }).stdout.toString().trim() || undefined;
const bridgeInfo = () => ({ preview: PREVIEW_BRIDGE, branch: BRIDGE_BRANCH, port: API_PORT, pid: process.pid, ...primary.state() });

/** A caller-supplied base ref, rejected unless it looks like a branch name (never a `-flag` that git
 *  would read as an option). */
const baseParam = (url: URL): string | undefined => {
  const b = url.searchParams.get("base");
  return b && /^[\w.][\w./-]*$/.test(b) ? b : undefined;
};

/** Worktrees reported by OTHER instances, read back from Postgres. Tagged with the instance and its
 *  last check-in so the board can mark a sleeping machine's rows as stale rather than presenting them
 *  as current. Advisory: a database hiccup degrades to "just what this machine sees". */
async function foreignInventory(repo: string, exclude?: string): Promise<unknown[]> {
  try {
    const rows = await db.inventory(repo);
    return rows
      .filter((r) => r.instance !== (exclude ?? db.instanceName()))
      .map((r) => ({ ...r.data, instance: r.instance, instanceSeenAt: r.seenAt, remote: true }));
  } catch (e) {
    db.logUnlessDown("orca: inventory read failed")(e);
    return [];
  }
}

/** Refuse an action a repo hasn't opted into. The bridge is the authority, not the client: a stale
 *  tab must not be able to post to Slack or start a preview a repo has since turned off. */
const notEnabled = (repo: RepoConfig, feature: string) =>
  json({ error: `${feature} is not enabled for ${repo.name} — turn it on in the repo's config` }, 403);

/** How many inbox events one /api/inbox answer reads (a window; `older` pages past it). */
const INBOX_WINDOW = 300;
/** How many notices one /api/inbox/notices answer reads. */
const NOTICE_WINDOW = 200;

// Routes served by ANY instance because they read only Postgres — history stays readable even when
// the machine that produced it is asleep. Everything else touches a worktree or spawns a process and
// must run where the repo lives.
const DATABASE_ONLY = new Set([
  "/api/turns", "/api/turns/local", "/api/rooms", "/api/enrichment", "/api/workstreams/hide", "/api/enrichment/import", "/api/config", "/api/config/document",
  // /api/usage merges every reachable instance's reading (usageAcrossInstances); /api/usage/local is
  // what that merge fetches from a PEER — always this host's own, unmerged, never forwarded (a repo's
  // placement must not send it chasing a worktree that has nothing to do with hydra).
  "/api/usage", "/api/usage/local", "/api/diagnostics", "/api/turns/steps", "/api/queued", "/api/queued/cancel", "/api/health",
  "/api/health/history", "/api/health/live", "/api/machine", "/api/github/limits", "/api/config/instance-rate", "/api/config/terminal", "/api/config/identity", "/api/config/ui", "/api/config/repo-check",
  // A workstream's reported screenshots, read off its turns (the files are served per shot).
  "/api/shots",
  // Answered by EVERY instance: its own worktrees (if the repo is checked out here) plus what the
  // others published — a repo can live on several instances now, so no one instance owns the list.
  "/api/agents",
  // Needs no worktree, only SLACK_TOKEN — which is on the machine you click from, not the box.
  "/api/slack",
  // Every instance's running previews: this one's live, the others' as they published them.
  "/api/previews",
  // The notification centre: one table, written once by the instance where each event happened.
  "/api/notifications", "/api/notifications/read",
  // The unified inbox: the integrations' event, delivery and thread_link rows.
  "/api/inbox", "/api/inbox/unread", "/api/inbox/thread", "/api/inbox/threads", "/api/inbox/notices",
  "/api/inbox/reply", "/api/inbox/read", "/api/inbox/mute", "/api/inbox/link",
]);

// DATABASE_ONLY routes whose `?instance=` selects rows rather than a machine — never forwarded.
const INSTANCE_IS_A_FILTER = new Set(["/api/health/history"]);

/** Forward a request to the instance that owns the repo. Returns undefined when the request should
 *  be handled locally. (The chat's live stream is not forwarded — /api/events relays instead.) */
/** The heavy queue's settings for this box. The memory budget applies only when the commands run
 *  in capped scopes inside the agents' slice: without systemd there are no caps to add up. */
function heavySettingsHere(cfg: OrcaConfig): heavy.HeavySettings {
  return heavy.heavySettings(cfg.heavyQueue, cgroup.available() ? heavySliceGb() : undefined);
}
/** This box's heavy-command queue, for /api/heavy and the machine card (/api/health). */
function heavyView(cfg: OrcaConfig): heavy.HeavyView & { unqueued?: heavyLeaks.UnqueuedSummary } {
  heavy.setSettings(heavySettingsHere(cfg));
  const unqueued = heavyLeaks.unqueuedSummary();
  return { ...heavy.slots().view(), ...(unqueued ? { unqueued } : {}) };
}

async function forwardToOwner(req: Request, url: URL, repo: RepoConfig, cfg: OrcaConfig, body: Record<string, unknown>): Promise<Response | undefined> {
  // An explicit `instance` on an otherwise local route (`/api/health?instance=cloud`) still forwards —
  // except where `instance` names whose rows to read, not where to run.
  if (DATABASE_ONLY.has(url.pathname) && (!url.searchParams.get("instance") || INSTANCE_IS_A_FILTER.has(url.pathname))) return undefined;
  const instance = db.instanceName();
  // Where this request belongs: an explicit instance, else the worktree's home, else the repo's
  // default (verbs.placement). A workstream placed on the laptop stays on the laptop even when the
  // repo's default is the cloud box.
  const home = await placement(repo, {
    instance: url.searchParams.get("instance") ?? body.instance, branch: url.searchParams.get("branch") ?? body.branch,
    worktreePath: url.searchParams.get("worktree") ?? body.worktreePath ?? body.worktree, key: body.key,
  });
  if (home === instance) return undefined;
  const base = cfg.instances?.[home];
  if (!base) {
    return json({ error: `this belongs on "${home}", which has no address configured (set instances.${home})` }, 502);
  }
  const target = new URL(url.pathname + url.search, base);
  // An offline peer black-holes the connect; without this a forward hung for over a minute.
  if (!(await reachable(base))) return json({ error: `${home} is unreachable (no connection to ${new URL(base).host})` }, 502);
  try {
    // Streamed through, not buffered: a large body (a diff) reaches the browser as it arrives.
    const upstream = await fetch(target, {
      method: req.method,
      // Server-to-server, not the browser's cross-origin call: drop Origin/Referer so the owner's
      // serverGate never runs its whois check against THIS box's own address (forwardedHeaders).
      headers: forwardedHeaders(req.headers),
      // The body was consumed by the JSON parse above; re-serialise it (a clone of a consumed
      // request has no text, and the forwarded request went out empty).
      body: req.method === "GET" || req.method === "HEAD" ? undefined : JSON.stringify(body),
      signal: req.signal,
    });
    // A preview relayed from its owner is opened from THIS machine's browser. Its tailnet url is the
    // default; only a repo whose app needs a secure context gets the opened service forwarded to
    // localhost here, with that URL as `localUrl`.
    if (url.pathname === "/api/preview" && upstream.ok) {
      const key = String(url.searchParams.get("key") ?? body.key ?? "");
      // The owner published whether this key needs a secure context; `repo` here may be repoOf's
      // fallback (the poll names no repo), which once localized every Orca preview to localhost.
      const secure = verbs.secureForRelay(await db.previewInventory().catch(() => []), key, repo.previewSecureContext);
      return json(forward.localize(key, (await upstream.json()) as { port: number; url: string; open: boolean }[], new URL(base).hostname, secure));
    }
    if (url.pathname === "/api/preview/stop") forward.release(String(body.key ?? ""));
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  } catch (e) {
    return json({ error: `${repo.runsOn} is unreachable: ${e instanceof Error ? e.message : String(e)}` }, 502);
  }
}

/** One part of a repo's board: the per-repo route's answer, or why it failed. A failed part is never
 *  an empty list: the store keeps its last good value for that part (store.ts `keepGood`). */
type BoardPart = { ok: true; v: unknown } | { ok: false; error: string };

/** `GET /api/board[?merged=<since ms>]`: the whole board in ONE answer, for the store's first load
 *  and its poll. A browser has six HTTP/1.1 connections per host, and four calls for each repo
 *  queued behind each other (PR #518: 52 calls, the Agents list's first row ~2.2 s at 100 ms a call).
 *  Each part is the per-repo route itself, through `api()`, so the forward to the repo's owner,
 *  degraded mode and every row decoration stay exactly theirs. Merged PRs only when asked: they
 *  change slowly and the store reads them on a TTL. */
async function boardAnswer(req: Request, url: URL, cfg: OrcaConfig): Promise<Response> {
  const since = url.searchParams.get("merged");
  const part = async (path: string, repo: string, extra = ""): Promise<BoardPart> => {
    const inner = new URL(`${path}?repo=${encodeURIComponent(repo)}${extra}`, url);
    const innerReq = new Request(inner, { headers: req.headers, signal: req.signal });
    try {
      const res = await api(innerReq, inner).catch((e) => {
        if (e instanceof db.DbUnavailable) return whenDatabaseDown(innerReq, inner, e);
        throw e;
      });
      const body = await res.json() as { error?: string };
      return res.ok ? { ok: true, v: body } : { ok: false, error: body?.error ?? `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
  const entries = await Promise.all(cfg.repos.map(async (r) => {
    // As /api/config's `hasRemote`: a repo with no remote has no merged PRs to read.
    const merged = since === null ? undefined
      : await git.hasRemote(r.repoPath).catch(() => false) ? part("/api/prs/merged", r.name, `&since=${encodeURIComponent(since)}`)
      : Promise.resolve<BoardPart>({ ok: true, v: [] });
    const [agents, prs, enrichment, mergedPart] = await Promise.all([
      part("/api/agents", r.name), part("/api/prs", r.name), part("/api/enrichment", r.name), merged,
    ]);
    return [r.name, { agents, prs, enrichment: await rowEnrichment(r, enrichment, agents, prs, mergedPart), ...(mergedPart ? { merged: mergedPart } : {}) }] as const;
  }));
  return json({ repos: Object.fromEntries(entries) });
}

/** The board's enrichment: only the branches that have a row (a worktree, an open PR, or a PR
 *  merged in the store's 7-day window). Enrichment is never pruned, so the repo's whole map holds
 *  every old branch's portable transcript: 2.7 MB on each poll, two thirds of it for branches no
 *  row shows. When the agents or PR part failed, the store keeps its last good rows, so the whole
 *  map goes. */
async function rowEnrichment(repo: RepoConfig, enrichment: BoardPart, agents: BoardPart, prs: BoardPart, merged: BoardPart | undefined): Promise<BoardPart> {
  if (!enrichment.ok || !agents.ok || !prs.ok || !enrichment.v || typeof enrichment.v !== "object") return enrichment;
  const mergedRows = merged?.ok ? merged.v as { branch: string }[]
    : await prSync.mergedPrs(repo, Date.now() - MERGED_WEEK_MS).catch(() => undefined);
  if (!mergedRows) return enrichment;
  const branches = new Set([...agents.v as { branch: string }[], ...prs.v as { branch: string }[], ...mergedRows].map((x) => x.branch));
  return { ok: true, v: Object.fromEntries(Object.entries(enrichment.v as Record<string, unknown>).filter(([b]) => branches.has(b))) };
}

/** The Draft lane for a repo as THIS instance sees it: its own worktrees (reaped, statused,
 *  published to the shared inventory) plus what the other instances published. Called by the
 *  browser's poll and by the publish timer below, so an instance nobody is looking at still keeps
 *  its inventory current — the board on the other machine is read from it. */
async function agentRows(repo: RepoConfig): Promise<unknown[]> {
  // Source of truth for the Draft lane: live worktrees + run status + local mergeability.
  //
  // An instance only inspects the repos IT runs — it cannot stat another machine's disk — and
  // publishes what it found. The response is the union across instances, read back from Postgres,
  // so a board on either machine shows both and an instance that is asleep leaves its rows stale
  // rather than making the whole board slow or empty.
  const instance = db.instanceName();
  if (!verbs.repoHere(repo)) return foreignInventory(repo.name); // not checked out here: only what others see
  let wts = await git.listWorktrees(repo.repoPath, repo.worktreeRoot);
  // Auto-archive: worktrees whose PR merged or closed (on GitHub too) are reaped after a grace
  // period, unless that would lose work — then they're flagged and kept (verbs.cleanupRepo).
  // Reaping and publishing are the primary's: a secondary (a stray bridge on stale code) only looks.
  const duties = primary.held() && !PREVIEW_BRIDGE;
  const reapedBranches = new Set((duties ? await verbs.cleanupRepo(repo) : []).filter((c) => c.action === "reaped").map((c) => c.branch));
  wts = wts.filter((w) => !reapedBranches.has(w.branch));
  const live = await agent.detectRunning(wts.map((w) => w.branch)); // recover status lost on restart
  const base = await git.resolveBase(repo.repoPath, repo.baseBranch); // origin/<base>, not stale local
  const mine = await Promise.all(wts.map(async (w) => {
    const run = agent.status(w.worktreePath);
    const agentStatus = run.status !== "idle" ? run.status : live.has(w.branch) ? "running" : "idle";
    return {
      ...w,
      agentStatus,
      agentError: run.error,
      ...(run.note ? { agentNote: run.note } : {}), // a turn held for a usage limit
      agentResult: run.result,
      agentOutcome: run.structured,
      agentMeta: run.meta,
      agentCheck: run.check,
      agentStartedAt: run.startedAt,
      agentFinishedAt: run.finishedAt,
      agentProvider: run.provider,
      agentRunId: run.runId,
      agentPrompt: run.prompt,
      sessionId: run.sessionId,
      mergeClean: await git.mergeClean(repo.repoPath, base, w.branch),
    };
  }));
  // Publish before responding, so the other instance's next poll sees this one's work.
  if (duties) await db.publishInventory(repo.name, mine.map((w) => ({ branch: w.branch, data: w as unknown as db.Fields })))
    .catch(db.logUnlessDown("orca: inventory publish failed")); // advisory — never fail a poll
  return [...mine, ...(await foreignInventory(repo.name, instance))];
}

// The remote address of each request, for the routes that must know who asks (the terminal's).
const remoteAddr = new WeakMap<Request, string | undefined>();
/** The web terminal's owner gate for a plain request: a known Orca page and the owner (server/terminal.ts). */
async function terminalOwner(req: Request, cfg: OrcaConfig): Promise<Response | undefined> {
  if (!terminal.originAllowed(req.headers.get("origin"), req.headers.get("host"), await terminal.trustedOrigins(cfg))) return json({ error: "cross-origin request refused" }, 403);
  const id = await terminal.identify(terminal.callerAddress(remoteAddr.get(req), req.headers), undefined, undefined, cfg.serverSwitcher?.allowedLogins ?? []);
  return id.ok ? undefined : json({ error: `refused: ${id.reason}` }, 403);
}

async function api(req: Request, url: URL): Promise<Response> {
  const p = url.pathname;
  // The health watchdog's check (deploy/health-check.sh): one `SELECT 1` through the same pool and
  // retry as every query, so a bridge that answers but cannot reach its database is a 503. On
  // 2026-11-26 /api/config answered from the cached config for 2 hours while every query failed.
  // Before the config load and any forward: it is about THIS bridge's pool only.
  if (req.method === "GET" && p === "/api/health/db") {
    try {
      await db.ping();
      return json({ database: "ok" });
    } catch (e) {
      return json({ database: db.databaseStatus(), error: db.errorText(e) }, 503);
    }
  }
  // Read per request, not once at startup: the configuration lives in the database now, so adding a
  // repo or changing a setting takes effect on the next call rather than the next deploy. Cached in
  // config.ts and invalidated on write, so this is a map lookup in the common case.
  const cfg = await loadConfig();
  if (PREVIEW_BRIDGE && req.method !== "GET") {
    return json({ error: "This is a branch preview's bridge: it reads the shared database but changes nothing. Use the main Orca for actions." }, 403);
  }
  // Pasted/dropped files (any type): stored in the shared database, answered as references
  // (server/attachments.ts) that whichever instance runs the agent turns into a local file. The
  // field is still `paths` so the composer needn't care. Handled before the JSON body parse below —
  // this is the one multipart route.
  if (req.method === "POST" && p === "/api/attachments") {
    const files = (await req.formData()).getAll("files").filter((f): f is File => typeof f !== "string");
    try {
      return json({ paths: await attachments.store(files) });
    } catch (e) {
      if (e instanceof attachments.AttachmentTooLarge) return json({ error: e.message }, 413);
      throw e;
    }
  }
  // Voice input (server/voice.ts): a recorded clip in, its transcript out. The OpenAI key stays on this
  // bridge; the owner gate keeps anyone else on the network from spending it. Multipart, so here.
  if (req.method === "POST" && p === "/api/voice/transcribe") {
    const gate = await terminalOwner(req, cfg);
    return gate ?? voice.handleTranscribe(req);
  }
  // One stored attachment's bytes, for the chat's thumbnail / file chip. Read from Postgres, so any
  // instance answers it whichever one took the upload. Served inline but sandboxed and never sniffed:
  // a pasted SVG or HTML file must not run as this (unauthenticated) origin.
  const stored = req.method === "GET" && p.match(/^\/api\/attachments\/([0-9a-f-]{36})$/);
  if (stored) {
    const file = await db.attachment(stored[1]!);
    if (!file) return json({ error: "attachment not found (pruned after 30 days, or never stored)" }, 404);
    return new Response(file.bytes as Uint8Array<ArrayBuffer>, { headers: {
      "Content-Type": file.mimeType, "Content-Disposition": `inline; filename="${file.filename.replace(/["\\\r\n]/g, "_")}"`,
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
      "Cache-Control": "private, max-age=86400, immutable",
    } });
  }
  // An integration's HTTP door (a signed webhook, a relay's push): the RAW body, for its signature, so
  // before the JSON parse. Answered by the instance that runs the integration, never forwarded.
  const inbound = req.method === "POST" && p.match(/^\/api\/integrations\/([A-Za-z0-9_.-]+)\/inbound$/);
  if (inbound) return integrations.handle(inbound[1]!, req, await req.text());
  // "Sign in with Google" for Gmail (server/integrations/adapters/gmail/oauth.ts). Start answers
  // Google's consent URL for the page's own origin: with no id for a NEW account, with a row's id for
  // its Reconnect. The callback is the browser coming back from Google. Both are answered HERE, never forwarded: the redirect URI names this origin, and the
  // pending state, the client secret and the refresh token are in the shared database (or this env).
  if (req.method === "POST" && (p === "/api/integrations/oauth/google/start" || p === "/api/integrations/oauth/google/disconnect")) {
    const b = await req.json().catch(() => ({})) as { id?: unknown; origin?: unknown };
    const id = typeof b.id === "string" && b.id.trim() ? b.id.trim() : undefined;
    try {
      if (p.endsWith("/disconnect")) {
        if (!id) return json({ error: "id is required" }, 400);
        const r = await gmailOauth.disconnect(id);
        await integrations.stopOne(id);
        await integrations.sync().catch(() => {});
        return json({ ok: true, ...r });
      }
      return json(await gmailOauth.begin(id, req.headers.get("origin") ?? (typeof b.origin === "string" ? b.origin : undefined)));
    } catch (e) {
      if (e instanceof gmailOauth.OAuthError) return json({ error: e.message }, 400);
      throw e;
    }
  }
  if (req.method === "GET" && p === GOOGLE_CALLBACK_PATH) {
    const back = (q: Record<string, string>) => new Response(null, { status: 302, headers: { location: `/integrations?${new URLSearchParams(q)}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    try {
      const r = await gmailOauth.finish(url.searchParams);
      await integrations.stopOne(r.id); // its loop reads the new token at once, not at the next poll
      await integrations.sync().catch(() => {});
      return back({ oauth: r.added ? "added" : "connected", id: r.id, account: r.account });
    } catch (e) {
      const named = e instanceof gmailOauth.OAuthError ? e.integrationId : gmailOauth.stateIntegration(url.searchParams.get("state"));
      const id = named?.startsWith("+") ? undefined : named; // a new account's pending sign-in names no row
      console.error(`orca: Sign in with Google${id ? ` (${id})` : ""} failed: ${e instanceof Error ? e.message : String(e)}`);
      return back({ oauth: "failed", ...(id ? { id } : {}), detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  // PUT carries a body too (the pasted config document) — parsing only POST silently handed the
  // handler an empty object, which then failed validation as "repos must be a non-empty array".
  const body: any = req.method === "POST" || req.method === "PUT" ? await req.json().catch(() => ({})) : {};
  // The orchestrator. Its tool route carries the repo INSIDE the command's arguments, so these are
  // answered before a request is resolved to (and possibly forwarded for) a repo.
  // The live feed for every chat in the tab, multiplexed (server/events.ts). Not repo-scoped and never
  // forwarded: this instance serves its own bus and relays the others', so it is answered here before
  // a request is resolved to a repo.
  if (req.method === "GET" && p === "/api/events") {
    const self = db.instanceName();
    const others = url.searchParams.get("local") ? [] : Object.entries(cfg.instances ?? {}).filter(([n]) => n !== self).map(([, base]) => base);
    return eventStream(req, others);
  }
  // The server switcher (server/servers.ts): the Orca servers a browser may switch to. Answered here,
  // never forwarded — each server names itself and its own discovery. `self.tailscaleUser` is added
  // per request (the CALLER's identity, over loopback only — see withTailscaleUser), for the
  // sidebar's profile button.
  if (req.method === "GET" && p === "/api/servers") {
    const answer = withIdentity(await listServers(cfg.serverSwitcher), cfg.serverIdentity);
    return json(withTailscaleUser(answer, req.headers, remoteAddr.get(req)));
  }
  // The Memory page (server/memoryRoutes.ts): Postgres only, answered here, never forwarded.
  const memoryAnswer = await handleMemory(req, url, body);
  if (memoryAnswer) return memoryAnswer;
  // Tasks (server/taskRoutes.ts, docs/design/task-first.md): Postgres only, answered here, never forwarded.
  const taskAnswer = await handleTasks(req, url, body);
  if (taskAnswer) return taskAnswer;
  // Handoff packs (server/handoff.ts): context for another Orca server, carried by the browser. Never
  // forwarded: the packs are this database's, and the import queues to THIS side's orchestrator.
  if (p === "/api/handoffs" || p.startsWith("/api/handoffs/") || p === "/api/handoff/import") {
    try {
      if (req.method === "GET" && p === "/api/handoffs") return json({ self: (await selfServer(cfg.serverSwitcher ?? {})).name, packs: await handoff.list() });
      if (req.method === "POST" && p === "/api/handoffs") {
        // The UI's Hand off on a card packs that workstream's chat.
        const chats: number[] = Array.isArray(body.chats) ? body.chats.map(Number) : [];
        if (typeof body.repo === "string" && typeof body.branch === "string") {
          const id = await handoff.chatOf(body.repo, body.branch);
          if (!id) return json({ error: `${body.repo}/${body.branch} has no chat yet` }, 400);
          chats.push(id);
        }
        const r = await handoff.createPack({ to: String(body.to ?? ""), title: String(body.title ?? ""), message: typeof body.message === "string" ? body.message : "", chats, source: (await selfServer(cfg.serverSwitcher ?? {})).name });
        return json({ pack: await handoff.one(r.pack.id) });
      }
      // The nav badge: outgoing packs waiting for the user to send them. Opening the Handoffs page
      // separately marks every received pack seen (the page's own "new" tag, not the badge).
      if (req.method === "GET" && p === "/api/handoffs/badge") return json(await db.handoffBadge());
      if (req.method === "POST" && p === "/api/handoffs/seen") { await db.markHandoffsSeen(); return json({ ok: true }); }
      const m = p.match(/^\/api\/handoffs\/([\w-]+)(\/export|\/sent)?$/);
      if (m && req.method === "GET" && m[2] === "/export") return json(await handoff.exportPack(m[1]!));
      // One pack, for the review widget under the orchestrator's reply. 404 once it is deleted.
      if (m && req.method === "GET" && !m[2]) {
        const pack = await handoff.one(m[1]!);
        return pack ? json({ self: (await selfServer(cfg.serverSwitcher ?? {})).name, pack }) : json({ error: `no pack ${m[1]}` }, 404);
      }
      if (m && req.method === "POST" && m[2] === "/sent") {
        if (typeof body.to !== "string" || !body.to.trim()) return json({ error: "to required" }, 400);
        await db.markHandoffSent(m[1]!, body.to.trim());
        return json({ ok: true });
      }
      if (m && req.method === "DELETE" && !m[2]) { await db.deleteHandoff(m[1]!); return json({ ok: true }); }
      if (req.method === "POST" && p === "/api/handoff/import") {
        // The switcher's gate (serverGate) already added CORS and ran whois for a foreign Origin; this
        // runs the same whois for every caller, so a same-origin or Origin-less call can't skip it.
        const verdict = await handoff.importCallerVerdict(req.headers.get("origin"), remoteAddr.get(req), (ip) => checkCaller(ip, cfg.serverSwitcher ?? {}));
        if (!verdict.ok) return json({ error: `Import refused: ${verdict.reason}.` }, 403);
        const elsewhere = cfg.orchestratorOn && cfg.orchestratorOn !== db.instanceName() ? cfg.orchestratorOn : undefined;
        if (!elsewhere && !primary.held()) return json({ error: `this is a secondary bridge (${primary.state().reason}); send the pack to the instance's primary bridge` }, 503);
        const queue = async (text: string, refs: string[]) => {
          if (!elsewhere) return orchestrator.message(cfg, text, refs);
          const base = cfg.instances?.[elsewhere];
          if (!base) throw new handoff.HandoffError(`the orchestrator lives on "${elsewhere}", which has no address configured`, 502);
          const r = await fetch(new URL("/api/orchestrator/message", base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, attachments: refs }) });
          if (!r.ok) throw new handoff.HandoffError(`${elsewhere} refused the message: HTTP ${r.status}`, 502);
        };
        return json(await handoff.importPack(body, queue));
      }
    } catch (e) {
      if (e instanceof handoff.HandoffError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
  // The server's off switch for the switcher (on unless false): sets `serverSwitcher.enabled` and keeps
  // the rest of the document. No web control calls it; the browser has no switch of its own.
  if (req.method === "POST" && p === "/api/config/server-switcher") {
    if (typeof body.enabled !== "boolean") return json({ error: "enabled must be true or false" }, 400);
    const doc = await configDocument();
    const prev = doc.serverSwitcher && typeof doc.serverSwitcher === "object" ? doc.serverSwitcher as Record<string, unknown> : {};
    const { config, errors } = parseConfigDocument({ ...doc, serverSwitcher: { ...prev, enabled: body.enabled } });
    if (!config) return json({ errors }, 400);
    await saveConfigDocument(config);
    return json({ ok: true, enabled: body.enabled });
  }
  // Screenshots (server/screenshot.ts): the one capped browser on this box, behind one queue. Never
  // forwarded — a worker shoots a preview on its own instance. The response is streamed as one JSON
  // object per line — `{queued: N}` while N jobs are still ahead, then the result — so the CLI can
  // print progress instead of sitting silent past its Bash caller's own patience; `req.signal` lets
  // a CLI that gave up waiting pull its job back out of the queue before a browser ever launches it.
  // `preview: true` (orca-shot --preview) first finds the repo's remote PR preview and waits for it
  // (server/remotePreview.ts, `{waiting}` lines meanwhile), then signs in and shoots `path` under it.
  if (req.method === "POST" && p === "/api/screenshot") {
    let shot: ShotRequest;
    const preview = body?.preview === true;
    let previewRepo: RepoConfig | undefined;
    try {
      shot = parseShotRequest(preview ? { ...body, url: "http://preview.invalid/" } : body);
      if (preview) {
        previewRepo = remotePreview.repoFor(cfg, { repo: typeof body.repo === "string" ? body.repo : undefined, cwd: typeof body.cwd === "string" ? body.cwd : undefined });
        if (!previewRepo) throw new Error("orca-shot --preview: no repo in Orca's config holds this directory (run it in a workstream's worktree)");
        if (!previewRepo.remotePreview) throw new Error(`repo ${previewRepo.name} has no remotePreview in Orca's config: shoot a URL instead (orca-shot <url>)`);
        if (body.pr !== undefined && !(Number.isInteger(body.pr) && body.pr > 0)) throw new Error("--pr must be a PR number");
      }
    } catch (e) { return json({ error: (e as Error).message }, 400); }
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const write = (obj: unknown) => { try { controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`)); } catch { /* client gone */ } };
        try {
          if (previewRepo) {
            const found = await remotePreview.resolvePreview(previewRepo, {
              cwd: typeof body.cwd === "string" ? body.cwd : undefined,
              branch: typeof body.branch === "string" && body.branch ? body.branch : undefined,
              pr: body.pr, maxWaitMs: typeof body.maxWaitMs === "number" ? body.maxWaitMs : undefined,
            }, { signal: req.signal, onWait: (why) => write({ waiting: why }) });
            shot.url = joinPreviewPath(found.url, typeof body.path === "string" ? body.path : undefined);
            write({ preview: found.url, from: found.from, pr: found.pr, sha: found.sha });
            const login = await remotePreview.loadLogin(previewRepo.remotePreview!.login, found.url);
            if (login) {
              const key = remotePreview.sessionKey(typeof body.runId === "string" && body.runId ? body.runId : String(body.cwd ?? ""), login.origin);
              shot.login = { ...login, session: login.form ? remotePreview.sessionCookies(key) : undefined, onCookies: (c) => remotePreview.keepSession(key, c) };
            }
          }
          write(await shooter().shoot(shot, { signal: req.signal, onQueue: (ahead) => write({ queued: ahead }) }));
        } catch (e) {
          write({ error: (e as Error).message });
        } finally {
          try { controller.close(); } catch { /* already closed */ }
        }
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  }
  const shotId = p.match(/^\/api\/screenshots\/(shot-[\w-]+)$/)?.[1];
  if (req.method === "GET" && shotId) {
    const file = diskStore().path(shotId);
    if (file) return new Response(Bun.file(file), { headers: { "content-type": "image/png" } });
    // A shot is a file on the instance that took it; a page served by another one asks its peers
    // (`?local` so a peer never asks back).
    if (!url.searchParams.has("local")) {
      for (const [name, base] of Object.entries(cfg.instances ?? {})) {
        if (name === db.instanceName() || !(await reachable(base))) continue;
        const r = await fetch(new URL(`/api/screenshots/${shotId}?local`, base)).catch(() => undefined);
        if (r?.ok) return new Response(r.body, { headers: { "content-type": "image/png" } });
      }
    }
    return json({ error: "not found" }, 404);
  }
  // The box-wide queue for heavy commands (server/heavy.ts, bin/worker/orca-run). Never forwarded:
  // a slot is for THIS box's CPU and memory. Like /api/screenshot the answer is NDJSON: `{queued: N}`
  // while waiting, then `{granted}`, then a heartbeat until the slot is back. The slot lives as long
  // as this request: a killed `orca-run` drops the connection, and that frees it.
  if (req.method === "POST" && p === "/api/heavy") {
    if (!heavy.isHeavyKind(body.kind)) return json({ error: `kind must be one of ${heavy.HEAVY_KINDS.join(", ")}` }, 400);
    const settings = heavySettingsHere(cfg);
    heavy.setSettings(settings);
    const request: heavy.HeavyRequest = {
      kind: body.kind, command: String(body.command ?? "").slice(0, 500),
      ...(typeof body.runId === "string" && body.runId ? { runId: body.runId } : {}),
      ...(typeof body.repo === "string" && body.repo ? { repo: body.repo } : {}),
      ...(typeof body.branch === "string" && body.branch ? { branch: body.branch } : {}),
      ...(typeof body.cwd === "string" && body.cwd ? { cwd: body.cwd } : {}),
      ...(Number.isInteger(body.pid) && body.pid > 0 ? { pid: body.pid } : {}),
    };
    const scoped = cgroup.available();
    return heavy.acquireResponse(heavy.slots(), request, req.signal, {
      maxRunMs: settings.maxRunMs[request.kind], env: scoped ? cgroup.runtimeEnv() : {},
      prefix: (unit, memoryGb) => heavy.scopePrefix({ available: scoped, unit, memoryMaxGb: memoryGb, slice: cgroup.AGENTS_SLICE }),
    });
  }
  if (req.method === "POST" && p === "/api/heavy/release") {
    // The CLI's normal end: the command exited. A missing or unknown id is a no-op.
    if (typeof body.id === "string") heavy.slots().release(body.id);
    return json({ ok: true });
  }
  if (req.method === "GET" && p === "/api/heavy") {
    return json(heavyView(cfg));
  }
  // The yield hook of every Claude run (bin/orca-yield-hook, shared/yield.ts): does a user message
  // wait for this run? Never forwarded: the run is on THIS bridge (the hook calls loopback). The
  // answer is the hook's output; `{}` lets the tool go ahead. The mode is `userMessageMode` (steer by
  // default, or stop); `yieldOnHumanMessage: false` turns it off.
  if (req.method === "POST" && p === "/api/agent/yield") {
    const mode = userMessageMode(cfg);
    if (mode === "off" || typeof body.runId !== "string" || !body.runId) return json({ hook: {} });
    return json({ hook: await agent.yieldCheck(body.runId, typeof body.event === "string" ? body.event : "PreToolUse", mode) });
  }
  if (p.startsWith("/api/orchestrator") && cfg.orchestratorOn && cfg.orchestratorOn !== db.instanceName()) {
    // ONE instance hosts the orchestrator (orchestratorOn); everything about it goes there.
    const base = cfg.instances?.[cfg.orchestratorOn];
    if (!base) return json({ error: `the orchestrator lives on "${cfg.orchestratorOn}", which has no address configured (set instances.${cfg.orchestratorOn})` }, 502);
    if (!(await reachable(base))) return json({ error: `${cfg.orchestratorOn} is unreachable (no connection to ${new URL(base).host})` }, 502);
    try {
      // Server-to-server: drop Origin/Referer, same as forwardToOwner (forwardedHeaders).
      const upstream = await fetch(new URL(url.pathname + url.search, base), { method: req.method, headers: forwardedHeaders(req.headers), body: req.method === "GET" ? undefined : JSON.stringify(body), signal: req.signal });
      return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
    } catch (e) {
      return json({ error: `${cfg.orchestratorOn} is unreachable: ${e instanceof Error ? e.message : String(e)}` }, 502);
    }
  }
  // A secondary bridge (server/primary.ts) never wakes the orchestrator: what would launch a wake is
  // refused, so a stray bridge on stale code can't run one with its own PATH and port.
  if (!primary.held() && req.method === "POST" && (p === "/api/orchestrator/event" || p === "/api/orchestrator/message" || /^\/api\/orchestrator\/forms\/[\w-]+\/(submit|cancel)$/.test(p) || (p === "/api/compact" && body.repo === ORCHESTRATOR_REPO))) {
    return json({ error: `this is a secondary bridge (${primary.state().reason}); the orchestrator is driven by the instance's primary bridge` }, 503);
  }
  if (req.method === "GET" && p === "/api/integrations") {
    // Settings > Integrations in one read (server/integrations/admin.ts): the kinds the registry
    // knows, every integration with its health and last event, links, people, pending pairing codes,
    // subscriptions and the dead deliveries. `running` keeps the diagnostics' map of this bridge.
    // `instanceOptions`: each instance by the server's display name or its Tailscale host, not its id.
    const ids = [...Object.keys(cfg.instances ?? {}), db.instanceName()];
    const hosts = await instanceHosts(cfg.instances ?? {}, cfg.serverSwitcher ?? {}).catch(() => ({}));
    const options = instanceOptions(ids, hosts, cfg.serverIdentity?.name, cfg.orchestratorOn ?? db.instanceName());
    return json({ ...(await integrationAdmin.overview()), instanceOptions: options, running: await integrations.health() });
  }
  if (req.method === "POST" && p === "/api/integrations/test") {
    // The card's Test: the adapter's own health check, on the instance that runs it.
    const row = await integrationStore.integration(String(body.id ?? ""));
    if (!row) return json({ error: `no integration ${String(body.id ?? "")}` }, 404);
    const on = isAutomatic(row.instance) ? leaseHolder(row.auto, Date.now()) : row.instance; // Automatic: its lease holder
    if (on && on !== db.instanceName()) {
      try { return json(await orchestrator.viaInstance(cfg, on, "/api/integrations/test", { id: row.id })); }
      catch (e) { return json({ ok: false, detail: e instanceof Error ? e.message : String(e) }); }
    }
    return json(await integrationAdmin.testIntegration(row.id));
  }
  if (req.method === "POST" && p.startsWith("/api/integrations/")) {
    try {
      const out = await integrationAdmin.route(p, body);
      if (out !== undefined) return json(out);
    } catch (e) {
      if (e instanceof integrationAdmin.AdminError) return json({ error: e.message }, 400);
      throw e;
    }
  }
  // Pairing (server/integrations/router.ts): an unknown sender got a code; you approve it here, which
  // binds their platform identity to a principal (new, or an existing id). The Settings page calls
  // the same routes later. Body: { code, principal?, name?, maxLevel? ("notify" | "ask" | "work") }.
  // The unified inbox (shared/inbox.ts): the newest INBOX_WINDOW inbox events before `?before=`, as
  // rows with their reply's delivery state, filtered by `?source=` / `?person=`; the facets are over
  // the whole window, so a chip never hides its siblings. `older` is the cursor for the next window.
  if (req.method === "GET" && p === "/api/inbox") {
    // Two sources, one list: the integrations' events and Orca's own notifications (the bell's
    // rows). The cursor is a time (ms), the same for both: a full source sets the cut, and only rows
    // after it are kept, so the next window starts exactly where this one ended.
    const beforeRaw = Number(url.searchParams.get("before"));
    const beforeAt = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
    const [events, notes, muted] = await Promise.all([
      integrationStore.inboxEvents({ beforeAt, limit: INBOX_WINDOW }),
      integrationStore.inboxNotifications({ before: beforeAt, limit: INBOX_WINDOW }),
      integrationStore.mutedSenders(),
    ]);
    const since = events.length ? Math.min(...events.map((e) => e.at)) : Date.now();
    const [outbound, links, principals, read] = await Promise.all([
      integrationStore.linkDeliveries(since), integrationStore.threadLinks(), integrationStore.principalNames(),
      integrationStore.readEvents(events.map((e) => e.id)),
    ]);
    const { rows: all, older } = inboxWindow([
      { rows: inboxRows(events, outbound, links, principals, { read, muted }), full: events.length === INBOX_WINDOW },
      { rows: notificationRows(notes, muted), full: notes.length === INBOX_WINDOW },
    ]);
    const flag = (k: string) => url.searchParams.get(k) === "1";
    const rows = filterInbox(all, { source: url.searchParams.get("source") || undefined, person: url.searchParams.get("person") || undefined, unread: flag("unread"), muted: flag("muted") });
    return json({ rows, facets: inboxFacets(all), older });
  }
  // The orchestrator's chat shows each message shown to you that no agent took (shared/inbox.ts
  // Notice), read-only, between its turns: those since `?since=` (ms), newest first.
  if (req.method === "GET" && p === "/api/inbox/notices") {
    const sinceRaw = Number(url.searchParams.get("since"));
    const events = await integrationStore.noticeEvents({ since: Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0, limit: NOTICE_WINDOW });
    const [read, principals] = await Promise.all([integrationStore.readEvents(events.map((e) => e.id)), integrationStore.principalNames()]);
    return json({ notices: events.map((e) => noticeOf(e, read.has(e.id), principals)).filter(Boolean) });
  }
  // The inbox's half of the one unread count (the bell adds its own rows), and the notification
  // kinds you muted, which the bell leaves out of its count.
  if (req.method === "GET" && p === "/api/inbox/unread") {
    const [others, muted] = await Promise.all([integrationStore.unreadWithoutCopy(INBOX_WINDOW), integrationStore.mutedSenders()]);
    const prefix = muteKey("orca", notificationSender(""));
    return json({ others, mutedKinds: [...muted].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)) });
  }
  if (req.method === "GET" && p === "/api/inbox/thread") {
    const c = parseConversation(url.searchParams.get("c"));
    if (!c) return json({ error: "c=<adapter>|<id> required" }, 400);
    const [conv, principals, allLinks] = await Promise.all([integrationStore.conversation(c), integrationStore.principalNames(), integrationStore.links()]);
    const labels = new Map(allLinks.map((l) => [l.id, l.label ?? l.externalId]));
    const workstream = conv.link ? { repo: conv.link.repo, branch: conv.link.branch } : conv.events.map((e) => workstreamOf(e, [])).find(Boolean);
    const [read, muted] = await Promise.all([integrationStore.readEvents(conv.events.map((e) => e.id)), integrationStore.mutedSenders()]);
    return json({ conversation: c, items: threadItems(conv.events, conv.outbound, principals, labels), ...(workstream ? { workstream } : {}), ...threadActions(conv.events, !!conv.link, { read, muted }, principals) });
  }
  // The inbox's actions, each on one inbound event: Reply where it came from (the `orca post` path,
  // server/integrations/router.ts replyToEvent), read state and mute (per user), and Link its conversation to a
  // workstream (a thread_link, so later replies there reach that workstream).
  if (req.method === "POST" && p === "/api/inbox/reply") {
    if (typeof body.eventId !== "string" || typeof body.text !== "string") return json({ error: "eventId and text required" }, 400);
    try {
      const r = await replyToEvent(body.eventId, body.text);
      await integrationStore.setRead([body.eventId], true);
      return json(r);
    } catch (e) {
      if (e instanceof db.DbUnavailable) throw e;
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  if (req.method === "POST" && p === "/api/inbox/read") {
    const ids: string[] = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === "string") : [];
    if (!ids.length) return json({ error: "ids required" }, 400);
    // A notification row's read state is the notification's own (the bell's): one state, two views.
    const notes = ids.map(notificationIdOf).filter((n): n is number => n !== undefined);
    const events = ids.filter((id) => notificationIdOf(id) === undefined);
    const read = body.read !== false;
    await Promise.all([
      integrationStore.setRead(events, read),
      read ? db.markNotificationsRead(notes) : integrationStore.markNotificationsUnread(notes),
    ]);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/inbox/mute" && typeof body.eventId === "string" && notificationIdOf(body.eventId) !== undefined) {
    // A notification row mutes its kind (its "sender", shared/inbox.ts notificationSender).
    const kind = await integrationStore.notificationKind(notificationIdOf(body.eventId)!);
    if (!kind) return json({ error: "eventId must name a notification" }, 400);
    await integrationStore.setMuted("orca", notificationSender(kind), body.muted !== false, KIND_META[kind as keyof typeof KIND_META]?.label ?? kind);
    return json({ ok: true });
  }
  if (req.method === "POST" && (p === "/api/inbox/mute" || p === "/api/inbox/link")) {
    const e = typeof body.eventId === "string" ? await integrationStore.eventById(body.eventId) : undefined;
    if (!e) return json({ error: "eventId must name an event" }, 400);
    if (p === "/api/inbox/mute") {
      if (!e.actor) return json({ error: "this event has no sender to mute" }, 400);
      await integrationStore.setMuted(e.actor.external.adapter, e.actor.external.id, body.muted !== false, e.actor.external.name);
      return json({ ok: true });
    }
    const repo = typeof body.repo === "string" ? body.repo : "", branch = typeof body.branch === "string" ? body.branch : "";
    if (!cfg.repos.some((r) => r.name === repo) || !branch) return json({ error: "repo (a configured repo) and branch required" }, 400);
    const c = inboundConversation(e);
    if (c.id.startsWith(OWN_EVENT)) return json({ error: "this event has no thread or place to link" }, 400);
    await integrationStore.setThreadLink({ adapter: c.adapter, externalThreadId: c.id, repo, branch, ...(e.source.linkId ? { linkId: e.source.linkId } : {}) });
    const linked = await integrationStore.threadLink(c.adapter, c.id);
    return json({ link: linked });
  }
  // The workstream cards' source chips: every thread link (repo, branch, adapter).
  if (req.method === "GET" && p === "/api/inbox/threads") return json({ links: await integrationStore.threadLinks() });
  if (req.method === "GET" && p === "/api/integrations/pairing") return json({ pairings: await integrationStore.pendingPairings() });
  if (req.method === "POST" && p === "/api/integrations/pairing/approve") {
    const level = body.maxLevel;
    if (level !== undefined && !["notify", "ask", "work"].includes(level)) return json({ error: 'maxLevel must be "notify", "ask" or "work"' }, 400);
    const code = String(body.code ?? "").trim().toUpperCase();
    if (!code) return json({ error: "code required" }, 400);
    const pending = (await integrationStore.pendingPairings()).find((x) => x.code === code);
    const id = typeof body.principal === "string" && body.principal.trim() ? body.principal.trim()
      : principalSlug(String(body.name ?? pending?.name ?? pending?.externalId ?? code));
    try {
      const pairing = await integrationStore.approvePairing(code, { id, ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}), ...(level ? { maxLevel: level } : {}) });
      return json({ pairing });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  if (req.method === "POST" && p === "/api/integrations/pairing/deny") {
    return (await integrationStore.denyPairing(String(body.code ?? ""))) ? json({ ok: true }) : json({ error: "no pending pairing code with that value" }, 404);
  }
  if (req.method === "POST" && p === "/api/orchestrator/event") {
    // A worker report from another instance (its run-finished hook), delivered to the orchestrator here.
    // Kept as an alias: scripts now post to a webhook integration (/api/integrations/<id>/inbound),
    // which is signed and goes through the permission gate.
    if (typeof body.text !== "string") return json({ error: "text required" }, 400);
    await orchestrator.deliverReport(cfg, body.text, typeof body.key === "string" ? body.key : undefined, typeof body.agent === "string" && body.agent ? body.agent : undefined);
    return json({ ok: true });
  }
  if (p === "/api/cleanup/sweep") {
    // The one-off sweep (`orca sweep`): a dry run unless `confirm`. Not repo-scoped — this instance
    // sweeps its own disk and asks every other instance to sweep theirs (`local` stops the fan-out).
    const confirm = req.method === "POST" && body.confirm === true;
    const reports = body.local ? [await verbs.sweep(cfg, { confirm })] : await verbs.sweepAll(cfg, { confirm });
    return json({ reports, text: sweepText(reports) });
  }
  // `?agent=<name>` (GET) or `agent` (POST body) names a named agent; none = the Chief of Staff, so an
  // old browser keeps working (docs/design/named-agents-and-memory.md §7.1).
  const agentName = (url.searchParams.get("agent") ?? (typeof body.agent === "string" ? body.agent : "")) || undefined;
  try {
    if (req.method === "GET" && p === "/api/orchestrator") return json(await orchestrator.status(cfg, agentName));
    if (req.method === "GET" && p === "/api/orchestrator/agents") {
      // The default agent first: the panel's main chat (what names no agent goes to it).
      const list = await orchestrator.statuses(cfg), names = list.map((a) => a.agent);
      return json({ agents: list, defaultAgent: defaultAgentName(cfg, names), cleanReportsTo: cleanReportsTo(cfg, names) });
    }
    if (req.method === "POST" && p === "/api/orchestrator/agents") {
      // Settings: add an agent (the user's alone; `orca agent add` is the same from their own chat).
      const def = await agents.add({
        name: String(body.name ?? ""), displayName: String(body.displayName ?? ""), role: String(body.role ?? ""),
        ...(typeof body.model === "string" && body.model ? { model: body.model } : {}), ...(body.tools !== undefined ? { tools: body.tools } : {}),
      });
      return json({ agent: def });
    }
    // Settings > Agents: every agent's row, and the verbs its checklist offers. Edit and archive are
    // here only — no `orca` verb reaches them, so no agent edits an agent's row.
    if (req.method === "GET" && p === "/api/orchestrator/agent-defs") {
      const list = await agents.all();
      return json({ agents: list, verbs: AGENT_VERBS, defaultAgent: defaultAgentName(cfg, list.map((a) => a.name)), defaultSetting: cfg.agents?.default ?? "" });
    }
    if (req.method === "POST" && p === "/api/orchestrator/default-agent") {
      // Settings > Agents: the agent that gets what names no agent. "" = the first active agent.
      const name = typeof body.name === "string" ? body.name : "";
      if (name && !(await agents.get(name))) return json({ error: `no agent ${name}` }, 400);
      await setDefaultAgent(name);
      return json({ ok: true });
    }
    const defRoute = p.match(/^\/api\/orchestrator\/agent-defs\/([a-z][a-z0-9-]*)(\/archive)?$/);
    if (req.method === "POST" && defRoute) {
      if (defRoute[2]) { await agents.remove(defRoute[1]!); return json({ ok: true }); }
      const edit: agents.AgentEdit = {
        ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
        ...(typeof body.role === "string" ? { role: body.role } : {}),
        ...(typeof body.model === "string" || body.model === null ? { model: body.model } : {}),
        ...(body.tools !== undefined ? { tools: body.tools } : {}),
      };
      return json({ agent: await agents.edit(defRoute[1]!, edit) });
    }
    if (req.method === "POST" && p === "/api/orchestrator/model") {
      await orchestrator.setModel(body.model, agentName);
      return json({ ok: true });
    }
    if (req.method === "POST" && p === "/api/orchestrator/message") {
      const attachments: string[] = Array.isArray(body.attachments) ? body.attachments : [];
      if (typeof body.text !== "string" || (!body.text.trim() && !attachments.length)) return json({ error: "text or an attachment is required" }, 400);
      return json(await orchestrator.message(cfg, body.text, attachments, { ...(agentName ? { agent: agentName } : {}) }));
    }
  } catch (e) {
    if (e instanceof Error && /^no agent |^the orchestrator runs on|^the name is|^an agent named|^--display|^--role|^"orchestrator" is|^tools|^the display name|^the role text| is the last agent: /.test(e.message)) return json({ error: e.message }, 400);
    throw e;
  }
  // Forms in the chat (`orca ask-form`, server/forms.ts): the card reads one, then submits or cancels
  // it. The submit stores each secret field and wakes the orchestrator with the rest — never a value.
  const formRoute = p.match(/^\/api\/orchestrator\/forms\/([\w-]+)(\/submit|\/cancel)?$/);
  if (formRoute) {
    const [, id, verb] = formRoute;
    const wake = (text: string) => orchestrator.message(cfg, text);
    try {
      if (req.method === "GET" && !verb) { const f = await forms.one(id!); return f ? json({ form: f }) : json({ error: `no form ${id}` }, 404); }
      if (req.method === "POST" && verb === "/submit") return json({ form: await forms.submit(id!, (body.values ?? {}) as Record<string, unknown>, wake) });
      if (req.method === "POST" && verb === "/cancel") return json({ form: await forms.cancel(id!, wake) });
    } catch (e) {
      if (e instanceof forms.FormError) return json({ error: e.message, ...(e.errors ? { errors: e.errors } : {}) }, e.status);
      throw e;
    }
  }
  // The user's reveal (Settings > Secrets, the chat's `orca secret show` card) and the public switch
  // (server/secretRoutes.ts). The reveal is answered HERE, never forwarded: it checks the browser.
  { const r = await handleSecrets(req, url, body, { cfg, remote: remoteAddr.get(req) }); if (r) return r; }
  // The secret store (server/secrets.ts): names only out; a value only in (the paste guard's "Save
  // as secret"). On the orchestrator's instance, whose key encrypts them.
  if (p === "/api/orchestrator/secrets") {
    try {
      if (req.method === "GET") return json({ secrets: await secrets.list(), key: secrets.keyInfo() });
      if (req.method === "POST") {
        const r = await secrets.store({ name: String(body.name ?? ""), scope: typeof body.scope === "string" ? body.scope : undefined, value: String(body.value ?? ""), who: "user (chat)", source: "paste guard" });
        return json(r);
      }
      if (req.method === "DELETE") return json({ deleted: await secrets.remove(url.searchParams.get("name") ?? "", "user") });
    } catch (e) {
      if (e instanceof secrets.SecretError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
  // The GitHub page: this host's signed-in `gh` accounts (per host, like /api/usage) and the commit
  // identity each carries; a save writes the shared config.
  if (req.method === "GET" && p === "/api/github/accounts") return json({ accounts: await repos.accountsHere(cfg) });
  // The rate-limit banner: every GitHub budget this bridge is blocked on now, and until when (the
  // reset header, confirmed by GET /rate_limit). No GitHub call: it reads what the last calls said.
  if (req.method === "GET" && p === "/api/github/limits") return json(githubLimits(rateLimitState()));
  if (req.method === "POST" && p === "/api/github/accounts") {
    await repos.setAccount(cfg, String(body.login ?? ""), { name: body.name as string | undefined, email: body.email as string | undefined });
    return json({ accounts: await repos.accountsHere(await loadConfig()) });
  }
  if (req.method === "POST" && p === "/api/repos/add") {
    // `orca repo add --on <this instance>`: clone here, append to the shared config.
    const providers = Array.isArray(body.providers) ? body.providers.filter(isAgentProvider) : undefined;
    return json(await repos.add(cfg, String(body.nameWithOwner ?? ""), { name: typeof body.name === "string" ? body.name : undefined, providers }));
  }
  if (req.method === "POST" && p === "/api/orchestrator/tool") {
    // What `bin/orca` calls. A refusal is a 400 with a message written for the model to act on.
    try {
      // Everything the tool prints goes back to an agent: no stored secret value in it (secrets.scrub).
      return json({ text: secrets.scrub(await orchestrator.tool(cfg, String(body.verb ?? ""), body.args ?? {})) });
    } catch (e) {
      if (e instanceof orchestrator.ToolExit) return json({ text: secrets.scrub(e.text), exitCode: e.exitCode });
      return json({ error: secrets.scrub(e instanceof Error ? e.message : String(e)) }, 400);
    }
  }
  if (req.method === "GET" && p === "/api/board") return boardAnswer(req, url, cfg);
  // Every repo-scoped call names its repo (query for GET, body for POST); defaults to the first.
  // The orchestrator's conversation is recorded under a reserved repo name that is no git repo —
  // only the database-backed chat routes (turns, stream, queued) are ever asked for it, PLUS any
  // route (like /api/compact) that launches a run against its session: that one must land on
  // cfg.orchestratorOn, same as the dedicated /api/orchestrator block above — so the synthetic repo
  // carries `runsOn` as its home, the same fallback forwardToOwner already uses for a real repo's
  // default placement.
  const repoName = url.searchParams.get("repo") ?? body.repo;
  const agentDir = repoName === ORCHESTRATOR_REPO ? orchestrator.dir(agentOfBranch(String(url.searchParams.get("branch") ?? body.branch ?? ORCHESTRATOR_BRANCH))) : "";
  // An errand's conversation (shared/errands.ts) is the same: a reserved repo with no git behind it,
  // answered here (its turns are in the database; its runs are on the orchestrator's instance).
  const errandDir = repoName === ERRAND_REPO ? errands.dir(errandTaskId(String(url.searchParams.get("branch") ?? body.branch ?? "")) ?? 0) : "";
  const repo = repoName === ORCHESTRATOR_REPO
    ? { name: ORCHESTRATOR_REPO, repoPath: agentDir, worktreeRoot: agentDir, baseBranch: "", previewServices: [], runsOn: cfg.orchestratorOn }
    : repoName === ERRAND_REPO
    ? { name: ERRAND_REPO, repoPath: errandDir, worktreeRoot: errandDir, baseBranch: "", previewServices: [], runsOn: cfg.orchestratorOn }
    : repoOf(cfg, repoName);
  // A repo this instance doesn't run is handled by the instance that does.
  const forwarded = await forwardToOwner(req, url, repo, cfg, body);
  if (forwarded) return forwarded;

  if (req.method === "POST" && p === "/api/compact") {
    // The context ring's Compact button: `/compact` in this conversation's own session. A busy
    // session (a run in flight, here or under a lease) is a 409 the button shows, never queued.
    try {
      return json(repo.name === ORCHESTRATOR_REPO ? await orchestrator.compact(cfg, agentOfBranch(String(body.branch ?? ORCHESTRATOR_BRANCH))) : await compact(cfg, repo as RepoConfig, String(body.branch ?? "")));
    } catch (e) {
      const busy = e instanceof BusyError || (e instanceof Error && /already running/.test(e.message));
      return json({ error: busy ? new BusyError().message : e instanceof Error ? e.message : String(e) }, busy ? 409 : 400);
    }
  }
  if (req.method === "GET" && p === "/api/health") {
    // This machine's vitals, for the header's instance chip. `?instance=` reaches another instance
    // through the ordinary placement forwarding (an explicit instance beats everything). The rate is
    // this machine's (config → IMDS estimate → 0); `month` is that rate over this month's uptime
    // ledger, from its configured billing start, for the card's Cost cell (absent when the query
    // fails — vitals must still answer).
    const cfg = await loadConfig();
    const [h, rate, protections] = await Promise.all([health(), instanceRate(cfg.instanceHourlyUsd), protectionsReport()]);
    const since = Date.parse(cfg.instanceBillingSince?.[db.instanceName()] ?? "");
    const month = rate.hourlyUsd > 0 ? await monthCost(rate.hourlyUsd, Number.isFinite(since) ? { billingSince: since } : {}).catch(() => undefined) : undefined;
    // `protections`: which of deploy/harden.sh's protections this box is missing (server/protections.ts).
    return json({ ...withLiveCpu(h, newestLive()), rate, month, protections: protections && withLiveState(protections, cgroup.userManagerDown()), database: db.databaseStatus(), outbox: outbox.summary(), heavy: heavyView(cfg) });
  }
  if (req.method === "GET" && p === "/api/notifications") {
    // The centre's rows (any instance answers: one table). `since` is the catch-up cursor after a
    // dropped stream, in ms.
    const since = Number(url.searchParams.get("since"));
    return json(await db.notifications({ since: Number.isFinite(since) && since > 0 ? since : undefined, limit: Number(url.searchParams.get("limit")) || undefined }));
  }
  if (req.method === "POST" && p === "/api/notifications/read") {
    // The only write: a notification is unread or read, and nothing is deleted from here.
    const ids = body.all === true ? "all" : Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
    const changed = await db.markNotificationsRead(ids);
    return json({ ok: true, changed });
  }
  if (req.method === "GET" && p === "/api/health/live") {
    // This machine's 15 s samples (server/liveMetrics.ts), at most the last 6 hours. In memory on the
    // machine itself, so `?instance=` forwards like /api/health.
    return json(liveAnswer(historyHours(url.searchParams.get("hours")), { sliceMaxGb: sliceMaxGbHere() }));
  }
  if (req.method === "GET" && p === "/api/machine") {
    // `orca machine`: the same ring, its now / 5 min / 1 h windows and the heavy queue's counts.
    return json(machineReport(db.instanceName()));
  }
  if (req.method === "GET" && p === "/api/health/history") {
    // An instance's recorded vitals (instance_metric), oldest first — read from Postgres, so either
    // instance answers for either, even when the one asked about is down.
    return json(await db.metricHistory(url.searchParams.get("instance") || db.instanceName(), historyHours(url.searchParams.get("hours"))));
  }
  if (req.method === "GET" && p === "/api/usage/local") {
    // What usageAcrossInstances fetches from a PEER: this host's own reading, unmerged.
    return json(await usage());
  }
  if (req.method === "GET" && p === "/api/usage") {
    // Claude (OAuth usage endpoint) + Codex (local app-server) both expose read-only rate-limit
    // windows from the CLI's login. The Cursor CLI exposes no such endpoint — `about`/`status` report
    // only auth + subscription tier, no utilization — so there is deliberately no Cursor usage here.
    // Usage belongs to the Claude ACCOUNT, not the machine answering — merged across every reachable
    // instance (usageAcrossInstances), the freshest OK reading per login winning over whichever host
    // the browser happens to be pointed at.
    return json(await usageAcrossInstances(cfg.instances, db.instanceName(), cfg.orchestratorOn));
  }
  if (req.method === "POST" && p === "/api/usage/profile") {
    // Hydra state is PER HOST — not in DATABASE_ONLY, so an explicit ?instance= (or body.instance)
    // forwards to that machine via the ordinary placement path above and applies there only.
    // Omitted (the card's switch), it is one decision for the account: applied on every host that
    // has the login (setProfileEnabledEverywhere).
    const name = String(body.name ?? "");
    if (!name) return json({ error: "name required" }, 400);
    const explicit = Boolean(body.instance ?? url.searchParams.get("instance"));
    try {
      return json({ profiles: explicit ? await setProfileEnabled(name, Boolean(body.enabled)) : await setProfileEnabledEverywhere(name, Boolean(body.enabled), cfg.instances, db.instanceName(), cfg.orchestratorOn) });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  if (req.method === "POST" && p === "/api/usage/refresh") {
    // Same per-host placement as /api/usage/profile above — forced when an explicit ?instance=
    // names another machine, answered here otherwise. Fixes a "token stale" row without SSH: re-reads
    // usage and, if the token lapsed, renews it with one minimal launch (server/usage.ts).
    const name = String(body.name ?? "");
    if (!name) return json({ error: "name required" }, 400);
    try {
      return json({ profiles: await refreshProfile(name, { host: db.instanceName() }) });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  if (req.method === "GET" && p === "/api/diagnostics") {
    // Efficiency report over the run ledger + process metrics. `?format=text` for the terminal.
    const report = summarize(ledger.all(), metrics(), await routingInfo(), preview.lastReapReport(), db.migrationReport());
    return url.searchParams.get("format") === "text"
      ? new Response(renderText(report), { headers: { "content-type": "text/plain; charset=utf-8" } })
      : json(report);
  }
  if (req.method === "GET" && p === "/api/config/document") {
    // The stored document, paths still templated — what a settings UI edits and what you'd paste
    // into another machine.
    return json(await configDocument());
  }
  if (req.method === "PUT" && p === "/api/config/document") {
    // Paste-a-document, wrangler style: the whole config is the unit, so repos absent from it are
    // removed. Invalid input is REJECTED with every problem listed — never half-applied.
    const { config, errors } = parseConfigDocument(body.config ?? body);
    if (!config) return json({ errors }, 400);
    // The web terminal's flag is NOT part of a pasted document: only Settings' own route sets it.
    // Nor is the server identity: a document copied from another server must not rename this one.
    const { serverIdentity: _pasted, ...pasted } = config;
    await saveConfigDocument({ ...pasted, ...(cfg.terminal ? { terminal: cfg.terminal } : {}), ...(cfg.serverIdentity ? { serverIdentity: cfg.serverIdentity } : {}) });
    return json({ ok: true, repos: config.repos.map((r) => r.name) });
  }
  if (req.method === "POST" && p === "/api/config/instance-rate") {
    // Settings' Machine cost: one instance's USD/hour (null clears it, back to the IMDS estimate / 0).
    const instance = typeof body.instance === "string" ? body.instance.trim() : "";
    const usd = body.hourlyUsd === null || body.hourlyUsd === "" ? null : Number(body.hourlyUsd);
    if (!instance || (usd !== null && !(Number.isFinite(usd) && usd >= 0))) return json({ error: "instance and a non-negative hourlyUsd (or null) are required" }, 400);
    await db.setInstanceHourlyUsd(instance, usd);
    invalidateConfig();
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/config/identity") {
    // Settings' Server identity: this server's display name and theme colour. Empty fields clear.
    const problems = serverIdentityProblems({ name: body.name || undefined, color: body.color || undefined });
    if (problems.length) return json({ error: problems.join("; ") }, 400);
    await setServerIdentity(identityUpdate(body.name, body.color));
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/config/ui") {
    // Settings' Board view row: show or hide the Board view for every browser.
    if (typeof body.showBoard !== "boolean") return json({ error: "showBoard (true or false) is required" }, 400);
    await setUiOptions({ showBoard: body.showBoard });
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/config/repo-check") {
    // Settings' Repos rows: where a repo's check gate runs (this box, or GitHub CI).
    const repoName = typeof body.repo === "string" ? body.repo : "";
    if (!repoName || !REPO_CHECKS.includes(body.check)) return json({ error: `repo and check (${REPO_CHECKS.join(" or ")}) are required` }, 400);
    try {
      await setRepoCheck(repoName, body.check);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/config/terminal") {
    // Settings' Terminal row: one instance's web terminal on or off. It hands out a shell, so it is
    // gated like the terminal itself — the owner only, never a cross-origin page.
    const gate = await terminalOwner(req, cfg);
    if (gate) return gate;
    const instance = typeof body.instance === "string" ? body.instance.trim() : "";
    if (!instance || typeof body.on !== "boolean") return json({ error: "instance and on (true or false) are required" }, 400);
    await setInstanceTerminal(instance, body.on);
    console.log(`orca: terminal ${body.on ? "enabled" : "disabled"} instance=${instance} at=${new Date().toISOString()}`);
    return json({ ok: true });
  }
  if (req.method === "GET" && p === "/api/config") {
    const available = AGENT_PROVIDERS.filter((provider) => Boolean(Bun.which(providerBinary(provider))));
    const repos = await Promise.all(cfg.repos.map(async (r) => ({
      name: r.name, baseBranch: r.baseBranch, slackChannel: r.slackChannel, prLabels: r.prLabels,
      previewLabel: r.previewLabel,
      check: r.check ?? "local", // Settings' Repos rows: the check gate
      mergePolicy: r.mergePolicy, // so the actions bar can show Merge when green disabled with the queue's own refusal
      hasRemote: await git.hasRemote(r.repoPath),
      owner: (await git.remoteNameWithOwner(r.repoPath).catch(() => "")).split("/")[0] || undefined, // the switcher prefixes it when repos span accounts
      defaultModel: modelFor(cfg, r), // what an unpinned card runs on (Claude), so the picker can show it
      // Opt-ins travel to the client so it can hide what the bridge would refuse — the bridge still
      // enforces, because a tab open since before a change would otherwise offer the old actions.
      features: featuresOf(r),
      providers: providersFor(r, available),
    })));
    const agentProviders = available;
    // apiPort lets the browser open the terminal WebSocket straight at the bridge — the Vite dev proxy
    // (Bun runtime) can't forward a WS upgrade. In the built app this equals the page's own port.
    // This instance's name and the others', so the New-draft box can place a workstream and a card
    // can say where it lives. `runsOn` is each repo's default placement.
    return json({
      repos: repos.map((r, i) => ({ ...r, runsOn: cfg.repos[i]!.runsOn })),
      staleHours: cfg.staleHours, agentProviders, apiPort: API_PORT,
      instance: db.instanceName(), instances: Object.keys(cfg.instances ?? {}),
      instanceHourlyUsd: cfg.instanceHourlyUsd ?? {},
      terminal: cfg.terminal ?? {},
      // Whether this bridge holds a transcription key, so the composer shows its mic. Never the key.
      voice: voice.voiceAvailable(),
      // Console options for every browser: the Board view is on unless the document says false.
      ui: { showBoard: cfg.ui?.showBoard !== false },
      // Server keys (shared/serverKeys.ts): per feature, whether THIS bridge's environment has its
      // variables (`configured`), else which ones it `needs`. Names only, never a value.
      serverKeys: serverFeatures(process.env),
      // Each machine's address: the terminal panel connects to a machine's own bridge directly (a
      // bridge never relays another machine's shell). Tailnet addresses, no secret.
      instanceUrls: cfg.instances ?? {},
      // `ok`, or `unreachable since <iso>`: the bridge serves (and runs agents) without the database,
      // from the last good config, journaling history until it is back.
      database: db.databaseStatus(),
      // Which bridge answered — a branch preview labels itself with it (BridgeLabel), so a number
      // read from main's bridge is never mistaken for the branch's.
      bridge: bridgeInfo(),
    });
  }
  // The orchestrator's verbs over HTTP, so an orchestrator on one instance can spawn / send /
  // address on another: these go through the same placement forwarding as every repo route.
  if (req.method === "POST" && p === "/api/workstreams/move") {
    // Move a workstream's worktree to another instance (verbs.moveWorkstream). Placement forwards
    // this to the instance that holds it now; the target adopts over HTTP.
    try { return json(await verbs.moveWorkstream(cfg, repo, String(body.branch), String(body.to))); }
    catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 409); }
  }
  if (req.method === "POST" && p === "/api/workstreams/hide") {
    // Hide a card (until = ms), archive it (HIDDEN_FOREVER) or show it again (null). Only the
    // database changes: the agent, worktree, branch, PR and queue stay as they are.
    const until = body.until === null || body.until === undefined ? null : Number(body.until);
    if (!body.branch) return json({ error: "branch is required" }, 400);
    if (until !== null && (!Number.isFinite(until) || until <= Date.now())) return json({ error: "until must be a future time (ms) or null" }, 400);
    await db.setHidden(repo.name, String(body.branch), until === null ? null : Math.min(until, HIDDEN_FOREVER));
    return json({ ok: true, hiddenUntil: until });
  }
  if (req.method === "POST" && p === "/api/workstreams/archive") {
    // `orca archive` for a workstream living here, sent by the orchestrator's instance. Placement
    // forwards it to the instance holding the worktree, which is the only one that can remove it.
    await verbs.archiveWorkstream(repo, String(body.branch));
    return json({ ok: true, instance: db.instanceName() });
  }
  if (req.method === "POST" && p === "/api/workstreams/stop") {
    // `orca stop` for a workstream living here. Placement forwards it to the instance holding the
    // worktree, which is the only one that can find and stop the running process.
    const r = await verbs.stopWorkstream(repo, String(body.branch), { dropQueue: Boolean(body.dropQueue) });
    return json({ ...r, instance: db.instanceName() });
  }
  if (req.method === "POST" && p === "/api/workstreams/spawn") {
    const ws = await verbs.createWorkstream(cfg, repo, { prompt: String(body.prompt ?? ""), title: body.title, model: body.model, fields: { orchestrated: true, ...(body.grantScope ? { grantScope: body.grantScope } : {}) }, origin: body.origin, ...bodySecrets(body.secrets) });
    return json({ ...ws, instance: db.instanceName() });
  }
  if (req.method === "POST" && p === "/api/workstreams/followup") {
    if (typeof body.model === "string") await db.patchEnrichment(repo.name, String(body.branch), { preferredModel: body.model, preferredProvider: providerOfModel(body.model) });
    // The orchestrator's own GitHub-free lookup (server/orchestrator.ts's `send`), carried across
    // the instance hop so a cross-instance send still gets the PR-sync instruction.
    // `sender`: the agent whose `orca send` this is, recorded on a queued row (`orca send --replace`).
    const sender = bodySender(body.sender);
    const r = await verbs.followUp(cfg, repo, String(body.branch), { instruction: String(body.instruction ?? ""), origin: body.origin, prNumber: typeof body.prNumber === "number" ? body.prNumber : undefined, ...(sender ? { sender } : {}), ...bodySecrets(body.secrets) });
    await db.patchEnrichment(repo.name, String(body.branch), { orchestrated: true });
    return json({ ...r, instance: db.instanceName() });
  }
  if (req.method === "POST" && p === "/api/conflicts/settle") {
    // The board's Address PR / Resolve conflicts call this first: a changelog-only conflict is merged,
    // unioned and pushed here, and the agent is asked only about what's left.
    if (!body.branch) return json({ error: "branch required" }, 400);
    return json(await verbs.settleConflict(repo, String(body.branch)));
  }
  if (req.method === "GET" && p === "/api/shots") {
    return json(workstreamShots(await db.turns(repo.name, url.searchParams.get("branch") ?? "")));
  }
  // `orca pr-shots`: the workstream's newest reported screenshots into its open PR's description.
  // Run where the worktree lives — the shots are files on that instance's disk.
  if (req.method === "POST" && p === "/api/prs/shots") {
    return json(await prShots.attachPrShots(repo, String(body.branch), { pr: body.pr ? Number(body.pr) : undefined }));
  }
  if (req.method === "POST" && p === "/api/workstreams/address") {
    const sender = bodySender(body.sender);
    const r = await verbs.addressPr(cfg, repo, String(body.branch), { origin: body.origin, ...(sender ? { sender } : {}) });
    await db.patchEnrichment(repo.name, String(body.branch), { orchestrated: true });
    return json({ ...r, instance: db.instanceName() });
  }
  if (req.method === "POST" && p === "/api/workstreams") {
    // The selected provider summarises the prompt into a short title (falls back locally); jitter suffix
    // (à la Claude Code branch names) keeps names collision-resistant.
    const provider = body.provider ?? "claude";
    if (!isAgentProvider(provider)) return json({ error: `unsupported agent provider: ${provider}` }, 400);
    if (!providerAllowed(repo, provider)) return notEnabled(repo, `The ${provider} agent`);
    const title = (featuresOf(repo).aiTitles ? await agent.summarize(provider, body.prompt) : undefined)
      ?? titleFromPrompt(body.prompt);
    return json({ ...(await newWorktree(repo, title)), title, instance: db.instanceName() });
  }
  if (req.method === "GET" && p === "/api/summary") {
    const wt = url.searchParams.get("worktree");
    if (!wt) return json({ error: "worktree required" }, 400);
    // A branch with a PR is measured against that PR's target, not the repo default — otherwise a
    // stacked PR's card diffstat counts the whole stack while its detail page counts only its own.
    return json(await git.changeSummary(wt, await git.resolveBase(repo.repoPath, baseParam(url) ?? repo.baseBranch)));
  }
  if (req.method === "GET" && p === "/api/diff") {
    const wt = url.searchParams.get("worktree");
    if (!wt) return json({ error: "worktree required" }, 400);
    return json({ diff: await git.worktreeDiff(wt, await git.resolveBase(repo.repoPath, repo.baseBranch)) });
  }
  if (req.method === "POST" && p === "/api/promote") {
    const provider = body.provider ?? "claude";
    if (!isAgentProvider(provider)) return json({ error: `unsupported agent provider: ${provider}` }, 400);
    if (!providerAllowed(repo, provider)) return notEnabled(repo, `The ${provider} agent`);
    // No body from the UI → resume the implementation agent to fill the repo template (or Orca's
    // default) from its full task context and the final diff. Invalid output blocks PR creation.
    const base = await git.resolveBase(repo.repoPath, repo.baseBranch);
    // With AI descriptions off, Promote costs nothing and blocks on nothing: the body is the repo's
    // template or its commit list. That's the difference between a ~60s Promote and an instant one.
    const describe = featuresOf(repo).aiPrDescription
      ? resolvePrDescription(provider, body.worktreePath, base, {
          provided: body.body, outcome: body.outcome, sessionId: body.sessionId, task: body.task,
        })
      : git.resolvePrBody(body.worktreePath, base, body.body);
    const [, prBody] = await Promise.all([
      git.pushBranch(body.worktreePath, body.branch), // the branch must exist on origin for `gh pr create`
      describe,
    ]);
    const pr = await gh.createPr(body.worktreePath, {
      title: body.title, body: prBody, base: repo.baseBranch, head: body.branch, draft: body.draft,
    });
    if (body.labels?.length) await gh.addLabel(repo.repoPath, pr.number, body.labels.join(",")).catch(() => {});
    void prShots.attachPrShots(repo, body.branch, { pr: pr.number }).catch((e) => console.warn(`orca: PR #${pr.number} screenshots: ${(e as Error).message}`));
    return json(pr);
  }
  if (req.method === "GET" && p === "/api/prs") {
    // The PR lanes: the database's PR state (server/prSync.ts). No GitHub call: the sync job feeds the
    // table and raises the CI / conflict notifications from its diffs.
    return json(await prSync.openPrs(repo));
  }
  if (req.method === "GET" && p === "/api/prs/merged") {
    // `since` is the client's local midnight in ms — see prSync.mergedPrs.
    const since = Number(url.searchParams.get("since"));
    const merged = await prSync.mergedPrs(repo, Number.isFinite(since) && since > 0 ? since : undefined);
    // The browser has no git, so `headBehindPr` (mergedPrIsHistory's reuse-vs-behind fact) is
    // computed here, where the repo is actually checked out, and shipped down on each row.
    const heads = new Map((await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).map((w) => [w.branch, w.head]));
    return json(await Promise.all(merged.map(async (m) => {
      const head = heads.get(m.branch);
      if (!head || !m.headSha || head === m.headSha) return m;
      return { ...m, headBehindPr: await git.isAncestor(repo.repoPath, head, m.headSha, m.branch) };
    })));
  }
  const commentsMatch = p.match(/^\/api\/prs\/(\d+)\/comments$/);
  if (req.method === "GET" && commentsMatch) {
    // Conversation comments newer than `since` (ISO) — the agent decides what needs a response.
    return json(await gh.conversationComments(repo.repoPath, Number(commentsMatch[1]), url.searchParams.get("since") || undefined));
  }
  const reviewEvidenceMatch = p.match(/^\/api\/prs\/(\d+)\/review-evidence$/);
  if (req.method === "GET" && reviewEvidenceMatch) {
    return json(await gh.reviewEvidence(repo.repoPath, Number(reviewEvidenceMatch[1])));
  }
  const reviewSignalMatch = p.match(/^\/api\/prs\/(\d+)\/review-signal$/);
  if (req.method === "GET" && reviewSignalMatch) {
    return json(await gh.reviewSignal(repo.repoPath, Number(reviewSignalMatch[1])));
  }
  const ciEvidenceMatch = p.match(/^\/api\/prs\/(\d+)\/ci-evidence$/);
  if (req.method === "GET" && ciEvidenceMatch) {
    return json(await gh.ciEvidence(repo.repoPath, Number(ciEvidenceMatch[1])));
  }
  if (req.method === "GET" && p === "/api/prs/review") {
    return json(await gh.listReviewPrs(repo.repoPath)); // coworker PRs (the review queue)
  }
  const detailMatch = p.match(/^\/api\/prs\/(\d+)$/);
  if (req.method === "GET" && detailMatch) {
    return json(await gh.prDetail(repo.repoPath, Number(detailMatch[1])));
  }
  const diffMatch = p.match(/^\/api\/prs\/(\d+)\/diff$/);
  if (req.method === "GET" && diffMatch) {
    return json({ diff: await gh.prDiff(repo.repoPath, Number(diffMatch[1])) });
  }
  if (req.method === "POST" && p === "/api/prs/merge-when-green") {
    // Mark (or with `cancel`, unmark) a PR merge-when-green — the PR menu's and `orca merge`'s route.
    try {
      const pr = body.pr === undefined ? undefined : Number(body.pr);
      return json({ text: await orchestrator.mergeWhenGreen(cfg, repo, { pr, branch: body.branch, small: Boolean(body.small), by: body.by, cancel: Boolean(body.cancel) }) });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
  if (req.method === "POST" && p === "/api/merge") {
    // The merge guard reads the PR's row, read from GitHub just now (the sync job's refresh).
    await prSync.refresh(repo, [body.pr]).catch(db.logUnlessDown(`orca: PR #${body.pr} refresh failed`));
    const status = await prSync.prByNumber(repo, body.pr);
    if (!status) return json({ error: `Can't merge — PR #${body.pr} is not known yet; try again in a minute` }, 409);
    if (!mergeSafe(status)) {
      const why = status.mergeable === "CONFLICTING" ? "has merge conflicts"
        : status.ciStatus === "failing" ? "CI is failing"
        : status.ciStatus === "pending" ? "CI is still running — use auto-merge to merge once it passes"
        : "isn't ready to merge";
      return json({ error: `Can't merge — PR ${why}`, status }, 409);
    }
    await gh.mergePr(repo.repoPath, body.pr);
    if (body.branch) await db.archive(repo.name, body.branch); // finished, not forgotten — the chat history stays
    if (body.worktreePath) await git.removeWorktree(repo.repoPath, body.worktreePath, `merge PR #${body.pr}`).catch(() => {});
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/prs/close") {
    await gh.closePr(repo.repoPath, body.pr); // abandon without merging
    if (body.worktreePath) {
      agent.stop(body.worktreePath);
      await agent.killInWorktree(body.worktreePath);
      preview.stop(body.worktreePath, true); // teardown: drop this preview's DB
      await git.removeWorktree(repo.repoPath, body.worktreePath, `close PR #${body.pr}`).catch(() => {});
    }
    if (body.branch) await git.deleteBranch(repo.repoPath, body.branch);
    if (body.branch) await db.archive(repo.name, body.branch);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/preview") {
    if (!featuresOf(repo).previews) return notEnabled(repo, "Previews");
    const svcs = await startPreview(cfg, repo, body.key, body.worktree, typeof body.branch === "string" ? body.branch : undefined);
    void publishPreviews();
    return json(svcs);
  }
  if (req.method === "POST" && p === "/api/preview/master") {
    if (!featuresOf(repo).previews) return notEnabled(repo, "Previews");
    // "Test master": spin up a preview of the base branch itself, in a detached worktree of the
    // latest base. Same machinery as a branch preview (copy env, link node_modules, start services),
    // keyed by the worktree path — so status/stop go through the existing /api/preview endpoints.
    const { worktreePath } = await git.baseWorktree(repo.repoPath, repo.worktreeRoot, repo.baseBranch);
    await git.copyToWorktree(repo.repoPath, worktreePath, repo.copyToWorktree);
    await git.linkToWorktree(repo.repoPath, worktreePath, repo.linkToWorktree);
    await preview.start(worktreePath, worktreePath, repo.previewServices, cfg.portRange, { https: repo.previewSecureContext === true });
    void publishPreviews();
    const host = preview.ownerHost(cfg.instances, db.instanceName());
    void notify.watchPreview({ key: worktreePath, repo: repo.name, title: `${repo.name} ${repo.baseBranch}`, host });
    return json({ worktreePath, svcs: await preview.status(worktreePath, host) });
  }
  if (req.method === "GET" && p === "/api/previews") {
    // Every instance's running previews (not repo-scoped): this one's live, the others' published.
    // Forward the others' previews here only for a page served from localhost (the Host it asked
    // for — Vite's proxy keeps it): a phone, or anyone pointed at the box, opens the owner's url.
    return json(await verbs.previewRows(cfg, { loopback: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) }));
  }
  if (req.method === "GET" && p === "/api/preview") {
    const key = url.searchParams.get("key");
    return json(key ? await preview.status(key, preview.ownerHost(cfg.instances, db.instanceName())) : []);
  }
  if (req.method === "POST" && p === "/api/preview/stop") {
    preview.stop(body.key, true); // teardown: drop this preview's DB
    notify.forgetPreview(String(body.key ?? "")); // a preview you stopped mid-boot is not a failed one
    // The placement goes with it, so a refreshed page stops looking for it here.
    await db.clearPreviewPlacement(String(body.key ?? "")).catch((e) => console.error("orca: preview placement clear failed", e));
    void publishPreviews();
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/slack") {
    // The one Slack path for every provider: post the message VERBATIM from your identity via
    // chat.postMessage (SLACK_TOKEN). No model, no per-agent branching — deterministic and instant.
    // A failure surfaces as an error rather than silently degrading, so a post that didn't land is
    // never mistaken for one that did.
    if (!featuresOf(repo).slack) return notEnabled(repo, "Slack posting");
    if (!repo.slackChannel) return json({ error: "no Slack channel configured for this repo" }, 400);
    const r = await slackPost(repo.slackChannel, String(body.text ?? ""));
    if (!r.ok) return json({ error: `Slack post failed: ${r.error ?? "unknown error"}` }, 502);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/handoff") {
    // Write the portable-transcript seed for an interactive cross-provider handoff; Copy CLI `cat`s it.
    return json({ path: writeHandoffFile(repo.name, String(body.branch), String(body.content ?? "")) });
  }
  if (req.method === "POST" && p === "/api/worktrees/adopt") {
    const wt = await git.adoptWorktree(repo.repoPath, repo.worktreeRoot, body.branch);
    await git.copyToWorktree(repo.repoPath, wt.worktreePath, repo.copyToWorktree);
    await git.linkToWorktree(repo.repoPath, wt.worktreePath, repo.linkToWorktree);
    return json(wt);
  }
  if (req.method === "POST" && p === "/api/worktrees/sync") {
    // Pull remote work down: fetch once, fast-forward each worktree to its upstream (never forces).
    return json(await git.syncWorktrees(repo.repoPath, repo.worktreeRoot));
  }
  if (req.method === "POST" && p === "/api/worktrees/remove") {
    await removeWorktree(repo, body.worktreePath, body.branch, Boolean(body.deleteBranch), "discard route"); // never deletes a branch with an open PR
    return json({ ok: true });
  }
  if (req.method === "GET" && p === "/api/agents") {
    countAgentPoll();
    // Queued messages live in the shared database, so the count is attached here for every row —
    // this instance's worktrees and the others' alike — rather than published with stale inventory.
    const [rows, queued] = await Promise.all([agentRows(repo), db.queuedCounts(repo.name).catch(() => new Map<string, number>())]);
    return json(rows.map((r) => ({ ...(r as Record<string, unknown>), queued: queued.get((r as { branch: string }).branch) ?? 0 })));
  }
  if (req.method === "POST" && p === "/api/prs/label") {
    await gh.addLabel(repo.repoPath, body.pr, repo.previewLabel ?? "preview");
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/prs/ready") {
    await gh.markReady(repo.repoPath, body.pr);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/prs/auto-merge") {
    if (!featuresOf(repo).autoMerge) return notEnabled(repo, "Auto-merge");
    try {
      // GitHub merges once checks + reviews pass; a PR GitHub says is already clean to merge is
      // merged directly instead (`merged: true`), so the reply says "merged now", not "enabled".
      const { merged } = await gh.enableAutoMerge(repo.repoPath, body.pr);
      return json(merged ? { ok: true, merged: true, text: `Merged PR #${body.pr} now. It was already clean to merge.` } : { ok: true });
    } catch (e) {
      // The repo disallows GitHub's own auto-merge and the PR isn't safe to merge now: queue it in
      // Orca's own merge-when-green queue instead. This is Finn's own click, so the mergePolicy that
      // limits what the orchestrator may merge on its own does not apply (bypassPolicy).
      if (!(e instanceof gh.AutoMergeNotAllowed)) throw e;
      const text = await mergeQueue.request(cfg, repo, { pr: body.pr }, { by: "user", bypassPolicy: true });
      return json({ ok: true, queued: true, text });
    }
  }
  if (req.method === "POST" && p === "/api/prs/disable-auto-merge") {
    await gh.disableAutoMerge(repo.repoPath, body.pr); // cancel the queued auto-merge
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/prs/draft") {
    await gh.convertToDraft(repo.repoPath, body.pr);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/merge-local") {
    await git.mergeLocal(repo.repoPath, repo.baseBranch, body.branch);
    if (body.branch) await db.archive(repo.name, body.branch);
    if (body.worktreePath) await git.removeWorktree(repo.repoPath, body.worktreePath, "merge-local").catch(() => {});
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/agents/run") {
    const provider = body.provider ?? "claude";
    if (!isAgentProvider(provider)) return json({ error: `unsupported agent provider: ${provider}` }, 400);
    if (!providerAllowed(repo, provider)) return notEnabled(repo, `The ${provider} agent`);
    if (agent.isRunning(body.worktreePath)) {
      // Queued rather than refused: the run in flight finishes and this goes next, exactly as a
      // follow-up typed mid-run does (see /api/agent below) — a board action landing on a busy
      // worktree is a double-click or a race, not an error.
      if (body.branch) {
        const queued = await db.queueMessage({
          repo: repo.name, branch: body.branch, worktreePath: body.worktreePath,
          instruction: body.instruction ?? body.prompt, attachments: body.attachments ?? [], provider,
        });
        return json({ status: "queued", queued });
      }
      return json({ error: "an agent is already running for this worktree" }, 409);
    }
    const receipt = await agent.runAgent(body.worktreePath, body.prompt, {
      ...launchOptions(cfg, repo, provider, body.model, body.branch ? (await db.enrichment(repo.name))[body.branch] : undefined),
      resume: body.resume, history: body.history, handoffFrom: body.handoffFrom, branch: body.branch,
      action: body.action, evidenceChars: body.evidenceChars, instruction: body.instruction,
    });
    return json(receipt);
  }
  if (req.method === "POST" && (p === "/api/agent" || p === "/api/claude")) {
    // Generic action in a worktree (or the repo for repo-level actions). Keep /api/claude as a
    // compatibility alias for older clients; it always selects Claude unless provider is explicit.
    const provider = body.provider ?? "claude";
    if (!isAgentProvider(provider)) return json({ error: `unsupported agent provider: ${provider}` }, 400);
    if (!providerAllowed(repo, provider)) return notEnabled(repo, `The ${provider} agent`);
    // Older messages still queued on an idle worktree go first (verbs.followUp's rule): this one
    // queues behind them, and the queue drains in order.
    const behind = Boolean(body.branch && body.worktree) && !agent.isRunning(body.key)
      && (await db.queuedMessages(repo.name, body.branch).catch(() => [])).length > 0;
    if (agent.isRunning(body.key) || behind) {
      // Any action landing on a busy worktree (a typed follow-up, Address PR, Resolve conflicts,
      // Retry, Fix) is QUEUED rather than refused — the composer already invited exactly that ("the
      // agent is working — queue the next instruction"), and this route used to 409 every other
      // board action, losing the message. The CLI's `address`/`send` queue the same way (verbs.ts).
      if (body.branch && body.worktree) {
        const queued = await db.queueMessage({
          repo: repo.name, branch: body.branch, worktreePath: body.worktree,
          instruction: body.instruction ?? body.prompt, attachments: body.attachments ?? [], provider,
        });
        if (behind) await agent.drainQueue(body.key, repo.name, body.branch);
        return json({ status: "queued", queued });
      }
      return json({ error: "an agent is already running for this worktree" }, 409);
    }
    const cwd = body.worktree || repo.repoPath;
    // Which Claude LOGIN runs this is hydra's decision (the `claude` on PATH is its shim); a resume
    // works on any login because hydra shares sessions between them. Orca just launches.
    const receipt = await agent.launch(body.key, cwd, body.prompt, {
      ...launchOptions(cfg, repo, provider, body.model, body.branch ? (await db.enrichment(repo.name))[body.branch] : undefined),
      resume: body.resume, history: body.history, handoffFrom: body.handoffFrom, branch: body.branch,
      action: body.action, evidenceChars: body.evidenceChars, instruction: body.instruction,
    });
    return json(receipt);
  }
  if (req.method === "GET" && p === "/api/enrichment") {
    // What git/gh can't recover about a branch — prompt, title, provider/session pointer, follow
    // state, Slack timestamps. Lived in localStorage until it outgrew a 5MB shared bucket.
    // With the database down: the last copy it gave, with the queued patches over it.
    const { data, degraded } = await outbox.enrichment(repo.name);
    return degraded ? degradedJson(data) : json(data);
  }
  if (req.method === "POST" && p === "/api/enrichment") {
    if (!body.branch) return json({ error: "branch required" }, 400);
    const { queued } = await outbox.patchEnrichment(repo.name, body.branch, body.fields ?? {}); // queued while the database is down
    return json({ ok: true, ...(queued ? { queued: true, dbUnavailable: true } : {}) });
  }
  if (req.method === "POST" && p === "/api/suggest-title") {
    if (!featuresOf(repo).aiTitles) return notEnabled(repo, "AI titles");
    // AI-name a card for the rename flow. Prefer the original task prompt; for a PR with no Orca
    // prompt (adopted / opened outside Orca — the "broken title" case), summarise its title + body.
    const provider = body.provider ?? "claude";
    if (!isAgentProvider(provider)) return json({ error: `unsupported agent provider: ${provider}` }, 400);
    if (!providerAllowed(repo, provider)) return notEnabled(repo, `The ${provider} agent`);
    // Name from the best signal available: the original task prompt, else a PR's title+body (adopted
    // PRs), else the branch's own commit subjects (a local card with work but no Orca prompt), and
    // finally the branch name — so a local card can always be named rather than erroring.
    let context = String(body.prompt ?? "").trim();
    if (!context && body.pr) {
      const d = await gh.prDetail(repo.repoPath, body.pr).catch(() => null);
      if (d) context = `${d.title}\n\n${d.body}`.trim();
    }
    if (!context && body.worktreePath) {
      const s = await git.changeSummary(body.worktreePath, repo.baseBranch).catch(() => null);
      if (s?.commits.length) context = s.commits.map((c) => c.subject).join("\n");
    }
    if (!context && body.branch) context = String(body.branch).replace(/[-_/]+/g, " ").trim(); // last resort
    if (!context) return json({ error: "no context to name from" }, 400);
    return json({ title: (await agent.summarize(provider, context)) ?? titleFromPrompt(context) });
  }
  if (req.method === "POST" && p === "/api/rename") {
    const title = String(body.title ?? "").trim();
    if (!body.branch || !title) return json({ error: "branch and title required" }, 400);
    if (body.pr) await gh.editTitle(repo.repoPath, body.pr, title); // PR title is the card title; make it stick on GitHub
    await outbox.patchEnrichment(repo.name, body.branch, { title }); // record it locally too (shown for pre-PR locals)
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/enrichment/import") {
    // One-shot adoption of a browser's pre-DB localStorage, transcripts included. Idempotent: it
    // only fills workstreams the DB doesn't already own.
    return json({ imported: await db.importEnrichment(body.entries ?? []) });
  }
  if (req.method === "GET" && p === "/api/turns") {
    // The durable conversation for a branch — written server-side at run start/exit, so it survives
    // a bridge restart, a closed tab, and follow-ups that land faster than the client polls.
    const branch = url.searchParams.get("branch");
    if (!branch) return json({ error: "branch required" }, 400);
    // Paged when the client asks for a page (`limit`, and `before` = the cursor the previous page
    // returned): the newest `limit` turns as `{ turns, older }`. Without `limit` the whole
    // conversation comes back as a plain array, as it always did — an older client keeps working.
    // The orchestrator's conversation is hundreds of turns; a chat opens on its tail and fetches
    // older pages as you scroll up.
    const pageSize = Number(url.searchParams.get("limit")) || 0;
    const before = url.searchParams.get("before") ?? undefined;
    // With the database unreachable the conversation is what this machine journaled (server/outbox.ts)
    // — the live run included — flagged `dbUnavailable` so the chat says it will sync later.
    let page: db.TurnPage | null = null, turns: AgentTurn[], degraded = false;
    try {
      page = pageSize ? await db.turnPage(repo.name, branch, { limit: pageSize, before }) : null;
      turns = page ? page.turns : await db.turns(repo.name, branch);
    } catch (e) {
      if (!(e instanceof db.DbUnavailable)) throw e;
      degraded = true;
      page = pageSize ? { turns: [], older: null } : null;
      turns = [];
    }
    // Journaled turns the replay hasn't landed yet belong at the newest end.
    if (!before) turns = outbox.mergeTurns(turns, repo.name, branch);
    if (page) page.turns = turns;
    // Each turn carries its recorded steps (the agent's thought process) — for the NEWEST
    // `STEPS_FOR_TURNS` turns, in ONE query. Older turns come without; the chat fetches a turn's
    // steps when you unfold it (/api/turns/steps from seq 0). A 300-turn conversation used to mean
    // 300 queries and megabytes on every open, and the database may be on the other machine now.
    // An older PAGE comes with no steps at all — its turns are finished, and unfolding fetches them.
    // A paged request is the chat opening: steps ride along for the newest STEPS_FOR_PAGE turns only
    // (the running one, and the few you'd unfold without scrolling); the 40-turn attachment was
    // 450 KB of the orchestrator's 620 KB first page.
    const limit = Number(url.searchParams.get("steps")) || (page ? STEPS_FOR_PAGE : STEPS_FOR_TURNS);
    const recent = page && url.searchParams.get("before") ? [] : turns.slice(-limit);
    const bySteps = degraded ? new Map<string, { seq: number; step: db.Fields }[]>() : await db.stepsForRuns(recent.map((t) => t.id));
    for (const t of recent) {
      const numbered = bySteps.get(t.id) ?? [];
      if (numbered.length) {
        t.steps = numbered.map((n) => n.step as unknown as AgentStep);
        t.stepSeq = numbered[numbered.length - 1]!.seq; // where the live tail resumes from
      }
    }
    // The full prompt (instruction + scaffolding + the orchestrator's board snapshot and notes) is
    // never shown: the chat renders `instruction`, and falls back to trimming the prompt only for
    // turns recorded before the instruction was stored. For the orchestrator's 375 turns the prompts
    // were 3.6 MB of a 5.3 MB response — seconds over the tailnet, for nothing on screen.
    // Files the message carried, read off the stored prompt (an agent chat's instruction is just the
    // typed text; the references live in the prompt, which is blanked next) — the chat shows them.
    for (const t of turns) {
      const files = attachmentRefs(`${t.instruction ?? ""}\n${t.prompt}`);
      if (files.length) t.attachments = files;
      // The files the agent's reply names (a `shot: <path>` line, an image of an attachment path),
      // linked by id, never copied: the chat draws them like the user's own.
      const named = replyAttachments(t.response ?? "");
      if (named.length) t.replyAttachments = named;
    }
    // The packs the orchestrator made (`orca handoff create`), linked by the id its tool result names:
    // the chat draws a review widget for each. A failed lookup only loses the widgets.
    if (repo.name === ORCHESTRATOR_REPO && !degraded) await handoff.linkTurns(turns).catch(db.logUnlessDown("handoff links"));
    // The forms it asked (`orca ask-form`), linked the same way: the chat draws a form card for each.
    if (repo.name === ORCHESTRATOR_REPO && !degraded) await forms.linkTurns(turns).catch(db.logUnlessDown("form links"));
    // The values it showed (`orca secret show`): the token, checked here; the chat's card reveals it.
    if (!degraded) await secrets.linkTurns(turns).catch(db.logUnlessDown("secret show links"));
    // The request origin of a turn the orchestrator started: its referenced messages, joined (server/origin.ts).
    if (!degraded) await linkOrigins(turns).catch(db.logUnlessDown("origin links"));
    for (const t of turns) if (t.instruction !== undefined) t.prompt = "";
    const body = page ? { turns, older: page.older } : turns;
    return degraded ? degradedJson(body) : json(body);
  }
  if (req.method === "GET" && p === "/api/turns/local") {
    // THIS machine's journaled turns for a branch (server/outbox.ts): what ran while the database
    // was unreachable and hasn't been replayed into it yet. Never forwarded — it is this disk.
    const branch = url.searchParams.get("branch");
    if (!branch) return json({ error: "branch required" }, 400);
    return json({ turns: outbox.turns(repo.name, branch), database: db.databaseStatus() });
  }
  if (req.method === "GET" && p === "/api/queued") {
    const branch = url.searchParams.get("branch");
    if (!branch) return json({ error: "branch required" }, 400);
    const queued = await db.queuedMessages(repo.name, branch);
    // A message queued from the orchestrator's `orca send --attach` carries its attachment refs
    // embedded in the instruction text (withAttachments), not the structured field a browser-originated
    // send fills in separately — union both, like /api/turns does for a turn's prompt.
    for (const m of queued) {
      const embedded = attachments.refsIn(m.instruction);
      if (embedded.length) m.attachments = [...new Set([...m.attachments, ...embedded])];
    }
    return json(queued);
  }
  if (req.method === "POST" && p === "/api/queued/cancel") {
    await db.cancelQueuedMessage(Number(body.id));
    return json({ ok: true });
  }
  if (req.method === "GET" && p === "/api/rooms") {
    // A chat's agent-to-agent messages (docs/design/agent-rooms.md), read off its turns and the
    // named agents' chats. Read only: nothing about routing or delivery changes.
    const branch = url.searchParams.get("branch");
    if (!branch) return json({ error: "branch required" }, 400);
    try { return json({ entries: await rooms.roomEntries(repo.name, branch) }); }
    catch (e) { if (db.isDbError(e)) return json({ entries: [], dbUnavailable: true }); throw e; }
  }
  if (req.method === "GET" && p === "/api/turns/steps") {
    // Catch-up after a dropped stream: the steps recorded since the cursor the client holds. The
    // live path is the stream above; this exists so a reconnect resumes rather than refetching a
    // whole conversation, and it reads Postgres so any instance can answer it.
    const branch = url.searchParams.get("branch");
    const runId = url.searchParams.get("runId");
    if (!branch || !runId) return json({ error: "branch and runId required" }, 400);
    const since = Number(url.searchParams.get("since")) || 0;
    const fresh = await transcript.numbered(runId, { afterSeq: since });
    const turn = outbox.mergeTurns(await db.turns(repo.name, branch).catch((e) => {
      if (e instanceof db.DbUnavailable) return [];
      throw e;
    }), repo.name, branch).find((t) => t.id === runId);
    return json({
      steps: fresh.map((f) => f.step),
      seq: fresh.length ? fresh[fresh.length - 1]!.seq : since,
      // The client stops polling and refetches the conversation once the turn has its outcome.
      finished: Boolean(turn?.finishedAt),
    });
  }
  if (req.method === "POST" && p === "/api/agent/stop") {
    // Stop the run without discarding anything: the worktree, its commits, and the provider session
    // all stay, so a follow-up resumes the same conversation and redirects it. This is the "it's
    // going the wrong way" button — NOT Discard, which reaps the branch.
    if (!body.key) return json({ error: "key required" }, 400);
    // Stop then sends the next queued message at once, as a finished run does.
    const named = await orchestrator.agentByDir(String(body.key));
    const runId = named ? await orchestrator.stop(await loadConfig(), named.name) : await agent.interrupt(body.key);
    if (runId) void notify.stopped(runId); // the centre hears it from here: a stopped run never reaches the run-finished hook
    void typing.check(); // nor do its "typing…" loops: end them here
    return json({ ok: true, runId });
  }
  if (req.method === "GET" && (p === "/api/agent/status" || p === "/api/claude/status")) {
    const key = url.searchParams.get("key");
    if (!key) return json({ error: "key required" }, 400);
    return json(agent.status(key));
  }
  return json({ error: "not found" }, 404);
}

// The files that name the CURRENT build are never cached: the page (which names the hashed bundle),
// version.json (the open tab's "a newer build is deployed" check), the PWA manifest and sw.js (so
// the browser sees a new build's service worker on its next check). The hashed
// assets keep the browser's default caching.
const UNCACHED = new Set(["index.html", "version.json", "manifest.webmanifest", "sw.js"]);
const staticHeaders = (name: string): HeadersInit => ({
  ...(UNCACHED.has(name) ? { "Cache-Control": "no-cache" } : {}),
  ...(name.endsWith(".webmanifest") ? { "Content-Type": "application/manifest+json" } : {}),
});

async function serveStatic(url: URL): Promise<Response> {
  const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const file = Bun.file(DIST + name);
  if (await file.exists()) return new Response(file, { headers: staticHeaders(name) });
  const index = Bun.file(DIST + "index.html");
  if (await index.exists()) return new Response(index, { headers: staticHeaders("index.html") }); // SPA fallback
  return new Response("Orca bridge up. Build the UI with `bun run build`, or use `bun run dev`.");
}

// Bind to localhost ONLY by default. (The keystrokes-into-a-shell WebSocket that made this critical
// is gone, but the bridge still runs agents with repo-granted authority, so it stays off the network
// until there is a deliberate reason — and an ACL — to expose it.) ORCA_BIND lists the addresses to
// listen on, comma-separated: a deployed box binds its tailnet interface; a laptop that another
// instance must reach binds loopback (its own UI, the Vite proxy) AND its tailnet address. Never
// 0.0.0.0, or the same process is also served to whatever café wifi the machine is on.
const BIND = (process.env.ORCA_BIND || "127.0.0.1").split(",").map((h) => h.trim()).filter(Boolean);
for (const hostname of BIND) Bun.serve<terminal.TerminalData>({
  port: API_PORT,
  hostname,
  reusePort: REUSE_PORT,
  // gh calls (esp. list with per-PR detail) can run past Bun's 10s default; give them room so a
  // slow response completes instead of timing out to a confusing empty/errored page.
  idleTimeout: 60,
  // The web terminal's socket (server/terminal.ts) — the only WebSocket the bridge serves.
  websocket: terminal.websocket,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) {
      try { return await serveStatic(url); } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 500); }
    }
    // The terminal runs its own gate (owner + same Origin) and is never a cross-server call.
    if (url.pathname === terminal.PATH) {
      try { return await terminal.upgrade(req, server, { config: loadConfig, here: db.instanceName() }); }
      catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 500); }
    }
    remoteAddr.set(req, server.requestIP(req)?.address);
    const handle = async (): Promise<Response> => {
      try {
        const res = await api(req, url);
        // Every API answer says when it was given without the database, so any caller can tell.
        if (db.unavailableSince() !== null) { try { res.headers.set("x-orca-database", db.databaseStatus()); } catch { /* immutable */ } }
        return res;
      } catch (e) {
        if (e instanceof db.DbUnavailable) return whenDatabaseDown(req, url, e);
        return json({ error: e instanceof Error ? e.message : String(e) }, 500);
      }
    };
    // A cross-origin call from another Orca server's page (servers.ts `trustedOrigin`) gets CORS and
    // a Tailscale whois check (errors included, so its page can read them); anything else —
    // same-origin, no Origin, the switcher off — passes through unchanged.
    if (!req.headers.get("origin")) return handle();
    const switcher = await loadConfig().then((c) => c.serverSwitcher).catch(() => undefined);
    return serverGate(req, server.requestIP(req)?.address, switcher, handle)
      .catch((e) => json({ error: e instanceof Error ? e.message : String(e) }, 500));
  },
});

// Shutdown. Agents are deliberately left running — a restart shouldn't lose in-progress work; they're
// re-surfaced via ps (agent.detectRunning) and killed explicitly on discard (agent.killInWorktree).
//
// SIGINT and SIGTERM differ on purpose:
//  - SIGINT is you at a terminal pressing Ctrl-C. You want your ports back, so previews are killed.
//  - SIGTERM is a service manager stopping the process (a deploy, a reboot). Killing every preview on
//    every deploy would be gratuitous, and `preview.reattach()` re-adopts them on the way back up.
//
// Either way we DRAIN first: an in-flight run's history write is fire-and-forget, so exiting without
// waiting can lose the turn the database exists to keep.
let draining = false;
async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (draining) return; // a second Ctrl-C shouldn't interrupt the drain
  draining = true;
  if (signal === "SIGINT") preview.killAll();
  void primary.release(); // the next bridge takes the duties now, not at its next retry
  void dispatcher.stop();
  void integrations.stopAll(); // close sockets so the next primary can open them
  try {
    await Promise.race([
      Promise.all([agent.flushHistory(), flushMachineSamples()]),
      new Promise((r) => setTimeout(r, DRAIN_TIMEOUT_MS)), // never hang a deploy on a wedged write
    ]);
  } catch { /* best effort — we are leaving either way */ }
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void shutdown(sig); });

console.log(`orca bridge → http://localhost:${API_PORT}`);
