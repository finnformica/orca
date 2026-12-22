// The board's agent verbs, runnable by the bridge itself: create a workstream, follow up, Address PR.
//
// These lived only in the browser (web/src/store.ts), which was fine while a person clicking was the
// only thing that ever started a run. The orchestrator is a server-side caller, so the same verbs
// exist here, built from the SAME pure pieces — the prompts and the handover-ladder decision in
// web/src/workstream.ts — so the two callers cannot drift on what a run is told or which rung it
// takes. Only the I/O glue (worktree, enrichment, launch) is written twice.
// ponytail: the browser still runs its own copies of that glue (optimistic cards, Undo, Follow);
// point it at these when that duplication costs something.
import * as git from "./git";
import * as gh from "./gh";
import * as prSync from "./prSync";
import * as agent from "./agent";
import * as db from "./db";
import * as primary from "./primary";
import * as preview from "./preview";
import * as procs from "./proc";
import * as forward from "./forward";
import * as notify from "./notify";
import { existsSync } from "fs";
import * as prShots from "./prShots";
import * as tasks from "./tasks";
import { featuresOf, modelFor, providerAllowed, runLimits, type OrcaConfig, type RepoConfig } from "./config";
import { addressNeedsAgent, addressPrPrompt, chatPrompt, cleanupDecision, continuation, followUpPrompt, launchPrompt, mergeSettled, mergedPrIsHistory, slugifyBranch, titleFromPrompt, withAttachments, workerPrBody, type MechanicalMerge, type SweepReport } from "../web/src/workstream";
import { providerOfModel } from "../shared/models";
import { GITHUB_CHECK, isAgentProvider, type AgentOutcome, type AgentProvider, type TurnOrigin } from "../shared/agent";
import type { Side } from "../shared/rooms";
import { duplicatePrBlock } from "../shared/prState";
import { taskRef } from "../shared/tasks";

/** The --model for a run: the card's pinned model, else the config's default — a Claude id, so it
 *  applies to Claude only (an unpinned Codex/Cursor run takes that CLI's own default). */
export const runModel = (cfg: OrcaConfig, repo: RepoConfig, provider: AgentProvider, pinned?: string): string | undefined =>
  pinned || (provider === "claude" ? modelFor(cfg, repo) : undefined);

/** The verification gate for a repo's runs: its check command, auto-fixing only where the repo has
 *  opted into follow automation (an unasked-for agent run is that feature's whole question). A repo
 *  with `check: "github"` runs nothing on the box: GitHub CI gives the verdict (server/ciGate.ts). */
export const checkGate = (repo: RepoConfig): agent.LaunchOptions["check"] =>
  repo.check === "github" ? { command: GITHUB_CHECK, autofix: featuresOf(repo).followAutomation, via: "github" }
  : repo.checkCommand ? { command: repo.checkCommand, autofix: featuresOf(repo).followAutomation } : undefined;

/** The permission mode for a workstream's runs: the repo's, but always "scoped" for one an outside
 *  sender's wake started or steered (`grantScope` on its enrichment, server/integrations §3.7). A
 *  headless run has nobody to approve a prompt, so "ask" let a "work" grant start work that could
 *  never edit a file; "scoped" (agent.scopedRules) lets it edit, commit and push its own branch. */
export const permissionFor = (repo: RepoConfig, fields?: Record<string, unknown>): agent.LaunchOptions["permissionMode"] =>
  fields?.grantScope ? "scoped" : repo.agentPermissionMode ?? "ask";

/** What every run in a repo is launched with, whoever asked for it. `fields` is the branch's
 *  enrichment, when the run is for a branch. */
export const launchOptions = (cfg: OrcaConfig, repo: RepoConfig, provider: AgentProvider, pinned?: string, fields?: Record<string, unknown>): agent.LaunchOptions => ({
  provider, repo: repo.name,
  model: runModel(cfg, repo, provider, pinned),
  permissionMode: permissionFor(repo, fields),
  ...(permissionFor(repo, fields) === "scoped" ? { scope: { baseBranch: repo.baseBranch, checkCommand: repo.checkCommand } } : {}),
  maxBudgetUsd: repo.agentMaxBudgetUsd, check: checkGate(repo),
  ...runLimits(cfg),
  memoryMaxGb: repo.agentMemoryMaxGb, cpuWeight: cfg.agentCpuWeight, mcpAllow: repo.mcpAllow,
});

/** A new branch + worktree for a titled piece of work, with the repo's local config copied in. The
 *  jitter suffix (à la Claude Code branch names) keeps names collision-resistant. */
export async function newWorktree(repo: RepoConfig, title: string): Promise<{ branch: string; worktreePath: string }> {
  const branch = `${slugifyBranch(title)}-${crypto.randomUUID().slice(0, 6)}`;
  const wt = await git.createWorktree(repo.repoPath, repo.worktreeRoot, branch, repo.baseBranch);
  await git.copyToWorktree(repo.repoPath, wt.worktreePath, repo.copyToWorktree);
  await git.linkToWorktree(repo.repoPath, wt.worktreePath, repo.linkToWorktree);
  return wt;
}

/** The branch's worktree, adopting one from the branch if there isn't one yet. */
export async function ensureWorktree(repo: RepoConfig, branch: string): Promise<string> {
  const existing = (await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).find((w) => w.branch === branch);
  if (existing) return existing.worktreePath;
  const wt = await git.adoptWorktree(repo.repoPath, repo.worktreeRoot, branch);
  await git.copyToWorktree(repo.repoPath, wt.worktreePath, repo.copyToWorktree);
  await git.linkToWorktree(repo.repoPath, wt.worktreePath, repo.linkToWorktree);
  return wt.worktreePath;
}

/** Start (or restart) a worktree's preview — the one path behind the board's "Test locally" and the
 *  orchestrator's `orca preview`. Returns once the services are spawned, not once they are up.
 *  With a `branch`, the placement is recorded in its enrichment (`previewInstance`) so every browser —
 *  after a refresh, on another device — finds the preview on the instance that runs it. */
export async function startPreview(cfg: OrcaConfig, repo: RepoConfig, key: string, worktree: string, branch?: string): Promise<preview.SvcStatus[]> {
  // Gitignored config (backend/.env) is only copied at worktree create/adopt, so a worktree made
  // before the config listed it boots without one and the preview dies on "Error: .env not found".
  // Re-copy what's missing here, leaving any worktree-local edit intact.
  await git.copyToWorktree(repo.repoPath, worktree, repo.copyToWorktree, { keepExisting: true });
  await preview.start(key, worktree, repo.previewServices, cfg.portRange, { https: repo.previewSecureContext === true });
  const host = preview.ownerHost(cfg.instances, db.instanceName());
  if (branch) {
    await db.patchEnrichment(repo.name, branch, { previewInstance: { instance: db.instanceName(), key, startedAt: new Date().toISOString() } })
      .catch(db.logUnlessDown("orca: preview placement write failed")); // advisory — never fail the start
  }
  // Tell the centre when it comes up (with the URL) or doesn't — headed by the card's title.
  const title = branch ? (await db.enrichment(repo.name).catch(() => ({}) as Record<string, db.Fields>))[branch]?.title : undefined;
  void notify.watchPreview({ key, repo: repo.name, branch, title: typeof title === "string" && title ? title : branch ?? key, host });
  return preview.status(key, host);
}

/** A published preview older than this is a machine that stopped reporting (asleep, down): its
 *  previews are not shown as running. Several of the bridge's 10s publish ticks. */
export const PREVIEW_STALE_MS = 60_000;

export type PreviewRow = { key: string; instance: string; svcs: preview.SvcStatus[] };

/** Does the preview at `key` (a worktree path on THIS machine) belong to a repo that needs a secure
 *  context? Read on the owner, whose config paths match the key, and published with the row. */
function secureContextOf(cfg: OrcaConfig, key: string): boolean {
  return (cfg.repos ?? []).some((r) => r.previewSecureContext === true
    && (key === r.repoPath || (!!r.worktreeRoot && key.startsWith(`${r.worktreeRoot.replace(/\/+$/, "")}/`))));
}

/** Does a RELAYED preview (a key on another instance) need a secure context? The owner published
 *  the answer with its row — the viewer can't map the owner's path to a repo, and a status poll
 *  often names no repo at all, so `repoOf`'s fallback (the first repo in config) must never decide.
 *  The repo flag is the fallback only when nothing was published for the key. */
export function secureForRelay(rows: { key: string; data: { secureContext?: unknown } }[], key: string, repoFlag: boolean | undefined): boolean {
  const row = rows.find((r) => r.key === key);
  return row ? row.data.secureContext === true : repoFlag === true;
}

/** Every running preview on every instance — the running-previews menu's list. This instance's own
 *  are read live and published (so the others see them); the others' come from what they published.
 *  `loopback` = this bridge serves a page on localhost: then another instance's opened service is
 *  forwarded here and carries a `localUrl`, exactly as a relayed /api/preview status does — only for
 *  a repo with `previewSecureContext`; otherwise the owner's tailnet url alone. */
export async function previewRows(cfg: OrcaConfig, opts: { loopback: boolean; now?: number }): Promise<PreviewRow[]> {
  const self = db.instanceName();
  const mine = (await preview.list(preview.ownerHost(cfg.instances, self))).map((p) => ({ ...p, instance: self }));
  // Published without `localUrl`: that names THIS machine's loopback, meaningless to any other viewer.
  // `secureContext` rides along: the viewer can't map the owner's path back to a repo.
  // Publishing is the primary bridge's (server/primary.ts); a secondary only reads.
  if (primary.held()) await db.publishPreviews(mine.map((p) => ({ key: p.key, data: { svcs: p.svcs.map(({ localUrl: _, ...s }) => s), secureContext: secureContextOf(cfg, p.key) } })))
    .catch(db.logUnlessDown("orca: preview publish failed")); // advisory — never fail the list
  const cutoff = (opts.now ?? Date.now()) - PREVIEW_STALE_MS;
  const others = (await db.previewInventory().catch(() => []))
    .filter((r) => r.instance !== self && r.seenAt >= cutoff)
    .map((r) => {
      const svcs = (r.data.svcs ?? []) as preview.SvcStatus[];
      const base = cfg.instances?.[r.instance];
      return { key: r.key, instance: r.instance, svcs: opts.loopback && base ? forward.localize(r.key, svcs, new URL(base).hostname, r.data.secureContext === true) : svcs };
    });
  return [...mine, ...others];
}

/** The agent a branch's next run uses: its pin (when the repo allows that provider), else whoever
 *  ran last, else Claude — the store's `providerFor`, read from enrichment. */
function providerFor(repo: RepoConfig, e: db.Fields): AgentProvider {
  const pinned = providerOfModel(e.preferredModel as string | undefined) ?? e.preferredProvider;
  if (isAgentProvider(pinned) && providerAllowed(repo, pinned)) return pinned;
  return isAgentProvider(e.agentProvider) ? e.agentProvider : "claude";
}

/** Create a workstream and launch its first run. `fields` are extra enrichment for the new card. */
export async function createWorkstream(
  cfg: OrcaConfig, repo: RepoConfig,
  input: { prompt: string; title?: string; model?: string; fields?: db.Fields; origin?: TurnOrigin; secrets?: string[] },
): Promise<{ branch: string; worktreePath: string; title: string; runId: string }> {
  const model = input.model ?? modelFor(cfg, repo);
  const provider = providerOfModel(model) ?? "claude";
  if (!providerAllowed(repo, provider)) throw new Error(`the ${provider} agent is not enabled for ${repo.name} — enable an agent for ${repo.name} in Settings > Repos`);
  const title = input.title?.trim() || titleFromPrompt(input.prompt);
  const created = await newWorktree(repo, title);
  // The path as `git worktree list` reports it — the key every other caller tracks this run under.
  const wt = { branch: created.branch, worktreePath: await ensureWorktree(repo, created.branch) };
  await db.patchEnrichment(repo.name, wt.branch, {
    prompt: input.prompt, title, agentProvider: provider, preferredModel: model, createdAt: new Date().toISOString(), ...input.fields,
  });
  const receipt = await agent.runAgent(wt.worktreePath, launchPrompt({ title, branch: wt.branch, prompt: input.prompt }, repo.baseBranch), {
    ...launchOptions(cfg, repo, provider, model, input.fields), branch: wt.branch, action: "launch", instruction: input.prompt, origin: input.origin,
    ...(input.secrets?.length ? { secrets: input.secrets } : {}),
  });
  await db.patchEnrichment(repo.name, wt.branch, { sessionId: receipt.sessionId });
  return { ...wt, title, runId: receipt.runId };
}

/** Send the next message to a branch's agent, continuing by the handover ladder. Queued instead when
 *  a run is in flight, exactly as a message typed in the chat is. `prompt` overrides the chat
 *  scaffolding for an action that builds its own (Address PR). */
export async function followUp(
  cfg: OrcaConfig, repo: RepoConfig, branch: string,
  input: { instruction: string; prompt?: string; action?: string; evidenceChars?: number; origin?: TurnOrigin; sender?: Side; prNumber?: number; secrets?: string[] },
): Promise<{ status: "running" | "queued"; worktreePath: string; queuedId?: number; replacedId?: number }> {
  const worktreePath = await ensureWorktree(repo, branch);
  const e = (await db.enrichment(repo.name))[branch] ?? {};
  const provider = providerFor(repo, e);
  // Older messages still queued on an idle worktree (a Stop, a failed dispatch) go first: this one
  // queues behind them and the queue drains in order, instead of jumping ahead and leaving them.
  const behind = !agent.isRunning(worktreePath) && (await db.queuedMessages(repo.name, branch).catch(() => [])).length > 0;
  if (agent.isRunning(worktreePath) || behind) {
    // `replace`: an agent's or Orca's message replaces that sender's own still-queued one, in its
    // place (one message per sender). A person's message (no sender, no origin) queues as before.
    const queued = await db.queueMessage({ repo: repo.name, branch, worktreePath, instruction: input.instruction, attachments: [], provider, ...(input.origin ? { origin: input.origin } : {}), ...(input.sender ? { sender: input.sender } : {}), ...(input.secrets?.length ? { secrets: input.secrets } : {}) }, { replace: true });
    if (behind) await agent.drainQueue(worktreePath, repo.name, branch);
    return { status: "queued", worktreePath, queuedId: queued.id, ...(queued.replaces ? { replacedId: queued.replaces } : {}) };
  }
  const next = continuation({
    provider, from: isAgentProvider(e.agentProvider) ? e.agentProvider : undefined,
    sessionId: e.sessionId as string | undefined,
    contextPct: agent.status(worktreePath).meta?.contextPct,
    transcript: await db.turns(repo.name, branch),
  });
  // The send path never calls GitHub itself (a worker's own send must not depend on this host
  // having GitHub auth): `prNumber` is only what the caller already knows (the board's own
  // `row.prNumber`, e.g. the browser's typed follow-up) — missing here, no PR-sync instruction.
  const receipt = await agent.runAgent(worktreePath, input.prompt ?? chatPrompt(input.instruction, { mergeWhenGreen: Boolean(e.mergeWhenGreen), prNumber: input.prNumber }), {
    ...launchOptions(cfg, repo, provider, e.preferredModel as string | undefined, e), ...next,
    branch, action: input.action ?? "followup", instruction: input.instruction, evidenceChars: input.evidenceChars, origin: input.origin,
    ...(input.sender ? { sender: input.sender } : {}), ...(input.secrets?.length ? { secrets: input.secrets } : {}),
  });
  await db.patchEnrichment(repo.name, branch, { agentProvider: provider, sessionId: receipt.sessionId });
  return { status: "running", worktreePath };
}

/** Launch a message that waited in the queue — the follow-up the run in flight held back. It takes
 *  the same handover ladder as a typed follow-up (`continuation`): a native resume of the branch's
 *  session while healthy. It used to launch with no resume at all, so each queued message started a
 *  NEW session with none of the conversation, and the next `orca send` resumed a session that never
 *  saw it (the 2026-10-18 "back to three cards" loss). */
export async function launchQueued(cfg: OrcaConfig, repo: RepoConfig, message: db.QueuedMessage): Promise<void> {
  const provider = isAgentProvider(message.provider) ? message.provider : "claude";
  if (!providerAllowed(repo, provider)) return; // opted out since it was queued
  // The pin lives in enrichment, so a message queued before a model switch still runs on the model
  // the card shows when it is dispatched.
  const e = (await db.enrichment(repo.name))[message.branch] ?? {};
  const pinned = e.preferredModel;
  const next = continuation({
    provider, from: isAgentProvider(e.agentProvider) ? e.agentProvider : undefined,
    sessionId: e.sessionId as string | undefined,
    contextPct: agent.status(message.worktreePath).meta?.contextPct,
    transcript: await db.turns(repo.name, message.branch),
  });
  // No GitHub call here either (see followUp): a queued message carries no PR number of its own,
  // so a dispatched queue entry never gets the PR-sync instruction.
  const receipt = await agent.runAgent(message.worktreePath, withAttachments(followUpPrompt(message.instruction, { mergeWhenGreen: Boolean(e.mergeWhenGreen) }), message.attachments), {
    ...launchOptions(cfg, repo, provider, typeof pinned === "string" ? pinned : undefined, e), ...next,
    branch: message.branch, action: "followup", instruction: message.instruction, origin: message.origin,
    ...(message.sender ? { sender: message.sender } : {}), ...(message.secrets?.length ? { secrets: message.secrets } : {}),
  });
  await db.patchEnrichment(repo.name, message.branch, { agentProvider: provider, sessionId: receipt.sessionId });
}

/** Compact a branch's Claude session: `/compact` as the whole prompt, on a native resume of that
 *  session — exactly what typing it in the session does, through the same launch as a follow-up.
 *  Never the handover ladder: compaction is for the session that's filling up, which the ladder
 *  would otherwise swap for a fresh one at 80%. Refused mid-turn (one run per session). */
export async function compact(cfg: OrcaConfig, repo: RepoConfig, branch: string): Promise<{ runId: string }> {
  const e = (await db.enrichment(repo.name))[branch] ?? {};
  if (e.agentProvider !== "claude" || typeof e.sessionId !== "string") throw new Error("only a Claude session can be compacted");
  const worktreePath = await ensureWorktree(repo, branch);
  if (agent.isRunning(worktreePath)) throw new BusyError();
  const pinned = providerOfModel(e.preferredModel as string | undefined) === "claude" ? e.preferredModel as string : undefined;
  const { runId } = await agent.runAgent(worktreePath, "/compact", {
    ...launchOptions(cfg, repo, "claude", pinned, e), check: undefined,
    resume: e.sessionId, branch, action: "compact", instruction: "/compact",
  });
  return { runId };
}

/** A session is mid-turn: its run must finish before it can take another command. */
export class BusyError extends Error {
  constructor() { super("the agent is mid-turn — compact once it finishes"); }
}

/** Stop a worktree's agent and preview and remove it, deleting (and archiving) its branch when asked
 *  — the Discard button's body, also the route's own, so a second caller can't drift from it. Never
 *  deletes a branch with an open PR. */
export async function removeWorktree(repo: RepoConfig, worktreePath: string, branch: string | undefined, deleteBranch: boolean, why = "discard"): Promise<void> {
  agent.stop(worktreePath);
  await agent.killInWorktree(worktreePath);
  preview.stop(worktreePath);
  await procs.stopBridgesIn(worktreePath); // a branch preview's bridge preview.stop doesn't track
  await git.removeWorktree(repo.repoPath, worktreePath, why).catch(() => {});
  if (deleteBranch && branch) await git.deleteBranch(repo.repoPath, branch);
  if (deleteBranch && branch) await db.archive(repo.name, branch);
}

/** Archive a workstream: stop its agent, drop anything queued for it (so a queued message can't
 *  restart a cancelled worker), and reap its worktree — the `orca archive` behind cancelling a
 *  workstream from the orchestrator, built from the same `removeWorktree` the Discard button runs. */
export async function archiveWorkstream(repo: RepoConfig, branch: string): Promise<void> {
  await db.dropQueuedMessages(repo.name, branch); // before stopping, so a racing exit handler can't claim one
  // A local verb: it reads the database's PR state, never GitHub. Only a branch the FRESH state shows
  // with no open PR is deleted; an old sync or a failed read keeps it, as for a PR.
  const hasPr = !(await prSync.openFresh(repo).catch(() => false))
    || await prSync.openPrs(repo).then((prs) => prs.some((p) => p.branch === branch), () => true);
  const existing = (await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).find((w) => w.branch === branch);
  if (existing) await removeWorktree(repo, existing.worktreePath, branch, !hasPr, "archive"); // no worktree, nothing can run in it
  await db.archive(repo.name, branch); // idempotent — a no-op if removeWorktree already archived it
}

/** Stop a workstream's running agent, keeping everything else: the worktree, its commits, queued
 *  messages and the provider session all stay, so a later `orca send` resumes the same conversation.
 *  The `orca stop` behind the orchestrator verb, built on the same `agent.interrupt` the chat's Stop
 *  button uses. `dropQueue` drops anything queued first, so Stop alone does not relaunch it. */
export async function stopWorkstream(repo: RepoConfig, branch: string, opts: { dropQueue?: boolean } = {}): Promise<{ runId?: string }> {
  const existing = (await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).find((w) => w.branch === branch);
  // agent.interrupt would otherwise return the LAST run's id even once it finished — runs.get(key)
  // keeps a finished entry until something stops it — so "nothing to stop" needs its own check.
  if (!existing || !agent.isRunning(existing.worktreePath)) return {};
  if (opts.dropQueue) await db.dropQueuedMessages(repo.name, branch); // before stopping, so the exit handler can't claim one first
  const runId = await agent.interrupt(existing.worktreePath);
  if (runId) void notify.stopped(runId); // the centre hears it from here, as /api/agent/stop does
  return { runId };
}

/** Settle a branch's conflict with its base without an agent where no judgement is needed: Orca
 *  merges the base itself and, when the only conflicts are in the repo's changelog files, unions them
 *  and pushes (`git.mergeBaseUnioningChangelogs`). Every other outcome leaves the worktree untouched
 *  for the agent. Never while an agent runs in the worktree — it owns the tree. */
export async function settleConflict(repo: RepoConfig, branch: string): Promise<{ outcome: MechanicalMerge; files: string[] }> {
  const worktreePath = await ensureWorktree(repo, branch);
  if (agent.isRunning(worktreePath)) return { outcome: "busy", files: [] };
  const r = await git.mergeBaseUnioningChangelogs(worktreePath, repo.baseBranch, repo.changelogFiles);
  if (r.outcome === "resolved") console.log(`[conflict] ${repo.name}/${branch}: changelog-only conflict unioned and pushed (${r.files.join(", ")}) — no agent`);
  return r;
}

/** THE agent action for a PR — one run for conflicts, failing CI and the review, whichever apply —
 *  with the evidence fetched immediately before launch. The manual form of the store's `addressPr`:
 *  every unresolved thread is sent, and the hand-over is recorded once the launch is accepted. */
export async function addressPr(cfg: OrcaConfig, repo: RepoConfig, branch: string, opts: { origin?: TurnOrigin; sender?: Side } = {}): Promise<{ status: "running" | "queued" | "resolved"; pr: number; replacedId?: number }> {
  const pr = (await prSync.openPrs(repo)).find((p) => p.branch === branch);
  if (!pr) throw new Error(`${repo.name}/${branch} has no open PR to address`);
  const e = (await db.enrichment(repo.name))[branch] ?? {};
  // A changelog-only (or clean) merge of the base is Orca's job, not a run's.
  const settled = pr.mergeable === "CONFLICTING" && mergeSettled((await settleConflict(repo, branch)).outcome);
  const conflicting = pr.mergeable === "CONFLICTING" && !settled;
  const ciFailing = pr.ciStatus === "failing";
  const [details, threads, comments] = await Promise.all([
    ciFailing ? gh.ciEvidence(repo.repoPath, pr.number).catch(() => []) : Promise.resolve([]),
    gh.reviewEvidence(repo.repoPath, pr.number).catch(() => []),
    gh.conversationComments(repo.repoPath, pr.number, e.commentsSeenAt as string | undefined).catch(() => []),
  ]);
  const handed = new Set((e.handedReviewThreadIds as string[] | undefined) ?? []);
  const marked = threads.map((thread) => ({ ...thread, alreadyHanded: handed.has(thread.id) }));
  const seenAt = new Date().toISOString();
  const ci = ciFailing ? { failingChecks: pr.failingChecks, details } : undefined;
  if (settled && !addressNeedsAgent({ conflicting, ci, feedback: pr.feedback, threads: marked, comments })) return { status: "resolved", pr: pr.number };
  const { status, replacedId } = await followUp(cfg, repo, branch, {
    instruction: "Address the PR: conflicts, CI, review", action: "address", origin: opts.origin, ...(opts.sender ? { sender: opts.sender } : {}),
    evidenceChars: JSON.stringify(details).length + JSON.stringify(marked).length + JSON.stringify(comments).length,
    prompt: addressPrPrompt({ prNumber: pr.number, branch }, {
      base: repo.baseBranch, conflicting, ci,
      feedback: pr.feedback, threads: marked, followed: false, comments,
    }),
  });
  const fields: db.Fields = {};
  if (threads.length) fields.handedReviewThreadIds = [...new Set([...handed, ...threads.map((thread) => thread.id)])].slice(-100);
  if (comments.length) fields.commentsSeenAt = seenAt;
  if (Object.keys(fields).length) await db.patchEnrichment(repo.name, branch, fields);
  return { status, pr: pr.number, ...(replacedId ? { replacedId } : {}) };
}

// ---- placement: which instance a request about a workstream belongs to ----

/** Is this repo checked out on this instance (so it can hold worktrees here)? */
export const repoHere = (repo: RepoConfig): boolean => existsSync(repo.repoPath);

/** The instance a request should run on. Explicit (`instance` in the body or query — the New-draft
 *  box's choice, the orchestrator's --on) beats the worktree's home (the instance whose inventory
 *  lists the branch or path, else this disk's worktrees — a workstream lives where its worktree is),
 *  which beats the repo's default (`runsOn`), which beats here. */
export async function placement(
  repo: RepoConfig,
  want: { instance?: unknown; branch?: unknown; worktreePath?: unknown; key?: unknown },
): Promise<string> {
  if (typeof want.instance === "string" && want.instance) return want.instance;
  const branch = typeof want.branch === "string" ? want.branch : undefined;
  const path = [want.worktreePath, want.key].find((v): v is string => typeof v === "string" && v.startsWith("/"));
  if (branch || path) {
    const rows = await db.inventory(repo.name).catch(() => []);
    const home = rows.find((r) => (branch && r.branch === branch) || (path && r.data.worktreePath === path));
    if (home) return home.instance;
    // Not in the inventory — always the case while the database is unreachable (the shared Postgres
    // lives on the box). A worktree on THIS disk lives here, so local work stays local rather than
    // being forwarded to a `runsOn` instance that may be the one that's down.
    if (repoHere(repo)) {
      const mine = await git.listWorktrees(repo.repoPath, repo.worktreeRoot).catch(() => []);
      if (mine.some((w) => (branch && w.branch === branch) || (path && w.worktreePath === path))) return db.instanceName();
    }
  }
  return repo.runsOn ?? db.instanceName();
}

/** What makes a branch the same workstream: hearing back from it, its session and provider, its
 *  model and its grant (a scoped worker stays scoped on the new branch). */
const FOLLOW_FIELDS = ["orchestrated", "sessionId", "agentProvider", "preferredModel", "preferredProvider", "grantScope"] as const;

/** A worker that left its worktree on another branch (2026-12-16: a fix on a new branch from
 *  origin/main): the board lists the worktree by its branch, and a send finds it by branch
 *  (`ensureWorktree`). So the new branch takes the workstream's fields it does not have yet, and
 *  `movedFromBranch`. Returns the new branch, or nothing when the worktree is on `branch`, the base
 *  or a detached HEAD. The turns stay under the old branch. */
export async function followMovedBranch(repo: RepoConfig, branch: string, worktreePath: string): Promise<string | undefined> {
  const now = await git.currentBranch(worktreePath);
  if (!now || now === branch || now === repo.baseBranch) return undefined;
  const all = await db.enrichment(repo.name);
  const from = all[branch] ?? {}, to = all[now] ?? {};
  const fields: db.Fields = { movedFromBranch: branch };
  for (const k of FOLLOW_FIELDS) if (from[k] !== undefined && from[k] !== null && to[k] === undefined) fields[k] = from[k];
  await db.patchEnrichment(repo.name, now, fields);
  return now;
}

/** Open the PR for a finished worker's branch (the repo's `mergePolicy.autoPr`): title from the
 *  workstream, body from the worker's outcome and its commits, ready for review — not a draft, so the
 *  merge queue can take it. The head is the branch checked out in the worktree, which is `branch`
 *  unless the worker moved to a new one (2026-12-16: a fix on a new branch from origin/main, and
 *  Orca opened PRs from the old, merged branch). Nothing when the repo has no remote, the head is the
 *  base or already has an open PR, or it has no commit a PR would carry (`git.newCommits`: none past
 *  base by id or patch id, none at or under its last merged PR's head — `duplicatePrBlock`).
 *  Also nothing, with the reason to `skipped` for the worker report, when another PR already carries
 *  the work (2026-12-22: a takeover pushed to PR 1816's branch and autoPr opened 1885, then 1886):
 *  the workstream's task has an open PR, an open PR contains the head commit, or a PR from the head
 *  was closed without merge (never reopen what the user or chief closed). */
export async function openWorkerPr(repo: RepoConfig, branch: string, worktreePath: string, result: { outcome?: AgentOutcome; response?: string }, skipped?: (reason: string) => void): Promise<{ number: number; url: string; head: string } | undefined> {
  if (!(await git.hasRemote(repo.repoPath))) return undefined;
  const head = (await git.currentBranch(worktreePath)) ?? branch; // a detached HEAD: the workstream's own branch
  if (head === repo.baseBranch) return undefined;
  const open = await prSync.openPrs(repo);
  if (open.some((p) => p.branch === head)) return undefined; // the database's PR state; a stale miss makes GitHub refuse the create
  const base = await git.resolveBase(repo.repoPath, repo.baseBranch);
  const ref = `refs/heads/${head}`;
  let commits = await git.newCommits(worktreePath, base, ref);
  if (!commits.length) return undefined;
  const skip = (reason: string) => { console.log(`orca: no PR opened for ${repo.name}/${head}: ${reason}`); skipped?.(reason); return undefined; };
  // One PR per task: the task already has its open PR (a takeover's PR on another branch).
  const held = await tasks.openTaskPr(repo.name, branch);
  if (held) return skip(`${taskRef(held.task)} already has open PR ${held.repo === repo.name ? "" : held.repo}#${held.number} (one PR per task)`);
  // The work is in an open PR already: its head is this tip, or the tip is in its branch.
  const tip = await git.headSha(worktreePath, ref);
  const others = open.filter((p) => p.branch !== head);
  let carrier = others.find((p) => p.head === tip);
  if (!carrier && others.length) {
    const containing = new Set(await git.remoteBranchesContaining(worktreePath, tip));
    carrier = others.find((p) => containing.has(p.branch));
  }
  if (carrier) return skip(`open PR #${carrier.number} (${carrier.branch}) already contains ${head}'s head commit ${tip.slice(0, 7)}`);
  // A branch whose last PR merged: only the commits since its merged head are new work.
  const last = await gh.latestPrForBranch(worktreePath, head);
  // Never reopen work the user or chief closed: a new PR from the branch is the same PR again.
  if (last?.state === "CLOSED") return skip(`PR #${last.number} from ${head} was closed without merge`);
  if (last?.state === "MERGED" && last.head) commits = await git.newCommits(worktreePath, base, ref, last.head);
  if (!commits.length) { console.log(`orca: no PR opened for ${repo.name}/${head}: no commit since PR #${last!.number} merged`); return undefined; }
  // A squash merge leaves the branch ahead of base: with no commit since the merge, a new PR is a duplicate.
  const block = duplicatePrBlock(last, tip);
  if (block) { console.log(`orca: no PR opened for ${repo.name}/${head}: ${block}`); return undefined; }
  const e = (await db.enrichment(repo.name))[head] ?? {};
  const title = (typeof e.title === "string" && e.title.trim()) || commits[0]!.subject.trim() || head;
  await git.pushBranch(worktreePath, head);
  const pr = await gh.createPr(worktreePath, {
    title, base: repo.baseBranch, head,
    body: workerPrBody({ ...result, commits: commits.map((c) => c.subject) }), // newCommits is oldest-first
  });
  for (const name of defaultPrLabels(repo)) {
    await gh.addLabel(repo.repoPath, pr.number, name).catch((e) => console.warn(`orca: PR #${pr.number} label "${name}": ${(e as Error).message}`));
  }
  await prShots.attachPrShots(repo, branch, { pr: pr.number }).catch((e) => console.warn(`orca: PR #${pr.number} screenshots: ${(e as Error).message}`));
  return { ...pr, head };
}

/** The labels an auto-opened PR gets with nobody to toggle them: every `prLabels` entry marked
 *  `default: true`, else the repo's `previewLabel` when `prLabels` is not configured at all — the
 *  Promote-to-PR menu's own default selection (`WorkstreamActions.tsx`), applied here too. */
export function defaultPrLabels(repo: RepoConfig): string[] {
  if (repo.prLabels) return repo.prLabels.filter((l) => l.default).map((l) => l.name);
  return repo.previewLabel ? [repo.previewLabel] : [];
}

/** Move a workstream's worktree from THIS instance to another. The branch goes up to origin, the
 *  worktree here is removed (the branch is kept), the target adopts the branch over HTTP (with an
 *  explicit `instance`, because the inventory still shows the branch here until the next publish),
 *  and the provider session pointer is cleared: the session file lives on this host's disk, so the
 *  next run over there takes the ladder's portable-transcript rung rather than failing to resume.
 *  Turns and enrichment are in the shared database and need no moving. */
export async function moveWorkstream(cfg: OrcaConfig, repo: RepoConfig, branch: string, to: string): Promise<{ branch: string; worktreePath: string; instance: string }> {
  const here = db.instanceName();
  if (to === here) throw new Error(`${repo.name}/${branch} is already on ${here}`);
  const base = cfg.instances?.[to];
  if (!base) throw new Error(`"${to}" is not a configured instance (instances: ${Object.keys(cfg.instances ?? {}).join(", ") || "none"})`);
  const wt = (await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).find((w) => w.branch === branch);
  if (!wt) throw new Error(`${repo.name}/${branch} has no worktree on ${here}`);
  if (agent.isRunning(wt.worktreePath)) throw new Error(`${repo.name}/${branch} has an agent running; wait for it (or stop it) before moving`);
  if (!(await git.hasRemote(repo.repoPath))) throw new Error(`${repo.name} has no remote to carry the branch across`);
  await git.pushBranch(wt.worktreePath, branch);
  await git.removeWorktree(repo.repoPath, wt.worktreePath, `move to ${to}`);
  const res = await fetch(new URL("/api/worktrees/adopt", base), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repo.name, branch, instance: to }),
  });
  const data = (await res.json().catch(() => ({}))) as { worktreePath?: string; error?: string };
  if (!res.ok || !data.worktreePath) throw new Error(`${to} could not adopt ${branch}: ${data.error ?? `answered ${res.status}`} (the branch is on origin; the worktree here is gone)`);
  await db.patchEnrichment(repo.name, branch, { sessionId: null, movedFrom: here, movedAt: new Date().toISOString() });
  return { branch, worktreePath: data.worktreePath, instance: to };
}

// ---- cleanup after finished work ----

/** What Orca itself put in a worktree (copied config, linked dependencies) — never "uncommitted work". */
const orcaPaths = (repo: RepoConfig): string[] => [...(repo.copyToWorktree ?? []), ...(repo.linkToWorktree ?? [])];

/** Reap one finished worktree: its preview stopped (and its placement forgotten), the worktree
 *  removed, a MERGED branch deleted (a closed PR's branch is kept), the workstream archived — its
 *  conversation stays. Only ever called once `cleanupDecision` said nothing would be lost. */
async function reapWorktree(repo: RepoConfig, w: { branch: string; worktreePath: string }, reason: git.ReapReason, blocked: boolean, pr?: number): Promise<void> {
  agent.stop(w.worktreePath);
  // A headless process left in the worktree (one this bridge no longer tracks), matched by its cwd —
  // never by argv: the orchestrator's prompt lists every branch, and an argv match SIGTERMed its wake.
  await agent.killInWorktree(w.worktreePath);
  preview.stop(w.worktreePath, true); // reaped → drop its preview DB too
  await procs.stopBridgesIn(w.worktreePath); // a branch preview's bridge preview.stop doesn't track
  await db.clearPreviewPlacement(w.worktreePath).catch(() => {});
  await git.removeWorktree(repo.repoPath, w.worktreePath, `reap: PR ${pr ? `#${pr} ` : ""}${reason}`);
  if (reason === "merged") await git.deleteBranch(repo.repoPath, w.branch);
  // The PR's hosted screenshots (server/prShots.ts) are only for reviewing it.
  if (pr) await prShots.deletePrAssets(repo.repoPath, pr).catch((e) => console.warn(`orca: PR #${pr}'s pr-assets refs not deleted: ${(e as Error).message.split("\n")[0]}`));
  if (blocked) await db.patchEnrichment(repo.name, w.branch, { cleanupBlocked: null }).catch(() => {});
  // The worktree is gone either way; with the database down (degraded mode) the archive is skipped
  // rather than reported as a failed removal.
  await db.archive(repo.name, w.branch).catch((e) => { if (!(e instanceof db.DbUnavailable)) throw e; });
}

/** Is this done PR only HISTORY for the worktree — a branch reused since (`mergedPrIsHistory`, the
 *  board's own rule)? Then the worktree is live work, not finished work, and is never reaped. A
 *  worktree whose HEAD differs from the PR's last head may simply be BEHIND it (its last push
 *  landed from somewhere else and this worktree never fetched it) — `git.isAncestor` is the only
 *  way to tell that from a genuinely reused branch, and git is available here. */
async function doneIsHistory(repo: RepoConfig, pr: gh.DonePr, w: { branch: string; worktreePath: string; head?: string }, live: { open: boolean; queued: number }): Promise<boolean> {
  const headBehindPr = w.head && pr.head && w.head !== pr.head ? await git.isAncestor(repo.repoPath, w.head, pr.head, w.branch) : undefined;
  return mergedPrIsHistory({ mergedAt: pr.at !== undefined ? new Date(pr.at).toISOString() : undefined, headSha: pr.head }, {
    agentStatus: agent.isRunning(w.worktreePath) ? "running" : agent.status(w.worktreePath).status,
    agentStartedAt: await lastRunStart(repo, w), queued: live.queued, head: w.head, headBehindPr, openPr: live.open,
  });
}

/** When the branch's newest run started: this bridge's run, else the newest turn in the database.
 *  A bridge restart forgets its runs, and a send after the merge (new work on the branch) must still
 *  read as new work, or the restarted bridge reaps a live worktree. A database error falls back to
 *  the bridge's own value. */
async function lastRunStart(repo: RepoConfig, w: { branch: string; worktreePath: string }): Promise<number | undefined> {
  const here = agent.status(w.worktreePath).startedAt;
  const stored = await db.turnPage(repo.name, w.branch, { limit: 1 }).then((p) => p.turns.at(-1)?.startedAt, () => undefined);
  return Math.max(here ?? 0, stored ?? 0) || undefined;
}

export type CleanupResult = { branch: string; worktreePath: string; reason: git.ReapReason; action: "reaped" | "flagged" | "waiting"; why?: string };
const cleaning = new Map<string, Promise<CleanupResult[]>>();

/** Auto-archive: every worktree HERE whose PR merged or closed is reaped once the grace period is
 *  over and no agent runs on it — unless it holds uncommitted changes or commits that exist nowhere
 *  else, which is flagged on its card (`cleanupBlocked`) and left alone. Each instance runs this for
 *  its own worktrees (the agents poll and the publish tick), so a laptop's worktree is reaped by the
 *  laptop. One pass per repo at a time: the poll and the tick overlap. */
export function cleanupRepo(repo: RepoConfig, opts: { now?: number; graceMs?: number } = {}): Promise<CleanupResult[]> {
  // A branch preview's read-only bridge (db.previewBridge) answers the same agents poll: it must
  // never remove this instance's worktrees; nor may a secondary (primary.held covers both).
  if (!primary.held()) return Promise.resolve([]);
  const inflight = cleaning.get(repo.name);
  if (inflight) return inflight;
  const pass = (async () => {
    const worktrees = await git.listWorktrees(repo.repoPath, repo.worktreeRoot);
    // The done list is the database's (the sync job reads it from GitHub every 5 min). Read even with
    // no worktree: it also announces merges done outside the queue (`mergedSeen`).
    const done = await prSync.donePrs(repo).catch(() => new Map<string, gh.DonePr>()); // empty for local-only repos
    if (!done.size) return [];
    // A merge done outside the merge queue (the GitHub UI, another person) is the same `merged`
    // event the queue emits, so a `pr:<repo>#<n>:merged` wake fires for it too.
    await notify.mergedSeen(repo.name, done, opts.now);
    const out: CleanupResult[] = [];
    let ench: Record<string, db.Fields> | undefined;
    let live: { open: Set<string>; queued: Map<string, number> } | undefined; // read once, only when a worktree has a done PR
    for (const w of worktrees) {
      const pr = done.get(w.branch);
      if (!pr) continue;
      if (!live) {
        // Open PRs unknown (a GitHub error) → reap nothing this pass: a branch reused for a new open
        // PR would read as finished, and its live worktree would go.
        // The open list must be fresh too: a stale one misses a new PR on a reused branch.
        const open = await prSync.openFresh(repo) ? await prSync.openPrs(repo).catch(() => null) : null;
        if (!open) return out;
        live = { open: new Set(open.map((p) => p.branch)), queued: await db.queuedCounts(repo.name).catch(() => new Map<string, number>()) };
      }
      // A branch reused since its PR finished (the orchestrator sent new work to it) is not done.
      if (await doneIsHistory(repo, pr, w, { open: live.open.has(w.branch), queued: live.queued.get(w.branch) ?? 0 })) continue;
      const facts = { doneAt: pr.at, now: opts.now ?? Date.now(), graceMs: opts.graceMs, running: agent.isRunning(w.worktreePath) };
      let d = cleanupDecision({ ...facts, dirty: [], unpushed: 0 }); // timing first — the git probes only once due
      if (d.action === "reap") d = cleanupDecision({ ...facts, ...(await git.worktreeSafety(repo.repoPath, w, { base: repo.baseBranch, head: pr.head, ignore: orcaPaths(repo) })) });
      ench ??= await db.enrichment(repo.name).catch(() => ({}));
      const blocked = ench[w.branch]?.cleanupBlocked as { why?: string } | undefined;
      if (d.action === "reap") {
        try {
          await reapWorktree(repo, w, pr.reason, Boolean(blocked), pr.number);
          out.push({ ...w, reason: pr.reason, action: "reaped" });
          continue;
        } catch (e) {
          d = { action: "flag", why: `removal failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
        }
      }
      if (d.action === "flag" && blocked?.why !== d.why) {
        console.warn(`orca: not reaping ${repo.name}/${w.branch} (PR ${pr.reason}): ${d.why}`);
        await db.patchEnrichment(repo.name, w.branch, { cleanupBlocked: { why: d.why, at: new Date().toISOString() } }).catch(() => {});
      }
      out.push({ ...w, reason: pr.reason, action: d.action === "flag" ? "flagged" : "waiting", why: d.why });
    }
    return out;
  })().finally(() => cleaning.delete(repo.name));
  cleaning.set(repo.name, pass);
  return pass;
}

/** The one-off sweep on THIS instance: every finished (merged, closed or archived) workstream whose
 *  worktree is still on disk, every preview with nothing behind it, and every branch Orca knows of
 *  (a done PR's or a workstream's) left with no worktree and no open PR. A dry run unless `confirm`;
 *  the same safety as auto-archive (no grace period — you asked), and a branch goes only when every
 *  commit on it exists elsewhere. */
export async function sweep(cfg: OrcaConfig, opts: { confirm?: boolean; now?: number } = {}): Promise<SweepReport> {
  const confirm = Boolean(opts.confirm) && !db.previewBridge(); // a preview bridge only ever dry-runs
  const report: SweepReport = { instance: db.instanceName(), confirmed: confirm, worktrees: [], previews: [], branches: [] };
  const removing = new Map<string, () => Promise<void>>(); // worktree path → its reap
  for (const repo of cfg.repos.filter(repoHere)) {
    const [done, archived, ench, queued] = await Promise.all([
      prSync.donePrs(repo).catch(() => new Map<string, gh.DonePr>()),
      db.archivedBranches(repo.name).catch(() => new Set<string>()),
      db.enrichment(repo.name).catch(() => ({}) as Record<string, db.Fields>),
      db.queuedCounts(repo.name).catch(() => new Map<string, number>()),
    ]);
    let open: Set<string>;
    try {
      if (!(await prSync.openFresh(repo))) throw new Error("the PR state is not fresh");
      open = new Set((await prSync.openPrs(repo)).map((p) => p.branch));
    }
    catch (e) {
      if (await git.hasRemote(repo.repoPath)) {
        report.branches.push({ repo: repo.name, branch: "*", action: "keep", why: `skipped the repo: open PRs unknown (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` });
        continue;
      }
      open = new Set(); // a local-only repo has no PRs
    }
    const goingBranches = new Set<string>();
    for (const w of await git.listWorktrees(repo.repoPath, repo.worktreeRoot)) {
      const pr = done.get(w.branch);
      const reason: git.ReapReason | undefined = pr?.reason ?? (archived.has(w.branch) ? "archived" : undefined);
      if (!reason || open.has(w.branch)) continue; // not finished, or a newer PR reuses the branch
      if (pr && await doneIsHistory(repo, pr, w, { open: false, queued: queued.get(w.branch) ?? 0 })) continue; // reused since its PR finished
      const d = cleanupDecision({
        now: opts.now ?? Date.now(), graceMs: 0, running: agent.isRunning(w.worktreePath),
        ...(await git.worktreeSafety(repo.repoPath, w, { base: repo.baseBranch, head: pr?.head, ignore: orcaPaths(repo) })),
      });
      report.worktrees.push({ repo: repo.name, branch: w.branch, worktreePath: w.worktreePath, reason, action: d.action === "reap" ? "remove" : "keep", why: d.action === "reap" ? undefined : d.why });
      if (d.action !== "reap") continue;
      removing.set(w.worktreePath, () => reapWorktree(repo, w, reason, Boolean(ench[w.branch]?.cleanupBlocked), pr?.number));
      if (reason === "merged") goingBranches.add(w.branch); // the reap deletes it
    }
    const known = new Set([...done.keys(), ...archived, ...Object.keys(ench)]);
    for (const b of await git.localBranches(repo.repoPath).catch(() => [])) {
      if (b.branch === repo.baseBranch || !known.has(b.branch) || open.has(b.branch) || goingBranches.has(b.branch)) continue;
      if (b.worktreePath && !removing.has(b.worktreePath)) continue; // still checked out somewhere that stays
      const unpushed = await git.unpushedCount(repo.repoPath, `refs/heads/${b.branch}`, { base: repo.baseBranch, head: done.get(b.branch)?.head });
      const what = done.get(b.branch) ? `PR ${done.get(b.branch)!.reason}` : archived.has(b.branch) ? "archived" : "no open PR";
      report.branches.push(unpushed
        ? { repo: repo.name, branch: b.branch, action: "keep", why: `${what}, but ${unpushed === 1 ? "1 commit exists" : `${unpushed} commits exist`} only on it` }
        : { repo: repo.name, branch: b.branch, action: "remove", why: `${what}, no worktree, every commit is on a remote or in ${repo.baseBranch}` });
    }
  }
  for (const p of await preview.list().catch(() => [])) {
    const why = removing.has(p.key) ? "its worktree is being removed" : !existsSync(p.key) ? "its worktree is gone" : undefined;
    if (why) report.previews.push({ key: p.key, why });
  }
  // A bridge (or any bun process) still running from a deleted checkout: stale code on the shared
  // database by definition (incident 2026-10-15).
  const strays = await procs.strayProcesses();
  report.processes = strays.map((p) => ({ pid: p.pid, command: p.command, cwd: p.cwd ?? "" }));
  if (!confirm) return report;
  const stopped = new Set(procs.terminate(strays));
  for (const p of report.processes) p.done = stopped.has(p.pid);
  for (const w of report.worktrees) {
    if (w.action !== "remove") continue;
    try { await removing.get(w.worktreePath)!(); w.done = true; }
    catch (e) { w.done = false; w.why = e instanceof Error ? e.message.split("\n")[0] : String(e); }
  }
  for (const p of report.previews) {
    preview.stop(p.key, true);
    await db.clearPreviewPlacement(p.key).catch(() => {});
    p.done = true;
  }
  for (const b of report.branches) {
    if (b.action !== "remove") continue;
    const repo = cfg.repos.find((r) => r.name === b.repo)!;
    await git.deleteBranch(repo.repoPath, b.branch);
    b.done = !(await git.localBranches(repo.repoPath)).some((x) => x.branch === b.branch);
  }
  return report; // the 10s publish tick carries the stopped previews to the other instance
}

/** The sweep on EVERY instance: this one directly, the others over HTTP (`/api/cleanup/sweep` with
 *  `local`, so it doesn't fan out again). An instance that doesn't answer is reported, not skipped. */
export async function sweepAll(cfg: OrcaConfig, opts: { confirm?: boolean } = {}): Promise<SweepReport[]> {
  const here = db.instanceName();
  const others = Object.entries(cfg.instances ?? {}).filter(([name]) => name !== here);
  return Promise.all([sweep(cfg, opts), ...others.map(async ([instance, base]): Promise<SweepReport> => {
    try {
      const res = await fetch(new URL("/api/cleanup/sweep", base), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: Boolean(opts.confirm), local: true }),
      });
      const data = (await res.json().catch(() => ({}))) as { reports?: SweepReport[]; error?: string };
      if (!res.ok || !data.reports?.[0]) throw new Error(data.error ?? `answered ${res.status}`);
      return data.reports[0];
    } catch (e) {
      return { instance, confirmed: Boolean(opts.confirm), error: e instanceof Error ? e.message : String(e), worktrees: [], previews: [], branches: [] };
    }
  })]);
}
