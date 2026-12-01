import { forRepo, GitHubError, GitHubNotFoundError, GitHubRateLimitError } from "./github";
import { mergeSafe } from "../web/src/workstream";
import { extractPreviewUrl } from "./previewUrl";
import type { LatestPr } from "../shared/prState";

export type CiStatus = "none" | "pending" | "passing" | "failing";
export type ReviewStatus = "none" | "review_required" | "changes_requested" | "approved";
export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type ReviewThreadEvidence = {
  id: string;
  path?: string;
  line?: number;
  author?: string;
  body: string;
  url?: string;
  resolved: boolean;
  alreadyHanded?: boolean;
  /** Review-signal fields (reviewSignal only): the code it was left on has since changed; the
   *  opener is a GitHub App / bot account; when it was opened. */
  outdated?: boolean;
  bot?: boolean;
  createdAt?: string;
};

export type CiFailureEvidence = {
  name: string;
  status?: string;
  url?: string;
  excerpt?: string;
};

export type PrStatus = {
  state: string; // OPEN | MERGED | CLOSED
  ciStatus: CiStatus;
  reviewStatus: ReviewStatus;
  mergeable: Mergeable;
};

// ---- GraphQL: the fields gh's `--json` asked for, and a normaliser back to gh's shape ----
// gh flattened GraphQL connections into arrays and the head commit's check rollup into
// `statusCheckRollup`. `flatPr` does the same, so every mapper below reads the shape it always did.
const ACTOR = "author{__typename,login,...on User{name}}";
const ROLLUP = "commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename,"
  + "...on CheckRun{name,status,conclusion,detailsUrl,startedAt,completedAt},...on StatusContext{context,state,targetUrl,createdAt}}}}}}}";
const COMMENTS = "comments(first:100){nodes{id,author{login},body,createdAt,url}}";
const REVIEWS = "reviews(first:100){nodes{id,author{login},body,submittedAt,url,state}}";
const LABELS = "labels(first:100){nodes{name}}";
const FILES = "files(first:100){nodes{path,additions,deletions}}";
const AUTO_MERGE = "autoMergeRequest{enabledAt,mergeMethod}";

const actor = (a: any) => a && { login: a.login, ...(a.name ? { name: a.name } : {}), ...(a.__typename === "Bot" ? { is_bot: true } : {}) };
const rollupItem = (c: any) => c?.__typename === "StatusContext"
  ? { __typename: c.__typename, context: c.context, state: c.state, targetUrl: c.targetUrl ?? undefined, startedAt: c.createdAt ?? undefined }
  : { __typename: c?.__typename, name: c?.name, status: c?.status, conclusion: c?.conclusion ?? "", detailsUrl: c?.detailsUrl ?? undefined, startedAt: c?.startedAt ?? undefined, completedAt: c?.completedAt ?? undefined };
/** One GraphQL PullRequest node in gh's `--json` shape. */
export function flatPr(p: any): any {
  if (!p) return p;
  const out: any = { ...p };
  for (const k of ["comments", "reviews", "labels", "files"]) if (p[k] && Array.isArray(p[k].nodes)) out[k] = p[k].nodes;
  for (const k of ["comments", "reviews"]) if (Array.isArray(out[k])) out[k] = out[k].map((x: any) => ({ ...x, author: actor(x.author) }));
  if ("commits" in p) {
    out.statusCheckRollup = (p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []).map(rollupItem);
    delete out.commits;
  }
  if (p.author) out.author = actor(p.author);
  return out;
}

/** `gh pr view <n> --json <fields>`: one PR of the repo at `cwd`, flattened. */
async function viewPr(cwd: string, pr: number, fields: string, op = "viewPr"): Promise<any> {
  const c = await forRepo(cwd, op);
  const d = await c.gql(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${fields}}}}`, { owner: c.owner, name: c.name, number: pr });
  const node = d?.repository?.pullRequest;
  if (!node) throw new GitHubNotFoundError(`no pull request #${pr} in ${c.slug}`, 404, "graphql");
  return flatPr(node);
}

/** `gh pr list --search …`: PRs of the repo at `cwd` matching `filter` (GitHub search syntax, e.g.
 *  `is:open author:@me`), newest first, at most `limit`, flattened. */
async function searchPrs(cwd: string, filter: string, limit: number, fields: string, op = "searchPrs"): Promise<any[]> {
  const c = await forRepo(cwd, op);
  const q = `repo:${c.slug} is:pr ${filter} sort:created-desc`;
  const out: any[] = [];
  let after: string | null = null;
  while (out.length < limit) {
    const first = Math.min(100, limit - out.length);
    const d: any = await c.gql(`query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage,endCursor},nodes{...on PullRequest{${fields}}}}}`, { q, first, after });
    const page = d?.search;
    out.push(...(page?.nodes ?? []).filter((n: any) => n && typeof n.number === "number").map(flatPr));
    if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return out;
}

/** The GraphQL node id of PR `pr` — what a mutation takes. */
async function prNodeId(cwd: string, pr: number): Promise<string> {
  const id = (await viewPr(cwd, pr, "id", "prNodeId")).id;
  if (typeof id !== "string") throw new GitHubNotFoundError(`no pull request #${pr}`, 404, "graphql");
  return id;
}

/** One PR mutation (`gh pr ready / merge`), by name, with the PR's node id. */
async function mutatePr(cwd: string, pr: number, mutation: string, extra = ""): Promise<any> {
  const c = await forRepo(cwd, mutation);
  const id = await prNodeId(cwd, pr);
  return after(cwd, c.gql(`mutation($id:ID!){${mutation}(input:{pullRequestId:$id${extra}}){clientMutationId}}`, { id }));
}

/** A mutation's answer, and the repo's PR caches dropped whether it worked or not: the next read is
 *  fresh. Then the write hook runs (server/prSync.ts refreshes the repo's rows at once). */
async function after<T>(cwd: string, p: Promise<T>): Promise<T> {
  try { return await p; } finally {
    invalidatePrs(cwd);
    await writeHook?.(cwd).catch(() => {});
  }
}
let writeHook: ((cwd: string) => Promise<void>) | undefined;
/** Run after every PR write (create, edit, label, close, ready, draft, merge, auto-merge). */
export function setWriteHook(f: ((cwd: string) => Promise<void>) | undefined): void { writeHook = f; }

const REVIEW_BODY_LIMIT = 1_200;
const REVIEW_TOTAL_LIMIT = 8_000;
const CI_EXCERPT_LIMIT = 2_000;
const CI_TOTAL_LIMIT = 8_000;
const botLogin = (login?: string) => !login || login.endsWith("[bot]") || /^(?:github-actions|dependabot)$/i.test(login);
const truncate = (value: string, limit: number) => value.length > limit ? `${value.slice(0, limit - 16)}\n…(truncated)…` : value;

/** One PR conversation item — an issue-level comment or a submitted review's top-level body — as
 *  opposed to an inline thread. These have no native "handled" bit on GitHub, so Orca remembers
 *  when it last handed them over (enrichment `commentsSeenAt`) and only surfaces newer ones. */
export type ConversationComment = {
  id: string; kind: "comment" | "review"; author?: string; createdAt: string; body: string; url?: string;
  /** reviewSignal only: a review's state (APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED) and
   *  whether the author is a bot account. */
  state?: string; bot?: boolean;
};

const COMMENTS_MAX = 30;

/** Conversation comments and review summaries on a PR newer than `since` (ISO), from everyone but
 *  the PR's author — Orca runs the agent AS the author, so its own replies are never re-surfaced.
 *  Deliberately no other filtering (bots included): what needs a response is the agent's call.
 *  Newest-last, bounded to the last COMMENTS_MAX and the same total size as thread evidence. */
export async function conversationComments(cwd: string, pr: number, since?: string): Promise<ConversationComment[]> {
  const j = await viewPr(cwd, pr, `${ACTOR},${COMMENTS},${REVIEWS}`, "conversationComments") as {
    author?: { login?: string };
    comments?: Array<{ id?: string; author?: { login?: string }; body?: string; createdAt?: string; url?: string }>;
    reviews?: Array<{ id?: string; author?: { login?: string }; body?: string; submittedAt?: string; url?: string; state?: string }>;
  };
  const me = j.author?.login;
  const items: ConversationComment[] = [];
  for (const c of j.comments ?? []) {
    if (!c.createdAt || c.author?.login === me || (since && c.createdAt <= since) || !c.body?.trim()) continue;
    items.push({ id: c.id ?? c.url ?? c.createdAt, kind: "comment", author: c.author?.login, createdAt: c.createdAt, body: truncate(c.body.trim(), REVIEW_BODY_LIMIT), url: c.url });
  }
  for (const r of j.reviews ?? []) {
    if (!r.submittedAt || r.author?.login === me || (since && r.submittedAt <= since) || !r.body?.trim()) continue;
    items.push({ id: r.id ?? r.url ?? r.submittedAt, kind: "review", author: r.author?.login, createdAt: r.submittedAt, body: truncate(r.body.trim(), REVIEW_BODY_LIMIT), url: r.url });
  }
  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const recent = items.slice(-COMMENTS_MAX);
  const out: ConversationComment[] = [];
  let used = 0;
  for (const item of recent.reverse()) { // keep the newest when the size cap bites
    const size = JSON.stringify(item).length;
    if (used + size > REVIEW_TOTAL_LIMIT) break;
    used += size;
    out.unshift(item);
  }
  return out;
}

/** Unresolved inline review threads for one PR. This GraphQL call is intentionally on-demand. */
export async function reviewEvidence(cwd: string, pr: number): Promise<ReviewThreadEvidence[]> {
  const c = await forRepo(cwd, "reviewEvidence");
  const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id,isResolved,path,line,originalLine,comments(first:20){nodes{author{login},body,url}}}}}}}`;
  const nodes = (await c.gql(query, { owner: c.owner, name: c.name, number: pr }))?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  const evidence: ReviewThreadEvidence[] = [];
  let used = 0;
  for (const thread of nodes) {
    if (thread?.isResolved || typeof thread?.id !== "string") continue;
    const comments = (thread.comments?.nodes ?? []).filter((comment: any) => !botLogin(comment?.author?.login));
    if (!comments.length) continue;
    const body = truncate(comments.slice(-3).map((comment: any) => {
      const author = comment.author?.login;
      return comments.length > 1 && author ? `${author}: ${comment.body ?? ""}` : String(comment.body ?? "");
    }).join("\n\n").trim(), REVIEW_BODY_LIMIT);
    if (!body) continue;
    const item: ReviewThreadEvidence = {
      id: thread.id, path: thread.path || undefined, line: thread.line ?? thread.originalLine ?? undefined,
      author: comments.at(-1)?.author?.login, body, url: comments.at(-1)?.url || undefined, resolved: false,
    };
    const size = JSON.stringify(item).length;
    if (used + size > REVIEW_TOTAL_LIMIT) break;
    used += size;
    evidence.push(item);
  }
  return evidence;
}

/** Everything the board's review cluster and the PR page's Review panel are derived from
 *  (workstream.ts `reviewDigest`), in ONE GraphQL call: every review with its state (approvals have
 *  no body, so conversationComments can't carry them), every conversation comment, and every inline
 *  thread — resolved and bot ones included, with the opener as author — because deciding what is
 *  human, severe or actionable is the pure derivation's job, not the adapter's. The PR author's own
 *  comments are dropped as in conversationComments; their thread openers are kept but marked by
 *  `prAuthor`, so the derivation can exclude them. Bodies are bounded; the heuristics only read the top. */
export type ReviewSignal = {
  prAuthor?: string; threads: ReviewThreadEvidence[]; comments: ConversationComment[];
  /** When the PR's latest commit landed — a top-level comment/review posted before this can never
   *  become stale-proof the way an inline thread can (there's no "resolved" bit), so the severity
   *  dot only counts one posted AFTER it. Missing on an older fixture/caller: treated as "no cutoff". */
  headCommitAt?: string;
};

const SIGNAL_BODY_LIMIT = 600;

// One read per PR serves every tab's review cluster and the upkeep tick for 9 × prCacheMs (3 min).
const signalCache = new Map<string, { at: number; value?: ReviewSignal; inflight?: Promise<ReviewSignal> }>();
export function reviewSignal(cwd: string, pr: number): Promise<ReviewSignal> {
  const key = `${cwd}#${pr}`;
  const hit = signalCache.get(key);
  if (hit?.value && Date.now() - hit.at < 9 * prCacheMs()) return Promise.resolve(hit.value);
  if (hit?.inflight) return hit.inflight;
  const inflight = readReviewSignal(cwd, pr)
    .then((value) => { signalCache.set(key, { at: Date.now(), value }); return value; })
    .catch((e) => { if (hit?.value) signalCache.set(key, hit); else signalCache.delete(key); throw e; });
  signalCache.set(key, { at: hit?.at ?? 0, value: hit?.value, inflight });
  return inflight;
}

async function readReviewSignal(cwd: string, pr: number): Promise<ReviewSignal> {
  const c = await forRepo(cwd, "reviewSignal");
  const who = "author{__typename,login}";
  const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){author{login},`
    + `commits(last:1){nodes{commit{committedDate}}},`
    + `reviews(last:100){nodes{id,${who},state,body,submittedAt,url}},`
    + `comments(last:100){nodes{id,${who},body,createdAt,url}},`
    + `reviewThreads(first:100){nodes{id,isResolved,isOutdated,path,line,originalLine,comments(first:1){nodes{${who},body,url,createdAt}}}}}}}`;
  const p = (await c.gql(query, { owner: c.owner, name: c.name, number: pr }))?.repository?.pullRequest ?? {};
  const prAuthor: string | undefined = p.author?.login;
  const headCommitAt: string | undefined = p.commits?.nodes?.[0]?.commit?.committedDate || undefined;
  const isBot = (a: any) => a?.__typename === "Bot" || botLogin(a?.login);
  const body = (b: unknown) => truncate(String(b ?? "").trim(), SIGNAL_BODY_LIMIT);
  const comments: ConversationComment[] = [];
  for (const r of p.reviews?.nodes ?? []) {
    if (!r?.submittedAt || (prAuthor && r.author?.login === prAuthor)) continue;
    comments.push({ id: r.id ?? r.url ?? r.submittedAt, kind: "review", author: r.author?.login, createdAt: r.submittedAt, body: body(r.body), url: r.url, state: r.state, bot: isBot(r.author) });
  }
  for (const c of p.comments?.nodes ?? []) {
    if (!c?.createdAt || (prAuthor && c.author?.login === prAuthor) || !String(c.body ?? "").trim()) continue;
    comments.push({ id: c.id ?? c.url ?? c.createdAt, kind: "comment", author: c.author?.login, createdAt: c.createdAt, body: body(c.body), url: c.url, bot: isBot(c.author) });
  }
  comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const threads: ReviewThreadEvidence[] = [];
  for (const t of p.reviewThreads?.nodes ?? []) {
    const first = t?.comments?.nodes?.[0];
    if (typeof t?.id !== "string" || !first) continue;
    threads.push({
      id: t.id, path: t.path || undefined, line: t.line ?? t.originalLine ?? undefined, author: first.author?.login, body: body(first.body),
      url: first.url || undefined, resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated), bot: isBot(first.author), createdAt: first.createdAt,
    });
  }
  return { prAuthor, threads, comments, headCommitAt };
}

function usefulLogExcerpt(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return undefined;
  const hits = lines.map((line, i) => /(?:error|fail|exception|panic|fatal|assert|exit code)/i.test(line) ? i : -1).filter((i) => i >= 0);
  const selected = hits.length
    ? [...new Set(hits.flatMap((i) => Array.from({ length: 7 }, (_, n) => i - 3 + n)).filter((i) => i >= 0 && i < lines.length))].map((i) => lines[i])
    : lines.slice(-30);
  return truncate(selected.join("\n"), CI_EXCERPT_LIMIT);
}

/** `gh run view <id> --log-failed`: the logs of the run's failed jobs, each line prefixed by its job
 *  name as gh did. A log download redirects to a storage host, which must not get the token. */
async function failedRunLog(cwd: string, runId: string): Promise<string> {
  const c = await forRepo(cwd, "failedRunLog");
  const jobs = (await c.rest<{ jobs?: Array<{ id: number; name?: string; conclusion?: string | null }> }>(`{repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`))?.jobs ?? [];
  const failed = jobs.filter((j) => j.conclusion && FAIL.has(j.conclusion.toUpperCase()));
  const parts: string[] = [];
  for (const job of failed) {
    const log = String(await c.rest(`{repo}/actions/jobs/${job.id}/logs`, { accept: "application/vnd.github.v3.raw", redirectWithoutAuth: true }) ?? "");
    parts.push(log.split(/\r?\n/).filter(Boolean).map((line) => `${job.name ?? "job"}\t${line}`).join("\n"));
  }
  return parts.join("\n");
}

/** Failing checks plus bounded GitHub Actions failed-step logs for one PR, fetched on demand. */
export async function ciEvidence(cwd: string, pr: number): Promise<CiFailureEvidence[]> {
  const checks = (await viewPr(cwd, pr, ROLLUP, "ciEvidence")).statusCheckRollup ?? [];
  const failures = checks.filter((check: any) => checkOutcome(check) === "failing");
  const result: CiFailureEvidence[] = [];
  const logs = new Map<string, string | undefined>();
  let used = 0;
  for (const check of failures) {
    const name = check.name ?? check.context ?? "unnamed check";
    const url = check.detailsUrl ?? check.targetUrl ?? undefined;
    const runId = typeof url === "string" ? url.match(/\/actions\/runs\/(\d+)/)?.[1] : undefined;
    let excerpt: string | undefined;
    if (runId) {
      if (!logs.has(runId)) {
        try { logs.set(runId, usefulLogExcerpt(await failedRunLog(cwd, runId))); }
        catch { logs.set(runId, undefined); }
      }
      excerpt = logs.get(runId);
    }
    const item: CiFailureEvidence = { name, status: check.conclusion ?? check.state ?? undefined, url, excerpt };
    const size = JSON.stringify(item).length;
    if (used + size > CI_TOTAL_LIMIT) {
      const withoutLog = { name, status: item.status, url };
      if (used + JSON.stringify(withoutLog).length > CI_TOTAL_LIMIT) break;
      result.push(withoutLog);
      used += JSON.stringify(withoutLog).length;
    } else {
      result.push(item); used += size;
    }
  }
  return result;
}

/** Open a PR from the worktree's branch. Returns PR number + url. */
export async function createPr(
  worktreePath: string,
  opts: { title: string; body: string; base: string; head: string; draft?: boolean },
): Promise<{ number: number; url: string }> {
  const c = await forRepo(worktreePath, "createPr");
  const res = await after(worktreePath, c.rest<{ number: number; html_url: string }>("{repo}/pulls", {
    method: "POST", body: { title: opts.title, body: opts.body, base: opts.base, head: opts.head, draft: Boolean(opts.draft) },
  }));
  return { number: res.number, url: res.html_url };
}

export type PrSummary = PrStatus & {
  number: number; title: string; branch: string; base?: string; url: string; isDraft: boolean; autoMergeEnabled: boolean;
  /** GitHub's own merge method for the auto-merge request (squash/merge/rebase), lowercased — the
   *  status pill's tooltip names it so "it'll merge itself" also says how. Undefined when off. */
  autoMergeMethod?: string;
  previewUrl?: string; hasPreviewLabel?: boolean; externalFeedback: number; failingChecks?: string[]; feedback?: string[];
  /** The PR's own diffstat — gh computes it in the same list call, so the Agents row's +/- is free. */
  additions: number; deletions: number;
  /** The PR's head commit — what a CI notification is keyed on, and what cleanup calls "pushed". */
  head?: string;
  /** Changed paths (at most 100) and their true count: the merge queue's deny-path check. */
  files?: string[]; changedFiles?: number;
  /** When the sync job last read this PR from GitHub (ms; server/prSync.ts). */
  syncedAt?: number;
  /** Set when that read is older than two sync intervals: the card shows its age. A caller that ACTS
   *  on CI, review or conflicts (upkeep, followers) skips such a row. */
  staleAt?: number;
};

/** Count HUMAN feedback on a PR: issue comments + reviews left by someone other than the author,
 *  excluding bots (login ends in `[bot]` — CI/preview/coverage). Drives "Follow PR": a rise in this
 *  count means a coworker left new feedback to address. Excluding the author (and thus Orca's own
 *  agent, which acts as you) is what stops the follow loop re-triggering on its own replies. */
export function countExternalFeedback(
  authorLogin: string,
  comments: Array<{ author?: { login?: string } }> = [],
  reviews: Array<{ author?: { login?: string }; state?: string }> = [],
): number {
  const isOther = (login?: string) => Boolean(login) && login !== authorLogin && !login!.endsWith("[bot]");
  const c = comments.filter((x) => isOther(x.author?.login)).length;
  const r = reviews.filter((x) => isOther(x.author?.login) && (x.state === "COMMENTED" || x.state === "CHANGES_REQUESTED")).length;
  return c + r;
}

// High-level PR fields, cheap to list. Deliberately EXCLUDES the two per-PR fields gh fetches one
// call at a time — `comments` and `statusCheckRollup` (CI). Together they turn a ~3s list of 200
// PRs into ~14s, so both are detail-only (see listReviewPrs / prDetail). What's left are plain
// index fields (state/draft/mergeable/reviewDecision) that come back in the single list call —
// additions/deletions among them, so the Agents row's diffstat costs nothing extra.
const PR_META_FIELDS = `number,title,headRefName,headRefOid,baseRefName,url,state,isDraft,mergeable,reviewDecision,${AUTO_MERGE},additions,deletions`;
type RawPr = {
  number: number; title: string; headRefName: string; headRefOid?: string; baseRefName?: string; url: string;
  state: string; isDraft: boolean; mergeable: string; reviewDecision: string;
  autoMergeRequest?: { enabledAt?: string; mergeMethod?: string } | null;
  additions?: number; deletions?: number;
  statusCheckRollup: Array<{ name?: string; context?: string; conclusion?: string; state?: string }>;
  author?: { login?: string };
  comments?: Array<{ author?: { login?: string }; body?: string }>;
  reviews?: Array<{ author?: { login?: string }; state?: string; body?: string }>;
  labels?: Array<{ name?: string }>;
  files?: Array<{ path: string }>; changedFiles?: number;
};
const checkName = (c: { name?: string; context?: string }) => c.name ?? c.context ?? "";
/** Keep only the checks that GATE merge (GitHub's required set). Empty `required` → keep all, so a
 *  repo with no branch protection behaves as before and advisory bots there still show. */
const gatingChecks = <T extends { name?: string; context?: string }>(checks: T[], required: Set<string>): T[] =>
  required.size ? checks.filter((c) => required.has(checkName(c))) : checks;
const mapSummary = (j: RawPr, required: Set<string> = new Set(), previewLabelName?: string): PrSummary => {
  const author = j.author?.login ?? "";
  const isOther = (login?: string) => Boolean(login) && login !== author && !login!.endsWith("[bot]");
  const feedback = [
    ...(j.comments ?? []).filter((x) => isOther(x.author?.login)).map((x) => x.body?.trim() ?? ""),
    ...(j.reviews ?? []).filter((x) => isOther(x.author?.login) && (x.state === "COMMENTED" || x.state === "CHANGES_REQUESTED")).map((x) => x.body?.trim() ?? ""),
  ].filter(Boolean).slice(-10);
  // Only required checks decide CI pass/fail (badge, Merge gate, Fix CI); advisory bots are ignored.
  const gating = gatingChecks(j.statusCheckRollup ?? [], required);
  const failingChecks = gating
    .filter((check) => checkOutcome(check) === "failing")
    .map((check) => checkName(check) || "unnamed check");
  return {
    number: j.number,
    title: j.title,
    branch: j.headRefName,
    head: j.headRefOid || undefined,
    base: j.baseRefName, // the PR's target — diffstats must be measured against it, not the repo default
    url: j.url,
    state: j.state,
    isDraft: Boolean(j.isDraft),
    autoMergeEnabled: Boolean(j.autoMergeRequest),
    autoMergeMethod: j.autoMergeRequest?.mergeMethod?.toLowerCase() || undefined,
    ciStatus: rollupCi(gating),
    reviewStatus: mapReview(j.reviewDecision ?? ""),
    mergeable: (j.mergeable as Mergeable) ?? "UNKNOWN",
    previewUrl: j.comments ? extractPreviewUrl(j.comments) : undefined,
    hasPreviewLabel: previewLabelName ? (j.labels ?? []).some((l) => l.name === previewLabelName) : undefined,
    externalFeedback: countExternalFeedback(j.author?.login ?? "", j.comments, j.reviews),
    failingChecks: failingChecks.length ? failingChecks : undefined,
    feedback: feedback.length ? feedback : undefined,
    additions: j.additions ?? 0,
    deletions: j.deletions ?? 0,
    ...(j.files ? { files: j.files.map((f) => f.path), changedFiles: j.changedFiles ?? j.files.length } : {}),
  };
};

/** List the current user's open PRs with status, from GitHub. Fetches CI, comments + reviews too
 *  (there are few of your own PRs) so the board shows checks, links the deploy preview, and "Follow
 *  PR" can react to new reviewer feedback.
 *
 *  Only the PR-state sync job calls it (server/prSync.ts); every reader reads the `pr_state` table.
 *  One read is shared while in flight and for `prCacheMs()`; a write here drops it. It throws when
 *  GitHub cannot be asked: the database keeps the last known state. */
export async function listPrs(cwd: string, previewLabelName = "preview"): Promise<PrSummary[]> {
  const entry = openCache.get(cwd) ?? {};
  openCache.set(cwd, entry);
  const map = (r: OpenRead) => r.raw.map((j) => mapSummary(j, (j.baseRefName && r.required.get(j.baseRefName)) || new Set(), previewLabelName));
  // A repo with no open PR is read 6× less often: 7 of 9 repos had none, polled like the busy ones.
  if (entry.read && Date.now() - entry.read.at < (entry.read.raw.length ? prCacheMs() : 6 * prCacheMs())) return map(entry.read);
  const inflight = entry.inflight ??= readOpen(cwd)
    .then((r) => {
      // A PR left the open list (merged or closed, maybe outside Orca): the done lists are old now.
      // Without this, the row read as a local branch until the merged list's own refresh.
      const now = new Set(r.raw.map((p) => p.number));
      if (entry.read?.raw.some((p) => !now.has(p.number))) dropDone(cwd);
      entry.read = r;
      return r;
    })
    .finally(() => { entry.inflight = undefined; });
  return map(await inflight);
}

type OpenRead = { raw: RawPr[]; required: Map<string, Set<string>>; at: number };
const openCache = new Map<string, { read?: OpenRead; inflight?: Promise<OpenRead> }>();

async function readOpen(cwd: string): Promise<OpenRead> {
  // gh pr list's default --limit is 30.
  const raw = await searchPrs(cwd, "is:open author:@me", 30, `${PR_META_FIELDS},${ROLLUP},${COMMENTS},${ACTOR},${REVIEWS},${LABELS}`, "listPrs") as RawPr[];
  // Resolve each distinct base branch's required-check set once, so CI status reflects only checks
  // that actually gate merge (advisory bots like an AI reviewer don't turn the badge red).
  const bases = [...new Set(raw.map((p) => p.baseRefName).filter((b): b is string => Boolean(b)))];
  const required = new Map(await Promise.all(bases.map(async (b) => [b, await requiredChecks(cwd, b)] as const)));
  return { raw, required, at: Date.now() };
}

/** How long one open-PR read serves every caller. `ORCA_GH_PR_CACHE_MS` overrides it (the tests set
 *  0, so a changed fixture reads at once). 20s: the board's active poll is 8s per tab. */
export function prCacheMs(): number {
  const v = Number(process.env.ORCA_GH_PR_CACHE_MS);
  return process.env.ORCA_GH_PR_CACHE_MS !== undefined && Number.isFinite(v) && v >= 0 ? v : 20_000;
}

/** Drop the cached open-PR read of the repo at `cwd` (after a mutation: create, merge, close…). */
export function invalidatePrs(cwd: string): void {
  const e = openCache.get(cwd);
  if (e) e.read = e.read && { ...e.read, at: 0 }; // kept as the last known state, never served as fresh
  dropDone(cwd);
  for (const k of signalCache.keys()) if (k.startsWith(`${cwd}#`)) signalCache.delete(k);
}
function dropDone(cwd: string): void {
  mergedCache.delete(cwd);
  closedCache.delete(cwd);
  for (const k of mergedSinceCache.keys()) if (k.startsWith(`${cwd}\0`)) mergedSinceCache.delete(k);
}
/** Clear every PR cache (tests). */
export function resetPrCaches(): void {
  openCache.clear(); mergedCache.clear(); closedCache.clear(); mergedSinceCache.clear(); signalCache.clear(); requiredCache.clear(); viewers.clear();
}

/** An error that means "GitHub could not be asked now" (not "this repo has no GitHub remote"). */
export function githubUnavailable(e: unknown): boolean {
  if (e instanceof GitHubRateLimitError) return true;
  return e instanceof GitHubError && e.path !== "" && (e.status === 0 || e.status >= 500);
}

const viewers = new Map<string, string>();
/** The open PRs of the account by REST (`GET pulls`, ETag: a 304 is free), merged over `known`: the
 *  sync job's read while the GraphQL budget is spent. Which PRs are open, their heads and titles are
 *  fresh; CI, review and mergeable stay the known values (REST has them only per PR). */
export async function openPrsRest(cwd: string, known: PrSummary[]): Promise<PrSummary[]> {
  const c = await forRepo(cwd, "listPrsRest");
  const me = viewers.get(c.token) ?? (await c.rest<{ login: string }>("user")).login;
  viewers.set(c.token, me);
  const pulls = await c.rest<any[]>("{repo}/pulls?state=open&per_page=100");
  const byNumber = new Map(known.map((p) => [p.number, p]));
  return pulls.filter((p) => p?.user?.login === me).slice(0, 30).map((p): PrSummary => {
    const k = byNumber.get(p.number);
    return {
      ciStatus: "none", reviewStatus: "none", mergeable: "UNKNOWN", externalFeedback: 0, additions: 0, deletions: 0,
      ...k,
      number: p.number, title: p.title ?? k?.title ?? "", branch: p.head?.ref ?? k?.branch ?? "", head: p.head?.sha || k?.head,
      base: p.base?.ref ?? k?.base, url: p.html_url ?? k?.url ?? "", state: "OPEN", isDraft: Boolean(p.draft),
      autoMergeEnabled: Boolean(p.auto_merge), autoMergeMethod: p.auto_merge?.merge_method || k?.autoMergeMethod,
      // A new head since the last known read: its CI and mergeable are unknown, not the old ones.
      ...(k && k.head && p.head?.sha && k.head !== p.head.sha ? { ciStatus: "pending" as const, failingChecks: undefined, mergeable: "UNKNOWN" as const } : {}),
    };
  });
}

/** Every open PR of the repo, any author (REST `GET pulls`, ETag, first 100): what
 *  mergePolicy.allPrs marks. The sync's own open list is `author:@me` only. */
export async function openPrsAnyAuthor(cwd: string): Promise<Array<{ number: number; branch: string; head?: string; isDraft: boolean; author?: string; fork: boolean }>> {
  const pulls = await (await forRepo(cwd, "openPrsAnyAuthor")).rest<any[]>("{repo}/pulls?state=open&per_page=100");
  return (pulls ?? []).map((p) => ({
    number: p.number, branch: p.head?.ref ?? "", head: p.head?.sha || undefined, isDraft: Boolean(p.draft), author: p.user?.login || undefined,
    fork: Boolean(p.head?.repo?.full_name && p.base?.repo?.full_name && p.head.repo.full_name !== p.base.repo.full_name),
  }));
}

/** One PR by REST (`GET pulls/<n>`, ETag): how a PR that left the open list ended, with no GraphQL. */
export async function prRest(cwd: string, pr: number): Promise<{ number: number; state: "OPEN" | "MERGED" | "CLOSED"; branch: string; head?: string; base?: string; title: string; url: string; isDraft: boolean; mergedAt?: number; closedAt?: number }> {
  const p = await (await forRepo(cwd, "prRest")).rest<any>(`{repo}/pulls/${pr}`);
  const ms = (iso?: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : undefined);
  return {
    number: p.number ?? pr, state: p.merged_at ? "MERGED" : p.state === "closed" ? "CLOSED" : "OPEN", branch: p.head?.ref ?? "", head: p.head?.sha || undefined,
    base: p.base?.ref || undefined, title: p.title ?? "", url: p.html_url ?? "", isDraft: Boolean(p.draft), mergedAt: ms(p.merged_at), closedAt: ms(p.closed_at),
  };
}

/** The branch's most recent PR in any state (REST `GET pulls?head=`, newest first), else undefined.
 *  Read at once before a create, not from the sync table: a merge seconds ago must count. */
export async function latestPrForBranch(cwd: string, branch: string): Promise<LatestPr | undefined> {
  const c = await forRepo(cwd, "latestPrForBranch");
  const pulls = await c.rest<any[]>(`{repo}/pulls?head=${encodeURIComponent(`${c.owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=1`);
  const p = pulls?.[0];
  if (!p) return undefined;
  return { number: p.number, state: p.merged_at ? "MERGED" : p.state === "closed" ? "CLOSED" : "OPEN", head: p.head?.sha || undefined };
}

const REQUIRED_TTL_MS = 5 * 60_000;
const requiredCache = new Map<string, { at: number; checks: Set<string> }>();

/** The check names that GATE merge for a branch — GitHub's own required status checks (classic branch
 *  protection AND rulesets, already merged by the `rules/branches` endpoint), read once per base and
 *  cached. Everything else (advisory bots) is ignored when deciding CI pass/fail. An empty set (no
 *  protection, or any error/permission issue) means callers don't filter — preserving all-checks
 *  behaviour so a repo without protection still surfaces failures. */
export async function requiredChecks(cwd: string, branch: string): Promise<Set<string>> {
  const key = `${cwd}::${branch}`;
  const hit = requiredCache.get(key);
  if (hit && Date.now() - hit.at < REQUIRED_TTL_MS) return hit.checks;
  const checks = new Set<string>();
  try {
    const rules = await (await forRepo(cwd, "requiredChecks")).rest(`{repo}/rules/branches/${branch}`) as Array<{ type?: string; parameters?: { required_status_checks?: Array<{ context?: string }> } }>;
    for (const r of rules) if (r.type === "required_status_checks") for (const c of r.parameters?.required_status_checks ?? []) if (c.context) checks.add(c.context);
  } catch { /* no protection / no access → empty set → callers keep the all-checks behaviour */ }
  requiredCache.set(key, { at: Date.now(), checks });
  return checks;
}

export type ReviewPr = PrSummary & { author: string; authorName: string; updatedAt: string };

const REVIEW_FIELDS = `number,title,headRefName,baseRefName,url,state,isDraft,reviewDecision,${ACTOR},updatedAt`;

async function fetchReviewPrs(cwd: string): Promise<ReviewPr[]> {
  // `-author:@me` (gh expands @me to the authenticated user) excludes your own PRs server-side.
  // High limit so the queue shows *all* open coworker PRs (gh's default is only 30).
  // Fields GitHub computes PER PR (mergeable, autoMergeRequest) are left out: over ~250 PRs they add
  // seconds, and the queue doesn't show them — the PR page fetches its own (prDetail). reviewDecision
  // stays: approved / changes requested is what a review queue is for.
  const arr = await searchPrs(cwd, "is:open -author:@me", 500, REVIEW_FIELDS, "listReviewPrs") as Array<RawPr & { author?: { login?: string; name?: string }; updatedAt?: string }>;
  return arr
    .map((j) => ({ ...mapSummary(j), author: j.author?.login ?? "", authorName: j.author?.name || j.author?.login || "", updatedAt: j.updatedAt ?? "" }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

// The review queue re-fetches on every page mount + a 15s client poll, per repo — but each `gh pr
// list` is a ~3s network round-trip, and coworker PRs change slowly. So cache per repo and serve
// stale-while-revalidate: return the cached list instantly, refreshing in the background when it's
// older than the TTL. First load pays the round-trip — which the bridge does itself at startup
// (index.ts), so no caller ever waits the ~5-12s cold fetch; every call after is instant.
const REVIEW_TTL_MS = 30_000;
const reviewCache = new Map<string, { at: number; prs: ReviewPr[]; inflight?: Promise<ReviewPr[]> }>();

/** Open PRs authored by OTHERS — the coworker review queue (a timeline, newest-updated first). A
 *  lightweight META list only: no comments (so it stays fast for a large queue). Deeper info incl.
 *  the deploy-preview URL comes from prDetail when you click into a specific PR. Cached per repo. */
export function listReviewPrs(cwd: string): Promise<ReviewPr[]> {
  const hit = reviewCache.get(cwd);
  const refresh = () => {
    const inflight = fetchReviewPrs(cwd)
      .then((prs) => { reviewCache.set(cwd, { at: Date.now(), prs }); return prs; })
      .catch((e) => {
        const c = reviewCache.get(cwd);
        if (c?.at) c.inflight = undefined; // had real data before — keep serving it, allow a later retry
        else reviewCache.delete(cwd); // cold failure: drop the placeholder so the error surfaces, not an empty queue
        throw e;
      });
    reviewCache.set(cwd, { at: hit?.at ?? 0, prs: hit?.prs ?? [], inflight });
    return inflight;
  };
  if (!hit) return refresh(); // cold: must wait for the first fetch
  if (Date.now() - hit.at > REVIEW_TTL_MS && !hit.inflight) void refresh().catch(() => {}); // stale: refresh in background
  return Promise.resolve(hit.prs); // serve cached immediately
}

export type PrDetail = PrStatus & {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
  head: string;
  base: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: { path: string; additions: number; deletions: number }[];
  /** A submitted review: its state, plus (when it has one) its top-level body, when and where. */
  reviews: { author: string; state: string; body?: string; submittedAt?: string; url?: string; bot?: boolean }[];
  comments: { author: string; body: string; createdAt?: string; url?: string; bot?: boolean }[];
  checks: PrCheck[];
  previewUrl?: string;
  autoMergeEnabled: boolean;
  autoMergeMethod?: string;
};

/** One check on the PR page: its outcome, the logs link, and when it ran (for its duration).
 *  `skipped` marks a SKIPPED / NEUTRAL conclusion — passing for the rollup, but not worth a row. */
export type PrCheck = { name: string; status: CiStatus; url?: string; startedAt?: string; completedAt?: string; skipped?: boolean };

function prCheck(c: any): PrCheck {
  const o = c.conclusion || c.state || "";
  const check: PrCheck = { name: c.name ?? c.context ?? "check", status: checkOutcome(c) };
  const url = c.detailsUrl || c.targetUrl;
  if (url) check.url = url;
  if (c.startedAt) check.startedAt = c.startedAt;
  if (c.completedAt) check.completedAt = c.completedAt;
  if (o === "SKIPPED" || o === "NEUTRAL") check.skipped = true;
  return check;
}

function checkOutcome(c: { conclusion?: string; state?: string }): CiStatus {
  const o = c.conclusion || c.state || "PENDING";
  if (FAIL.has(o)) return "failing";
  if (PASS.has(o)) return "passing";
  return "pending";
}

/** Drop the keys gh didn't give us, so a sparse fixture or an old PR reads back unchanged. */
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Full detail for one PR — overview, files, reviews, comments. */
export async function prDetail(cwd: string, pr: number): Promise<PrDetail> {
  // deno-lint-ignore no-explicit-any -- GitHub's json is broad; we normalise below
  const j = await viewPr(cwd, pr,
    `number,title,body,${ACTOR},state,url,headRefName,baseRefName,additions,deletions,changedFiles,${FILES},${REVIEWS},${COMMENTS},mergeable,reviewDecision,${ROLLUP},${AUTO_MERGE}`, "prDetail") as any;
  return {
    number: j.number,
    title: j.title ?? "",
    body: j.body ?? "",
    author: j.author?.login ?? "",
    state: j.state,
    url: j.url ?? "",
    head: j.headRefName ?? "",
    base: j.baseRefName ?? "",
    additions: j.additions ?? 0,
    deletions: j.deletions ?? 0,
    changedFiles: j.changedFiles ?? 0,
    files: (j.files ?? []).map((f: any) => ({ path: f.path, additions: f.additions ?? 0, deletions: f.deletions ?? 0 })),
    reviews: (j.reviews ?? []).map((r: any) => defined({
      author: r.author?.login ?? "", state: r.state, body: r.body?.trim() || undefined, submittedAt: r.submittedAt, url: r.url, bot: botLogin(r.author?.login) || r.author?.is_bot || undefined,
    })),
    comments: (j.comments ?? []).map((c: any) => defined({
      author: c.author?.login ?? "", body: c.body ?? "", createdAt: c.createdAt, url: c.url, bot: botLogin(c.author?.login) || c.author?.is_bot || undefined,
    })),
    checks: (j.statusCheckRollup ?? []).map(prCheck),
    ciStatus: rollupCi(j.statusCheckRollup ?? []),
    reviewStatus: mapReview(j.reviewDecision ?? ""),
    mergeable: (j.mergeable as Mergeable) ?? "UNKNOWN",
    previewUrl: extractPreviewUrl(j.comments ?? []),
    autoMergeEnabled: Boolean(j.autoMergeRequest), // gh: null when off, an object (mergeMethod/enabledAt/…) when on
    autoMergeMethod: j.autoMergeRequest?.mergeMethod?.toLowerCase() || undefined,
  };
}

/** Raw unified diff for a PR. */
export const prDiff = async (cwd: string, pr: number): Promise<string> =>
  String(await (await forRepo(cwd, "prDiff")).rest(`{repo}/pulls/${pr}`, { accept: "application/vnd.github.diff" }) ?? "");

/** `headSha`: the PR's last head — a worktree past it is a reused branch, not this PR
 *  (`mergedPrIsHistory`), UNLESS `headBehindPr` says the worktree is merely behind it (never fetched
 *  the last push). `listMerged` never sets `headBehindPr` — it has no worktree to compare against;
 *  the `/api/prs/merged` handler attaches it, since that's where git is available. */
export type MergedPr = { number: number; title: string; branch: string; url: string; mergedAt: string; headSha?: string; headBehindPr?: boolean };

type RawMergedPr = { number: number; title: string; headRefName: string; url: string; mergedAt: string; headRefOid?: string };
// 15 × prCacheMs (5 min): cleanup asks every 10s per repo (the inventory tick), each tab every 90s.
// A merge through Orca drops it (invalidatePrs), and so does a PR that leaves the open list (listPrs).
const doneTtl = () => 15 * prCacheMs();
const mergedCache = new Map<string, { at: number; rows: RawMergedPr[]; inflight?: Promise<RawMergedPr[]> }>();

/** One shared merged-PR query powers both cleanup and the Done lane. */
async function mergedRows(cwd: string): Promise<RawMergedPr[]> {
  const hit = mergedCache.get(cwd);
  if (hit && Date.now() - hit.at < doneTtl()) return hit.rows;
  if (hit?.inflight) return hit.inflight;
  const inflight = searchPrs(cwd, "is:merged author:@me", 50, "number,title,headRefName,url,mergedAt,headRefOid", "mergedRows")
    .then((found) => {
      const rows = found as RawMergedPr[];
      mergedCache.set(cwd, { at: Date.now(), rows });
      return rows;
    })
    .catch((error) => { mergedCache.delete(cwd); throw error; });
  mergedCache.set(cwd, { at: hit?.at ?? 0, rows: hit?.rows ?? [], inflight });
  return inflight;
}

// The Done rows' own search: dated (`merged:>=`, one UTC day of margin, then cut exactly by the
// caller's boundary) and longer than `mergedRows`, so a busy repo still lists a whole week (the
// Agents page's "Merged this week") — `mergedRows`' 50 newest-CREATED PRs held about two days of
// orca. Cached per repo and day, like `mergedRows`.
const MERGED_SINCE_LIMIT = 300;
const mergedSinceCache = new Map<string, { at: number; rows: RawMergedPr[]; inflight?: Promise<RawMergedPr[]> }>();
async function mergedSince(cwd: string, since: number): Promise<RawMergedPr[]> {
  const day = new Date(since - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const key = `${cwd}\0${day}`;
  const hit = mergedSinceCache.get(key);
  if (hit && Date.now() - hit.at < doneTtl()) return hit.rows;
  if (hit?.inflight) return hit.inflight;
  const inflight = searchPrs(cwd, `is:merged author:@me merged:>=${day}`, MERGED_SINCE_LIMIT, "number,title,headRefName,url,mergedAt,headRefOid", "listMerged")
    .then((found) => {
      const rows = found as RawMergedPr[];
      for (const k of mergedSinceCache.keys()) if (k.startsWith(`${cwd}\0`) && k !== key) mergedSinceCache.delete(k); // yesterday's window
      mergedSinceCache.set(key, { at: Date.now(), rows });
      return rows;
    })
    .catch((error) => { mergedSinceCache.delete(key); throw error; });
  mergedSinceCache.set(key, { at: hit?.at ?? 0, rows: hit?.rows ?? [], inflight });
  return inflight;
}

/** The current user's PRs merged since `since` (ms epoch) — the Done rows.
 *
 *  The boundary comes from the CLIENT, because "today" is a property of the person looking at the
 *  board, not of the machine running the bridge. Those were the same thing while Orca ran on your
 *  laptop; once it runs on a box in another timezone, a server-local midnight silently empties or
 *  over-fills the lane. Falls back to the server's own day when a caller doesn't say. */
export async function listMerged(cwd: string, since?: number): Promise<MergedPr[]> {
  const boundary = since ?? (() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  })();
  const arr = await mergedSince(cwd, boundary);
  return arr
    .filter((j) => j.mergedAt && Date.parse(j.mergedAt) >= boundary)
    .map((j) => ({ number: j.number, title: j.title, branch: j.headRefName, url: j.url, mergedAt: j.mergedAt, headSha: j.headRefOid }));
}

/** Branch names of the user's merged PRs (not date-filtered) — used to reap their leftover worktrees. */
// The user's recently CLOSED PRs — so a PR you closed/deleted gets its worktree reaped, not just
// merged ones. Cached like merged so the hot agents-poll pays one cheap list at most every TTL. No
// body/CI, so it stays fast even on a big repo. (gh's "closed" includes merged PRs: `mergedAt` tells.)
type RawClosedPr = { number?: number; headRefName: string; headRefOid?: string; closedAt?: string; mergedAt?: string | null };
const closedCache = new Map<string, { at: number; rows: RawClosedPr[]; inflight?: Promise<RawClosedPr[]> }>();
async function closedRows(cwd: string): Promise<RawClosedPr[]> {
  const hit = closedCache.get(cwd);
  if (hit && Date.now() - hit.at < doneTtl()) return hit.rows;
  if (hit?.inflight) return hit.inflight;
  const inflight = searchPrs(cwd, "is:closed author:@me", 50, "number,headRefName,headRefOid,closedAt,mergedAt", "donePrs")
    .then((found) => {
      const rows = (found as RawClosedPr[]).filter((j) => j.headRefName);
      closedCache.set(cwd, { at: Date.now(), rows });
      return rows;
    })
    .catch((error) => { closedCache.delete(cwd); throw error; });
  closedCache.set(cwd, { at: hit?.at ?? 0, rows: hit?.rows ?? [], inflight });
  return inflight;
}

export async function closedBranches(cwd: string): Promise<Set<string>> {
  return new Set((await closedRows(cwd)).map((j) => j.headRefName));
}

/** A branch whose PR is done with: how (merged wins over closed), when (ms, for the cleanup grace
 *  period) and the PR's last head commit (what "pushed" means once GitHub deletes the branch). The
 *  newest PR per branch wins — gh lists newest first. */
export type DonePr = { reason: "merged" | "closed"; at?: number; head?: string; number?: number };
export async function donePrs(cwd: string): Promise<Map<string, DonePr>> {
  // ONE search: `is:closed` includes merged PRs (`mergedAt` tells them apart). It was two (merged +
  // closed), each every 10s per repo through cleanup — the largest steady GraphQL spend.
  const closed = await closedRows(cwd);
  const out = new Map<string, DonePr>();
  const at = (iso?: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : undefined);
  for (const j of closed) if (j.mergedAt && !out.has(j.headRefName)) out.set(j.headRefName, { reason: "merged", at: at(j.mergedAt), head: j.headRefOid || undefined, number: j.number });
  for (const j of closed) if (!out.has(j.headRefName)) out.set(j.headRefName, { reason: "closed", at: at(j.closedAt), head: j.headRefOid || undefined, number: j.number });
  return out;
}

export async function mergedBranches(cwd: string): Promise<Set<string>> {
  return new Set((await mergedRows(cwd)).map((j) => j.headRefName));
}

/** Close a PR without merging (best-effort). */
export const closePr = async (cwd: string, pr: number) =>
  after(cwd, (await forRepo(cwd, "closePr")).rest(`{repo}/pulls/${pr}`, { method: "PATCH", body: { state: "closed" } }));

/** Add a label to a PR (e.g. to trigger the deploy-preview action). */
export const addLabel = async (cwd: string, pr: number, label: string) =>
  after(cwd, (await forRepo(cwd, "addLabel")).rest(`{repo}/issues/${pr}/labels`, { method: "POST", body: { labels: label.split(",").map((l) => l.trim()).filter(Boolean) } }));

/** Rename a PR — the GitHub title is the card's title for a PR row, so this is how a rename sticks. */
export const editTitle = async (cwd: string, pr: number, title: string) =>
  after(cwd, (await forRepo(cwd, "editTitle")).rest(`{repo}/pulls/${pr}`, { method: "PATCH", body: { title } }));

/** Mark a draft PR ready for review. */
export const markReady = (cwd: string, pr: number) => mutatePr(cwd, pr, "markPullRequestReadyForReview");

/** Convert an open PR back to a draft. */
export const convertToDraft = (cwd: string, pr: number) => mutatePr(cwd, pr, "convertPullRequestToDraft");

// A PR in a GitHub *stack* can't be merged through the mutation `gh pr merge` uses — GitHub answers
// "This pull request is part of a stack and must be merged using the asynchronous merge REST API".
// That API (PUT …/merge-async) merges the whole stack up to and including the PR, in the background.
const STACKED = /part of a stack/i;

/** Merge (or, with `auto`, queue) a stacked PR through the asynchronous merge API, then wait a
 *  little for the background merge to land so a failure surfaces here rather than on the next poll.
 *  `merge_action: default` lets GitHub pick the merge queue when the base requires one. */
async function mergeAsync(cwd: string, pr: number, auto: boolean): Promise<void> {
  const c = await forRepo(cwd, "mergeAsync");
  let res = await c.rest(`{repo}/pulls/${pr}/merge-async`, { method: "PUT", body: { merge_method: "squash", merge_action: auto ? "default" : "direct_merge" } }) as { status: string; details?: { uuid?: string; message?: string } };
  // ponytail: ~20s of polling, then trust the board's own PR poll to show the result.
  for (let i = 0; i < 10 && res.status === "pending" && res.details?.uuid; i++) {
    await Bun.sleep(2_000);
    res = await c.rest(`{repo}/pulls/${pr}/merge-async/${res.details.uuid}`);
  }
  invalidatePrs(cwd);
  await writeHook?.(cwd).catch(() => {});
  if (res.status === "failed") throw new Error(`stacked merge of PR #${pr} failed: ${res.details?.message ?? "see the PR on GitHub"}`);
}

/** Squash-merge a PR. A PR that is part of a stack falls back to the asynchronous merge API. */
export async function mergePr(cwd: string, pr: number): Promise<void> {
  await mutatePr(cwd, pr, "mergePullRequest", ",mergeMethod:SQUASH").catch((e: Error) => STACKED.test(e.message) ? mergeAsync(cwd, pr, false) : Promise.reject(e));
}

// A repo without "Allow auto-merge" in its settings refuses `--auto` outright: "GraphQL: Auto merge is
// not allowed for this repository (enablePullRequestAutoMerge)".
const AUTO_NOT_ALLOWED = /auto merge is not allowed/i;

// GitHub also refuses to ARM auto-merge on a PR that can merge right now: "GraphQL: Pull request is
// in clean status (enablePullRequestAutoMerge)" when `mergeStateStatus` is CLEAN (everything passes),
// and the same refusal when it is UNSTABLE (only advisory, non-required checks are failing) — in
// both cases GitHub considers there is nothing left for auto-merge to wait for.
const CLEAN_STATUS = /is in clean status/i;

/** Thrown when GitHub refuses to arm auto-merge (the repo disallows it, or the PR is already clean)
 *  and the PR isn't safe to merge right now either. The caller — the `/api/prs/auto-merge` route —
 *  catches this and queues the PR in Orca's own merge-when-green queue instead of failing the click. */
export class AutoMergeNotAllowed extends Error {}

/** Enable auto-merge: GitHub squash-merges the PR once its required checks + reviews pass. A stacked
 *  PR has no auto-merge toggle; it goes through the asynchronous merge API instead. On a repo that
 *  doesn't allow auto-merge, or a PR GitHub refuses to arm because it is already clean (or unstable
 *  on advisory checks only), a PR that is safe to merge now is merged directly (`mergePr`, which keeps
 *  the stacked fallback); otherwise this throws `AutoMergeNotAllowed` for the caller to queue.
 *  Resolves `{ merged: true }` when it merged the PR directly, `{ merged: false }` when it only armed
 *  GitHub's own auto-merge — so the caller can say "merged now" rather than "auto-merge enabled". */
export const enableAutoMerge = async (cwd: string, pr: number): Promise<{ merged: boolean }> => {
  try {
    await mutatePr(cwd, pr, "enablePullRequestAutoMerge", ",mergeMethod:SQUASH");
    return { merged: false };
  } catch (e) {
    const err = e as Error;
    if (STACKED.test(err.message)) { await mergeAsync(cwd, pr, true); return { merged: false }; }
    if (!AUTO_NOT_ALLOWED.test(err.message) && !CLEAN_STATUS.test(err.message)) throw err;
    if (mergeSafe(await prStatus(cwd, pr))) { await mergePr(cwd, pr); return { merged: true }; }
    throw new AutoMergeNotAllowed(err.message);
  }
};

/** Disable auto-merge: GitHub cancels the queued auto-merge on the PR. */
export const disableAutoMerge = (cwd: string, pr: number) =>
  mutatePr(cwd, pr, "disablePullRequestAutoMerge");

/** Only required checks decide pass/fail (the board's own rule, `mapSummary` above) — an advisory
 *  bot failing must not read as "CI is failing" here either. */
export async function prStatus(cwd: string, pr: number): Promise<PrStatus> {
  const json = await viewPr(cwd, pr, `state,mergeable,reviewDecision,baseRefName,${ROLLUP}`, "prStatus") as {
    state: string;
    mergeable: string;
    reviewDecision: string;
    baseRefName?: string;
    statusCheckRollup: Array<{ name?: string; context?: string; status?: string; conclusion?: string; state?: string }>;
  };
  const required = json.baseRefName ? await requiredChecks(cwd, json.baseRefName) : new Set<string>();
  const gating = gatingChecks(json.statusCheckRollup ?? [], required);
  return {
    state: json.state,
    ciStatus: rollupCi(gating),
    reviewStatus: mapReview(json.reviewDecision ?? ""),
    mergeable: (json.mergeable as Mergeable) ?? "UNKNOWN",
  };
}

/** Everything the merge queue (server/mergeQueue.ts) weighs about one PR, in one GraphQL query. */
export type PrMergeGate = PrStatus & {
  number: number; title: string; branch: string; url: string; isDraft: boolean; headSha: string;
  /** Changed paths as GitHub lists them — capped at 100, so `changedFiles` is the true count. */
  files: string[]; changedFiles: number; failingChecks: string[];
};
/** Same required-check filter as the board: only a check in the PR base's required set (or, when
 *  that set is empty, every check) decides `ciStatus` and lists in `failingChecks`. */
export async function prMergeGate(cwd: string, pr: number): Promise<PrMergeGate> {
  const j = await viewPr(cwd, pr, `number,title,headRefName,baseRefName,url,isDraft,headRefOid,state,mergeable,reviewDecision,${ROLLUP},${FILES},changedFiles`, "prMergeGate") as {
    number: number; title: string; headRefName: string; baseRefName?: string; url: string; isDraft: boolean; headRefOid: string;
    state: string; mergeable: string; reviewDecision: string; changedFiles?: number; files?: Array<{ path: string }>;
    statusCheckRollup: Array<{ name?: string; context?: string; conclusion?: string; state?: string }>;
  };
  const required = j.baseRefName ? await requiredChecks(cwd, j.baseRefName) : new Set<string>();
  const gating = gatingChecks(j.statusCheckRollup ?? [], required);
  const files = (j.files ?? []).map((f) => f.path);
  return {
    number: j.number, title: j.title, branch: j.headRefName, url: j.url, isDraft: Boolean(j.isDraft), headSha: j.headRefOid,
    state: j.state, ciStatus: rollupCi(gating), reviewStatus: mapReview(j.reviewDecision ?? ""), mergeable: (j.mergeable as Mergeable) ?? "UNKNOWN",
    files, changedFiles: j.changedFiles ?? files.length,
    failingChecks: gating.filter((c) => checkOutcome(c) === "failing").map((c) => checkName(c) || "unnamed check"),
  };
}

const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"]);

function rollupCi(checks: Array<{ conclusion?: string; state?: string }>): CiStatus {
  if (checks.length === 0) return "none";
  const outcomes = checks.map((c) => c.conclusion || c.state || "PENDING");
  if (outcomes.some((o) => FAIL.has(o))) return "failing";
  if (outcomes.some((o) => !PASS.has(o))) return "pending";
  return "passing";
}

function mapReview(decision: string): ReviewStatus {
  switch (decision) {
    case "APPROVED": return "approved";
    case "CHANGES_REQUESTED": return "changes_requested";
    case "REVIEW_REQUIRED": return "review_required";
    default: return "none";
  }
}
