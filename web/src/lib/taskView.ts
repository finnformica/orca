// The Tasks page's rules (docs/design/task-first.md, phase 2), pure so a test drives them without a
// DOM: the view in the URL, the filter, the order, the facets and where each linked agent's chat is.
// The shown state itself is shared/tasks.ts `taskShownState`; the server computes it.
import { TASK_KINDS, taskRef, type TaskAgentLink, type TaskPrLink, type TaskShownState, type TaskView } from "../../../shared/tasks";
import { AGENTS_REPO, agentOfBranch } from "../../../shared/integrations";
import { ERRAND_REPO } from "../../../shared/errands";
import { isAutofix, outcomeSummary, parseAgentOutcome, type AgentOutcome, type AgentTurn, type OutcomeSummary } from "../../../shared/agent";
import { detailPath, type RowTone } from "../workstream";

/** Every shown state, in the order the page lists them (work in hand first, finished last). */
export const SHOWN_STATES: TaskShownState[] = ["in progress", "awaiting delivery", "checking delivery", "pending", "closed without delivery", "done"];
/** The owner value of a task with no owner agent: the user. */
export const USER_OWNER = "user";

export type TaskQuery = { status: TaskShownState[]; kind: string[]; repo: string[]; owner: string[]; done: boolean };
export const EMPTY_TASK_QUERY: TaskQuery = { status: [], kind: [], repo: [], owner: [], done: false };

const many = (p: URLSearchParams, k: string) => (p.get(k) ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** `?status=in progress,pending&kind=code&repo=r&owner=chief&done=1` → a query. Unknown values drop. */
export function parseTaskQuery(search: string): TaskQuery {
  const p = new URLSearchParams(search);
  return {
    status: many(p, "status").filter((s): s is TaskShownState => (SHOWN_STATES as string[]).includes(s)),
    kind: many(p, "kind").filter((k) => (TASK_KINDS as readonly string[]).includes(k)),
    repo: many(p, "repo"),
    owner: many(p, "owner"),
    done: p.get("done") === "1",
  };
}

/** The query as a URL search ("" for the default view), so a filtered view is a link. */
export function taskQueryString(q: TaskQuery): string {
  const p = new URLSearchParams();
  if (q.status.length) p.set("status", q.status.join(","));
  if (q.kind.length) p.set("kind", q.kind.join(","));
  if (q.repo.length) p.set("repo", q.repo.join(","));
  if (q.owner.length) p.set("owner", q.owner.join(","));
  if (q.done) p.set("done", "1");
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Finished: delivered, or closed with no delivery. The default view hides these. A stored-done
 *  task that still awaits its PR is NOT finished: it shows. */
export const taskFinished = (t: Pick<TaskView, "shown">): boolean => t.shown === "done" || t.shown === "closed without delivery";

const ownerOf = (t: Pick<TaskView, "owner">) => t.owner ?? USER_OWNER;

/** The tasks the view shows, AND across families and OR within one, in page order: by shown state
 *  (SHOWN_STATES), then the newest change first. A status filter that names a finished state shows
 *  it even with done hidden. */
export function filterTasks(tasks: TaskView[], q: TaskQuery): TaskView[] {
  return tasks
    .filter((t) => (q.status.length ? q.status.includes(t.shown) : q.done || !taskFinished(t)))
    .filter((t) => !q.kind.length || q.kind.includes(t.kind))
    .filter((t) => !q.repo.length || q.repo.includes(t.repo ?? ""))
    .filter((t) => !q.owner.length || q.owner.includes(ownerOf(t)))
    .sort((a, b) => SHOWN_STATES.indexOf(a.shown) - SHOWN_STATES.indexOf(b.shown) || b.updatedAt - a.updatedAt || b.id - a.id);
}

/** Each filter family's choices with their counts over every loaded task (repo "" = no repo). */
export function taskFacets(tasks: TaskView[]): { repo: [string, number][]; owner: [string, number][]; kind: [string, number][]; status: [string, number][]; finished: number } {
  const count = (vals: string[]) => [...vals.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>())]
    .sort((a, b) => a[0].localeCompare(b[0]));
  return {
    repo: count(tasks.map((t) => t.repo ?? "")),
    owner: count(tasks.map(ownerOf)),
    kind: count(tasks.map((t) => t.kind)),
    status: SHOWN_STATES.map((s) => [s, tasks.filter((t) => t.shown === s).length] as [string, number]).filter(([, n]) => n > 0),
    finished: tasks.filter(taskFinished).length,
  };
}

/** Where a linked agent's chat is: a named agent (`@orca`) opens the orchestrator's panel on its tab;
 *  a worker on the board opens its agent page's Chat tab (a PR's page when the board has its PR). A
 *  session with no board row (an errand under `@errand`, or a closed worker) has no agent page: its
 *  recorded turns open in the conversation modal (`chat`). */
export type AgentTarget = { agent: string } | { path: string } | { chat: { repo: string; branch: string } };
export function agentTarget(a: Pick<TaskAgentLink, "repo" | "branch">, rows: { repo: string; branch: string; lane?: string; prNumber?: number }[]): AgentTarget {
  if (a.repo === AGENTS_REPO) return { agent: agentOfBranch(a.branch) };
  const row = rows.find((r) => r.repo === a.repo && r.branch === a.branch);
  const base = row && detailPath(row);
  return base ? { path: `${base}/chat` } : { chat: { repo: a.repo, branch: a.branch } };
}

/** A linked agent's label: the named agent, else the card's title, else the branch. */
export function agentLabel(a: Pick<TaskAgentLink, "repo" | "branch">, rows: { repo: string; branch: string; title?: string }[]): string {
  if (a.repo === AGENTS_REPO) return agentOfBranch(a.branch);
  if (a.repo === ERRAND_REPO) return `errand ${a.branch}`;
  return rows.find((r) => r.repo === a.repo && r.branch === a.branch)?.title || a.branch;
}

/** The agent ref `orca task link --agent` and POST /api/tasks/<id>/link take for a linked agent. */
export const agentRef = (a: Pick<TaskAgentLink, "repo" | "branch">): string => (a.repo === AGENTS_REPO ? agentOfBranch(a.branch) : `${a.repo}/${a.branch}`);

/** A shown state's pill tone. */
export const shownTone = (s: TaskShownState): "default" | "blue" | "green" | "amber" | "red" | "purple" =>
  s === "in progress" ? "blue" : s === "awaiting delivery" || s === "checking delivery" ? "purple" : s === "done" ? "green" : s === "closed without delivery" ? "red" : "default";

/** A PR's state as the page writes it: open, merged, closed, or not synced (no pr_state row yet). */
export const prStateLabel = (state?: string): string => (state ? state.toLowerCase() : "not synced");

/** The key of one agent session in `tasksByAgent`. */
export const agentKey = (repo: string, branch: string): string => `${repo}\u0000${branch}`;

/** Every agent session's tasks, by `agentKey`: the Agents rows' expand and the agent page's Tasks.
 *  Each list is in page order (`filterTasks`): work in hand first, finished last, newest first. A
 *  task with the same session linked twice shows once. */
export function tasksByAgent(tasks: TaskView[]): Map<string, TaskView[]> {
  const out = new Map<string, TaskView[]>();
  for (const t of filterTasks(tasks, { ...EMPTY_TASK_QUERY, done: true })) {
    for (const k of new Set(t.agents.map((a) => agentKey(a.repo, a.branch)))) out.set(k, [...(out.get(k) ?? []), t]);
  }
  return out;
}

/** The board row of a linked agent: a worker's live branch only (a named agent or an errand has none). */
export function agentRow<R extends { repo: string; branch: string }>(a: Pick<TaskAgentLink, "repo" | "branch">, rows: R[]): R | undefined {
  if (a.repo === AGENTS_REPO || a.repo === ERRAND_REPO) return undefined;
  return rows.find((r) => r.repo === a.repo && r.branch === a.branch);
}

/** The task's PRs that no linked agent's board row already draws (that row shows its PR with the
 *  agent), so a PR is never listed twice in one task. */
export function prsBesideAgents<P extends { repo: string; number: number }>(t: { agents: Pick<TaskAgentLink, "repo" | "branch">[]; prs: P[] }, rows: { repo: string; branch: string; prNumber?: number }[]): P[] {
  const drawn = new Set(t.agents.flatMap((a) => {
    const r = agentRow(a, rows);
    return r?.prNumber ? [`${r.repo}#${r.prNumber}`] : [];
  }));
  return t.prs.filter((p) => !drawn.has(`${p.repo}#${p.number}`));
}

/** The live states of a task's workers, most urgent first: an error, then a question, then a run. */
const TONE_ORDER: RowTone[] = ["failed", "attention", "running", "ready", "neutral"];

/** The ONE status a task shows (Finn: an "in progress" chip beside the worker's own "Running" said the
 *  same thing twice). An in-progress task with a live worker on the board takes that worker's state,
 *  the most urgent of several; an idle worker (neutral) leaves "in progress". Every other shown state
 *  (pending, awaiting delivery, done, …) says more than the worker, so it stays. `tone` is set only
 *  when a worker decides the status. */
export function taskStatus(t: Pick<TaskView, "shown">, tones: RowTone[]): { label: string; tone?: RowTone } {
  const tone = t.shown === "in progress" ? TONE_ORDER.find((x) => x !== "neutral" && tones.includes(x)) : undefined;
  return tone ? { label: LIVE_LABEL[tone], tone } : { label: t.shown[0]!.toUpperCase() + t.shown.slice(1) };
}
// The Agents list's words (AgentParts.tsx TONE_LABEL), so a worker's state reads the same in both views.
const LIVE_LABEL: Record<RowTone, string> = { running: "Running", failed: "Error", attention: "Needs you", ready: "Ready", neutral: "Idle" };

/** Every PR a task draws: its linked PRs, then the PR of a live worker's branch that the task has
 *  not listed yet (the board can know a PR before the task's read does). One entry per PR. */
export function taskPrs(t: { agents: Pick<TaskAgentLink, "repo" | "branch">[]; prs: TaskPrLink[] }, rows: { repo: string; branch: string; prNumber?: number; prUrl?: string; title?: string; lane?: string }[]): TaskPrLink[] {
  const out = [...t.prs];
  const seen = new Set(out.map((p) => `${p.repo}#${p.number}`));
  for (const a of t.agents) {
    const r = agentRow(a, rows);
    if (!r?.prNumber || seen.has(`${r.repo}#${r.prNumber}`)) continue;
    seen.add(`${r.repo}#${r.prNumber}`);
    out.push({ repo: r.repo, number: r.prNumber, url: r.prUrl, title: r.title, branch: r.branch, state: r.lane === "DONE" ? "MERGED" : "OPEN", via: "branch" });
  }
  return out;
}

/** One agent's last report, for the task's summary: its label and newest turn (`newestReport`), and
 *  `main`, the run that made the main change (`mainReport`), when there is one. */
export type AgentReport = {
  label: string; at: number; running: boolean; outcome?: AgentOutcome; response?: string;
  main?: { at: number; outcome?: AgentOutcome; response?: string; commits: boolean };
};
type ReportTurn = Pick<AgentTurn, "startedAt" | "finishedAt" | "response" | "structured" | "instruction">;

const hasText = (t: ReportTurn): boolean => !!(t.structured?.outcome || t.response?.trim());
/** The run's report lists a commit (not "None"). */
export const runCommitted = (t: Pick<AgentTurn, "structured">): boolean =>
  (t.structured?.commits ?? []).some((c) => c.trim() && !/^none\b/i.test(c.trim()));

// A follow-up that only keeps the branch healthy: Address PR (button and upkeep), Resolve conflicts,
// Orca's autofix, or a message whose first line asks to fix CI, lint, checks, failing tests, conflicts or the
// review. A screenshot run counts only when it committed nothing.
const FIX_RUN = /^\s*(?:please\s+)?(?:fix|address|resolve|answer|reply to|rebase|re-?run|retry)\b[^.\n]*?\b(?:ci|lint|eslint|prettier|tsc|type ?checks?|checks?|(?:failing|red|broken) tests?|conflicts?|review|threads?|comments?|green)\b/i;
/** A run that fixed CI, lint, conflicts or review threads, or only took screenshots: never the source
 *  of a task's summary (Finn: it was "skewed by lint errors / CI"). */
export function maintenanceRun(t: ReportTurn): boolean {
  const i = (t.instruction ?? "").trim();
  if (isAutofix(i) || /^(?:address the pr\b|resolve merge conflicts\b)/i.test(i)) return true;
  const head = i.split(/\r?\n/)[0]!;
  return FIX_RUN.test(head) || (/\b(?:screenshots?|orca-shot)\b/i.test(head) && !runCommitted(t));
}

/** The run that made an agent's main change: the newest finished run with text that is not a fix run
 *  (`maintenanceRun`) and committed, else the newest such run with no commit. The agent's FIRST run
 *  is its brief, so it always counts, even when the task itself is "fix the flaky test". */
export function mainReport(turns: ReportTurn[]): AgentReport["main"] {
  const runs = turns.filter((t, i) => t.finishedAt && hasText(t) && (i === 0 || !maintenanceRun(t)));
  const pick = runs.slice().reverse().find(runCommitted) ?? runs[runs.length - 1];
  return pick && { at: pick.finishedAt!, outcome: pick.structured, response: pick.response, commits: runCommitted(pick) };
}

/** An agent's newest turn as a report: `running` while that turn has not finished, and the report of
 *  the newest FINISHED turn with text (a running follow-up keeps the last answer). undefined with none. */
export function newestReport(label: string, turns: ReportTurn[]): AgentReport | undefined {
  const running = !!turns.length && !turns[turns.length - 1]!.finishedAt;
  const done = turns.slice().reverse().find((t) => t.finishedAt && hasText(t));
  if (!done) return running ? { label, at: 0, running } : undefined;
  const main = mainReport(turns);
  return { label, at: done.finishedAt!, running, outcome: done.structured, response: done.response, ...(main ? { main } : {}) };
}

/** The outcome summary at the top of a task's page, about the TASK, not its last run: WHAT the
 *  problem or request was, WHY (the cause) and HOW the delivered change solves it. Each line comes
 *  from the task's own report, else from the main-change run of its workers (`mainReport`: a run
 *  that committed wins, the newest wins), never from a CI, lint, conflict, review or screenshot run.
 *  What falls back to the task's title and the first line of its request; How, for a report from
 *  before the lines, to its first two readable lines. `report` is the whole primary source (the
 *  task's report, else that main run) as markdown with a `###` header per section (`outcomeMarkdown`),
 *  always shown in full (Finn: never a cut). `full` is every source the same way; the primary one is
 *  marked. Shown when the task is finished or awaits delivery, or no agent of it runs. */
export type TaskSummary = {
  what?: string; why?: string; how?: string; report: string; label: string;
  full: { label: string; body: string; primary?: boolean }[];
};
const FINISHED_STATES: TaskShownState[] = ["done", "awaiting delivery", "checking delivery", "closed without delivery"];

export function taskSummary(
  t: Pick<TaskView, "shown"> & Partial<Pick<TaskView, "report" | "title" | "text">>, reports: AgentReport[], running: boolean,
): TaskSummary | undefined {
  if (!FINISHED_STATES.includes(t.shown) && (running || reports.some((r) => r.running))) return undefined;
  const own = t.report?.trim() ? { outcome: parseAgentOutcome(t.report), text: t.report.trim() } : undefined;
  const mains = reports.flatMap((r) => (r.main ? [{ label: r.label, ...r.main }] : []))
    .sort((a, b) => Number(b.commits) - Number(a.commits) || b.at - a.at);
  const main = mains[0] && { label: mains[0].label, at: mains[0].at, outcome: mains[0].outcome, text: mains[0].response?.trim() ?? "" };
  const body = (outcome: AgentOutcome | undefined, text: string) => (outcome ? outcomeMarkdown(outcome) : structureMarkdown(text));
  const full: TaskSummary["full"] = own ? [{ label: "Task report", body: body(own.outcome, own.text), primary: true }] : [];
  for (const r of reports.filter((r) => r.outcome?.outcome || r.response?.trim()).sort((a, b) => b.at - a.at)) {
    const isMain = !own && main?.label === r.label;
    if (r.main && r.main.at !== r.at) full.push({ label: `${r.label} · main change`, body: body(r.main.outcome, r.main.response?.trim() ?? ""), ...(isMain ? { primary: true } : {}) });
    full.push({ label: r.label, body: body(r.outcome, r.response?.trim() ?? ""), ...(isMain && (!r.main || r.main.at === r.at) ? { primary: true } : {}) });
  }
  if (!full.length) return undefined;
  const lines = (s?: { outcome?: AgentOutcome; text: string }): OutcomeSummary =>
    (s && (s.outcome?.summary ?? outcomeSummary(s.outcome?.outcome ?? s.text))) || {};
  const a = lines(own), b = lines(main);
  const old = !a.how && !b.how ? readableLines((own?.outcome?.outcome || own?.text) ?? (main?.outcome?.outcome || main?.text) ?? "", 2).join(" ") : "";
  const what = a.what ?? b.what ?? taskWhat(t), why = a.why ?? b.why, how = a.how ?? b.how;
  // The report: What / Why / How as the task's, then the rest of the primary source. An old report's
  // How (its first lines) is not repeated: its text is under This run.
  const src = own ?? main;
  const lead = { what, why, how };
  const report = src
    ? src.outcome ? outcomeMarkdown(src.outcome, lead) : [summaryHeaders(lead), structureMarkdown(src.text, { outcome: true, dropSummary: true })].filter(Boolean).join("\n\n")
    : summaryHeaders(lead);
  const label = own ? "Task report" : main ? main.label : full[0]!.label;
  return { what, why, how: how ?? (old || undefined), report, label, full };
}

/** The headers a report reads in, in the summary's order. */
export const REPORT_SECTIONS = ["What", "Why", "How", "This run", "Remaining", "Decisions", "Verification", "Commits"] as const;
const LABELS = ["what", "why", "how", "this run", "outcome", "verification", "decisions", "remaining", "commits"];
// A label line: `What: x`, `- What: x`, `**What:** x`, `**What**: x`, `**Decisions**`. Plain text needs
// the colon ("What happened" is prose); a bold label needs none.
const LABEL_LINE = new RegExp(`^\\s*(?:[-*+]\\s+)?(\\*\\*|__)?(${LABELS.join("|")})\\s*(?:(:)\\s*(\\*\\*|__)?|(\\*\\*|__)\\s*(:)?)\\s*(.*)$`, "i");
const HEADING = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const title = (s: string) => s.replace(/\*\*|__/g, "").replace(/:\s*$/, "").trim();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** Markdown with a `###` header per section, so a report or a request reads like the summary: a
 *  `What:` line or a bold label (`**Decisions**`, `**Why:** …`) becomes its own header with its text
 *  under it, and a `#` heading becomes `###`. `outcome`: the text is an Outcome section (or holds one
 *  after an `Outcome` heading), so the prose after What / Why / How goes under This run.
 *  `dropSummary` leaves the What / Why / How lines out (the caller wrote them). Code blocks stay. */
export function structureMarkdown(md: string, opts: { outcome?: boolean; dropSummary?: boolean } = {}): string {
  const out: string[] = [];
  let fence = false, inOutcome = Boolean(opts.outcome), thisRun = inOutcome, field = "";
  const header = (h: string) => out.push("", `### ${h}`, "");
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) fence = !fence;
    if (fence || /^\s*(`{3,}|~{3,})/.test(line)) { out.push(line); continue; }
    const h = line.match(HEADING);
    if (h) {
      const name = title(h[1]!);
      field = "";
      if (name.toLowerCase() === "outcome") { inOutcome = thisRun = true; continue; }
      inOutcome = thisRun = false;
      header(LABELS.includes(name.toLowerCase()) ? cap(name) : name);
      continue;
    }
    const m = line.match(LABEL_LINE);
    // `**What: x**` closes its bold at the end of the line.
    const rest = m ? (m[1] && !m[4] && !m[5] ? m[7]!.replace(/(?:\*\*|__)\s*$/, "") : m[7]!).trim() : "";
    // A bold label with no colon is a header only alone on its line: "**How** to …" is prose.
    if (m && (m[3] || m[6] || (m[1] && m[5] && !rest))) {
      const name = m[2]!.toLowerCase();
      field = "";
      if (name === "outcome") { inOutcome = thisRun = true; if (rest) out.push(rest); continue; }
      if (["what", "why", "how"].includes(name)) {
        field = name;
        if (opts.dropSummary) continue;
      } else if (inOutcome) { inOutcome = thisRun = false; }
      header(name === "this run" ? "This run" : cap(name));
      if (name === "this run") thisRun = false;
      if (rest) out.push(rest);
      continue;
    }
    if (field && /^\s/.test(line) && line.trim()) { if (!opts.dropSummary) out.push(line.trim()); continue; }
    if (line.trim()) field = "";
    if (inOutcome && thisRun && line.trim()) { header("This run"); thisRun = false; }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** What / Why / How as headers, each with its text; a missing one is left out. */
function summaryHeaders(s: OutcomeSummary): string {
  return ([["What", s.what], ["Why", s.why], ["How", s.how]] as const).filter(([, v]) => v).map(([k, v]) => `### ${k}\n\n${v}`).join("\n\n");
}

/** A worker's report as markdown with one `###` header per section, in `REPORT_SECTIONS` order: What,
 *  Why, How (`lead` replaces the report's own), This run (the rest of the Outcome), then Remaining,
 *  Decisions, Verification and Commits as lists. */
export function outcomeMarkdown(o: AgentOutcome, lead?: OutcomeSummary): string {
  const list = (h: string, items: string[]) => (items.length ? `### ${h}\n\n${items.map((v) => `- ${v}`).join("\n")}` : "");
  const sum = lead ?? o.summary ?? {};
  return [
    summaryHeaders(sum), structureMarkdown(o.outcome, { outcome: true, dropSummary: true }),
    list("Remaining", o.remaining), list("Decisions", o.decisions), list("Verification", o.verification), list("Commits", o.commits),
  ].filter(Boolean).join("\n\n");
}

/** The task's request in one short line: its title, plus the first sentence of its text when that
 *  says more and the whole fits in `WHAT_CHARS`, so Why and How still show inside the line clamp on
 *  a phone. With no title: that sentence, cut to `WHAT_CHARS`. */
const WHAT_CHARS = 100;
export function taskWhat(t: Partial<Pick<TaskView, "title" | "text">>): string | undefined {
  const title = t.title?.trim() ?? "";
  const first = (readableLines(t.text ?? "", 1)[0] ?? "").match(/^.*?[.!?](?=\s|$)|^.*$/)![0]!.trim();
  if (title) return first && first !== title && title.length + first.length + 2 <= WHAT_CHARS ? `${title}: ${first}` : title;
  return first.length > WHAT_CHARS ? `${first.slice(0, WHAT_CHARS - 1).trimEnd()}…` : first || undefined;
}

/** The first `n` lines of markdown with text, without heading, bullet, quote or emphasis marks. */
export function readableLines(md: string, n: number): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of md.split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) { fence = !fence; continue; }
    if (fence) continue;
    const line = raw.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "").replace(/\*\*|__|`/g, "").trim();
    if (line) out.push(line);
    if (out.length === n) break;
  }
  return out;
}

/** The detail page of a task. */
export const taskPath = (id: number): string => `/tasks/${id}`;
export { taskRef };

/** What Close does to a task (the confirm dialog, server/taskClose.ts): `canClose` when it is not
 *  closed or done yet; the open PRs Orca closes on GitHub; the worker cards it archives; the shown
 *  state after (done when a PR merged or a report delivers). */
export function taskClosePlan(t: Pick<TaskView, "closed" | "shown" | "prs" | "agents" | "report">): {
  canClose: boolean; prs: TaskPrLink[]; cards: TaskAgentLink[]; after: TaskShownState;
} {
  return {
    canClose: !t.closed && t.shown !== "done",
    prs: t.prs.filter((p) => p.state?.toUpperCase() === "OPEN"),
    cards: t.agents.filter((a) => !a.archived && a.repo !== AGENTS_REPO && a.repo !== ERRAND_REPO),
    after: t.prs.some((p) => p.state?.toUpperCase() === "MERGED") || t.report?.trim() ? "done" : "closed without delivery",
  };
}
