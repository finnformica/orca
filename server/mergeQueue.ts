// The merge queue: merge-when-green without anyone watching CI. A PR is MARKED (`orca merge
// --when-green`, or the PR menu) — the mark lives on its branch's enrichment (`mergeWhenGreen`), so it
// is in the shared database and survives a restart — and this polls `gh pr view` for every marked PR:
// squash-merge once every check passed and GitHub says it merges clean, never on red, and never while
// its workstream's agent is running or has a message queued behind it (a follow-up mid-merge would
// land on an already-merged branch) — it waits and re-checks on the next poll, re-verifying green on
// wherever the head ends up once the agent is idle.
//
// The policy is the repo's config (`mergePolicy`, workstream.ts `mergeVerdict`): which PRs may be
// marked at all, and paths never merged on their own. A refusal drops the mark; red CI or a conflict
// keeps it (fixed and green, it merges) and is reported once per head commit — a notification, and a
// problem report that wakes the orchestrator when the PR is its work. A merge is a notification and a
// clean report (batched like a worker finishing).
//
// `mergePolicy.allPrs` marks EVERY open, non-draft PR of the repo on each tick, whatever its author
// (`by: "policy"`, workstream.ts `policyMarkPlan`). A person's cancel leaves a `mergeCancelled` memo
// with the head commit, so the policy does not mark that head again.
import * as agent from "./agent";
import * as db from "./db";
import * as primary from "./primary";
import * as gh from "./gh";
import * as prSync from "./prSync";
import * as git from "./git";
import * as notify from "./notify";
import { runsHere, type OrcaConfig, type RepoConfig } from "./config";
import { repoHere } from "./verbs";
import { mergedNotification } from "../shared/notifications";
import { mergeQueueReport, mergeRefusal, mergeVerdict, policyMarkPlan, type AgentActivity, type MergeCancelMemo, type MergeMark, type MergeVerdict } from "../web/src/workstream";

/** How often marked PRs are looked at. A check run takes minutes; a minute's lag on a merge is fine. */
export const MERGE_POLL_MS = 60_000;
const MARK = "mergeWhenGreen";
const CANCELLED = "mergeCancelled";

// Wired in index.ts: a report for the orchestrator (forwarded to its instance when it lives elsewhere).
// A hook, not an import, because the orchestrator imports this module for its `merge` verb.
let reportHook: ((text: string) => Promise<void>) | undefined;
export function onReport(fn: ((text: string) => Promise<void>) | undefined): void { reportHook = fn; }

const markOf = (e: db.Fields | undefined): MergeMark | undefined => {
  const m = e?.[MARK] as MergeMark | undefined;
  return m && typeof m === "object" ? m : undefined;
};

/** The repos whose queue THIS instance drives: checked out here, and not assigned to another
 *  instance — so two instances sharing the database don't both merge. */
const queueRepos = (cfg: OrcaConfig): RepoConfig[] => cfg.repos.filter((r) => repoHere(r) && runsHere(r, db.instanceName()));

/** Mark a PR (or a branch whose PR doesn't exist yet) merge-when-green. Refused up front when the
 *  repo's policy would never merge it, so the caller hears why now rather than never — unless
 *  `bypassPolicy` (the Enable-auto-merge fallback: GitHub refused it, and this is the user's own
 *  click, not the orchestrator's). Then looked at once immediately — an already-green PR merges on
 *  the spot. */
export async function request(cfg: OrcaConfig, repo: RepoConfig, target: { pr?: number; branch?: string }, opts: { small?: boolean; by: "orchestrator" | "user"; bypassPolicy?: boolean }): Promise<string> {
  const policy = repo.mergePolicy;
  const early = mergeRefusal(policy, { small: opts.small, exempt: opts.bypassPolicy });
  if (early) throw new Error(`Not queued: ${early}.`);
  let pr = target.pr;
  let branch = target.branch;
  // The database's PR state, read from GitHub just now (a command, so the sync job refreshes first).
  await prSync.refresh(repo, pr ? [pr] : []).catch(db.logUnlessDown(`orca: merge queue refresh of ${repo.name} failed`));
  if (pr) {
    branch = (await prSync.prByNumber(repo, pr))?.branch;
    if (!branch) throw new Error(`Not queued: ${repo.name} PR #${pr} is not known (no sync has read it).`);
  } else if (branch) pr = (await prSync.openPrs(repo).catch(() => [])).find((p) => p.branch === branch)?.number;
  if (!branch) throw new Error("merge needs --pr <number> or --branch <branch>");
  const mark: MergeMark = { pr, small: opts.small || undefined, by: opts.by, at: Date.now(), exempt: opts.bypassPolicy || undefined };
  await db.patchEnrichment(repo.name, branch, { [MARK]: mark, [CANCELLED]: null });
  if (!pr) return `Marked ${repo.name}/${branch} merge-when-green; it has no PR yet, and is merged once one is open, green and clean.`;
  const verdict = await look(cfg, repo, branch, mark);
  switch (verdict.action) {
    case "merge": return `Merged ${repo.name} PR #${pr}: it was already green and clean.`;
    case "wait": return `Queued ${repo.name} PR #${pr} to merge when green (${verdict.why}). Orca polls it and squash-merges it; you hear back when it merges or goes red. Nothing to watch.`;
    case "red": return `Queued ${repo.name} PR #${pr}, but it is red now (${verdict.why}). It merges itself once that is fixed and green.`;
    default: return `Not queued: ${verdict.why}.`;
  }
}

/** Unmark. `byPerson` (orca merge --cancel, the PR menu) also leaves a memo with the head commit,
 *  so mergePolicy.allPrs does not mark that head again. */
export async function cancel(repo: RepoConfig, branch: string, opts: { byPerson?: boolean; pr?: number } = {}): Promise<void> {
  if (!opts.byPerson) { await db.patchEnrichment(repo.name, branch, { [MARK]: null }); return; }
  const pr = opts.pr ?? markOf((await db.enrichment(repo.name))[branch])?.pr;
  const sha = pr ? (await prSync.prByNumber(repo, pr).catch(() => undefined))?.head : undefined;
  // No head known (a PR the sync never read): the next policy pass pins the head it sees.
  const memo: MergeCancelMemo = { sha, at: Date.now() };
  await db.patchEnrichment(repo.name, branch, { [MARK]: null, [CANCELLED]: memo });
}

/** mergePolicy.allPrs: mark each open, non-draft PR with no mark and no memo for its head. With the
 *  policy off, forget every memo, so turning it on again starts clean. */
async function policyPass(repo: RepoConfig): Promise<void> {
  const enrich = await db.enrichment(repo.name);
  const on = repo.mergePolicy?.allPrs === true;
  if (!on && !Object.values(enrich).some((e) => e?.[CANCELLED])) return; // nothing to do: no GitHub read
  const open = on ? await gh.openPrsAnyAuthor(repo.repoPath) : [];
  for (const step of policyMarkPlan(repo.mergePolicy, open, enrich, Date.now())) {
    if (step.action === "mark") await db.patchEnrichment(repo.name, step.branch, { [MARK]: step.mark, ...(step.forgetMemo ? { [CANCELLED]: null } : {}) });
    else if (step.action === "unmark") await db.patchEnrichment(repo.name, step.branch, { [MARK]: null });
    else if (step.action === "memo") await db.patchEnrichment(repo.name, step.branch, { [CANCELLED]: step.memo });
    else await db.patchEnrichment(repo.name, step.branch, { [CANCELLED]: null });
  }
}

let ticking = false;
/** One pass over every marked PR this instance drives (the minute timer in index.ts). */
export async function tick(cfg: OrcaConfig): Promise<void> {
  if (!primary.held()) return; // a secondary or a branch preview's bridge merges nothing (its caller checks too)
  if (ticking) return; // a slow gh pass must not overlap the next
  ticking = true;
  try {
    for (const repo of queueRepos(cfg)) {
      await policyPass(repo).catch(db.logUnlessDown(`orca: merge queue policy pass for ${repo.name} failed`));
      const marked = Object.entries(await db.enrichment(repo.name)).filter(([, e]) => markOf(e));
      watching.set(prSync.repoKey(repo), new Set(marked.map(([, e]) => markOf(e)!.pr).filter((n): n is number => Boolean(n))));
      if (!marked.length) continue;
      // A branch marked before its PR existed picks the PR up here.
      const open = marked.some(([, e]) => !markOf(e)!.pr) ? await prSync.openPrs(repo).catch(() => []) : [];
      for (const [branch, e] of marked) {
        let mark = markOf(e)!;
        if (!mark.pr) {
          const pr = open.find((p) => p.branch === branch)?.number;
          if (!pr) continue;
          mark = { ...mark, pr };
          await db.patchEnrichment(repo.name, branch, { [MARK]: mark });
        }
        await look(cfg, repo, branch, mark).catch(db.logUnlessDown(`orca: merge queue ${repo.name}#${mark.pr} failed`));
      }
    }
  } finally {
    prSync.watch("mergeQueue", watching); // the sync job keeps every marked PR's row fresh (fast interval)
    ticking = false;
  }
}
const watching = new Map<string, Set<number>>();

/** Whether the workstream's agent is running, or has a message queued behind it — either means its
 *  branch is about to change, so the queue must not merge the head it sees right now. */
async function agentActivity(repo: RepoConfig, branch: string): Promise<AgentActivity> {
  const wt = (await git.listWorktrees(repo.repoPath, repo.worktreeRoot)).find((w) => w.branch === branch);
  const running = Boolean(wt && agent.isRunning(wt.worktreePath));
  const queued = (await db.queuedMessages(repo.name, branch)).length;
  return { running, queued };
}

/** Look at one marked PR and act on the verdict. */
async function look(cfg: OrcaConfig, repo: RepoConfig, branch: string, mark: MergeMark): Promise<MergeVerdict> {
  const pr = mark.pr!;
  // The PR's row (the sync job keeps a marked PR's row fresh). Missing or old: wait, never merge on it.
  const [gate, activity] = await Promise.all([prSync.mergeGate(repo, pr), agentActivity(repo, branch)]);
  if (!gate) return { action: "wait", why: "its PR state is not synced yet" };
  const verdict = mergeVerdict(repo.mergePolicy, mark, gate, activity);
  const e = (await db.enrichment(repo.name))[branch] ?? {};
  const title = (typeof e.title === "string" && e.title) || gate.title;
  // Whose problem a red PR is. A policy mark is nobody's workstream: the report is how the
  // orchestrator hears of it.
  const theirs = mark.by === "orchestrator" || mark.by === "policy" || Boolean(e.orchestrated);
  const report = (v: MergeVerdict) => mergeQueueReport({ repo: repo.name, branch, title, pr, verdict: v, url: gate.url, by: mark.by, author: mark.author });
  switch (verdict.action) {
    case "wait": return verdict;
    case "gone": await cancel(repo, branch); return verdict;
    case "red": {
      if (mark.reportedSha === gate.headSha) return verdict; // already said, for this push
      await db.patchEnrichment(repo.name, branch, { [MARK]: { ...mark, reportedSha: gate.headSha } });
      // The same notification (and key) the PR list raises, so the bell shows one row, not two.
      await notify.prs(repo.name, [{ ...gate, head: gate.headSha, branch, title }]);
      if (theirs) await reportHook?.(report(verdict));
      return verdict;
    }
    case "refuse": {
      await cancel(repo, branch);
      // The policy must not mark and refuse this head again each minute.
      if (mark.by === "policy") await db.patchEnrichment(repo.name, branch, { [CANCELLED]: { sha: gate.headSha, at: Date.now() } satisfies MergeCancelMemo });
      await notify.emit({ repo: repo.name, branch, kind: "merge_refused", title, link: { pr }, key: `merge-refused:${repo.name}#${pr}:${gate.headSha}`, body: `Not merged on green: ${verdict.why}.` });
      if (theirs) await reportHook?.(report(verdict));
      return verdict;
    }
    case "merge": {
      if (gate.isDraft) await gh.markReady(repo.repoPath, pr);
      await gh.mergePr(repo.repoPath, pr);
      await cancel(repo, branch);
      await notify.emit(mergedNotification(repo.name, { number: pr, branch, title, by: "queue" }));
      if (theirs) await reportHook?.(report(verdict));
      return verdict;
    }
  }
}
