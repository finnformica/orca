import { SNIPPETS, WRITING_STYLE } from "./writingStyle";
import { DECISION_FORM } from "./taskDecisions";

export const AGENT_PROVIDERS = ["claude", "codex", "cursor"] as const;
export type AgentProvider = typeof AGENT_PROVIDERS[number];

export type AgentOutcome = {
  outcome: string;
  verification: string[];
  decisions: string[];
  remaining: string[];
  commits: string[];
  /** The `What:` / `Why:` / `How:` lines that open the Outcome section (OUTCOME_CONTRACT): the
   *  problem, its cause and the fix. Absent on a report from before the lines were asked for. */
  summary?: OutcomeSummary;
};
/** The three short lines of a report: what the issue was, why it happened, how it was resolved. */
export type OutcomeSummary = { what?: string; why?: string; how?: string };

/** One step of an agent's run — what it said, thought, or did — stored as a content part, the way a
 *  model message carries it: a tool call keeps its id and FULL input, a result keeps the id of the
 *  call it answers. Persisted per run by server/transcript.ts (bounded there). Nothing here is
 *  pre-rendered: the label a call shows in the chat is derived at render time (web/src/steps.ts), so
 *  the stored row stays faithful and a new tool renders without a migration. */
export type AgentStep = {
  at: number;
  /** `message`: a user message Orca steered into the running turn (shared/yield.ts), in `text`. */
  kind: "text" | "thinking" | "tool" | "result" | "message";
  /** Tool call id (`tool_use.id`, Codex item id, Cursor call id). A result carries the id of the
   *  call it answers; matching falls back to call order when a provider gives none. */
  id?: string;
  /** `message`: the `queued_message` row this steered message was claimed from (shared/yield.ts
   *  `steer`), so a task made later in the same wake can count it as a user message of that wake
   *  (server/orchestrator.ts `wakeInfo`). */
  messageId?: number;
  /** Tool name, when kind is "tool". */
  name?: string;
  /** Prose, for text/thinking. (Rows written before content parts also carried a pre-rendered tool
   *  label here — still honoured when rendering.) */
  text?: string;
  /** The tool's input, verbatim (string fields bounded — see transcript.ts). */
  input?: unknown;
  /** @deprecated rows written before `input` existed: one string of the input. Kept for display. */
  detail?: string;
  output?: string;
  isError?: boolean;
  /** Set by groupSteps once a call's result has landed — the chat auto-folds the call on it. */
  done?: boolean;
  /** When that result landed (its step's `at`), so the expanded list can show how long the call took. */
  doneAt?: number;
};

// Rows written before `kind: "result"` existed recorded a result as a tool step named "result".
const isResult = (s: AgentStep) => s.kind === "result" || (s.kind === "tool" && s.name === "result");

/** Fold each tool RESULT into the call it belongs to, so the chat renders one collapsible unit per
 *  tool use instead of a collapsed call followed by its output spilling down the page. Matched by
 *  call id when the provider supplies one (parallel calls may then return in any order); by call
 *  order otherwise, and for rows written before ids were kept. A result with no call left to match
 *  (a transcript that starts mid-run) keeps its own row rather than being dropped. Pure. */
export function groupSteps(steps: AgentStep[]): AgentStep[] {
  const grouped: AgentStep[] = [];
  const awaitingResult: AgentStep[] = [];
  for (const step of steps) {
    if (isResult(step)) {
      const at = step.id ? awaitingResult.findIndex((c) => c.id === step.id) : 0;
      const call = at >= 0 ? awaitingResult.splice(at, 1)[0] : undefined;
      if (call) {
        call.output = step.output;
        call.isError = step.isError;
        call.done = true;
        call.doneAt = step.at;
      } else {
        grouped.push({ ...step, kind: "tool", name: "result", text: "Tool result", done: true }); // orphan — still collapsible, never bare
      }
      continue;
    }
    const copy = { ...step };
    grouped.push(copy);
    if (copy.kind === "tool") awaitingResult.push(copy);
  }
  return grouped;
}

/** A finished turn's steps without the final message: the model's last text IS the turn's response,
 *  which the chat renders on its own below the steps — leaving it in showed the answer twice. Pure. */
export function withoutFinalEcho(steps: AgentStep[], response: string): AgentStep[] {
  const last = steps.at(-1);
  return last?.kind === "text" && (last.text ?? "").trim() === response.trim() ? steps.slice(0, -1) : steps;
}

/** Why a turn ended — the Managed Agents vocabulary (session.status_idle.stop_reason), so a
 *  conversation list can filter on it as a column rather than a heuristic. `end_turn` is the normal
 *  finish (a question the agent asked you is still end_turn: nobody has a cleaner signal);
 *  `requires_action` is reserved for a run blocked on a tool confirmation; `budget_reached` is the
 *  run's cost cap; `interrupted` is you stopping it (kept distinct because the session stays
 *  resumable); `error` is everything else. */
export type StopReason = "end_turn" | "requires_action" | "budget_reached" | "interrupted" | "error";
/** Why Orca itself stopped a run: no progress for `agentIdleMinutes` (`idle`), or the hard ceiling
 *  `agentMaxRunMinutes` (`ceiling`). Either ends the process with SIGTERM (exit 143). Neither is a
 *  model failure: the model ladder does not count it. */
export type RunStop = { kind: "idle" | "ceiling"; minutes: number };
const minutesText = (m: number): string => `${Number(m.toPrecision(3))} min`;
/** The label a stopped run carries instead of a bare "exit 143". Pure. */
export const runStopLabel = (stop: RunStop): string =>
  stop.kind === "idle" ? `stopped: no progress for ${minutesText(stop.minutes)}` : `stopped: hard limit of ${minutesText(stop.minutes)} reached`;
/** Has a run gone `idleMs` with no progress? `busy` (a heavy-queue job of the run is queued or
 *  running, or the CLI waits on its own background task) is progress: that time never counts. Pure. */
export function idleExpired(input: { now: number; lastProgressAt: number; idleMs: number; busy: boolean }): boolean {
  return !input.busy && input.now - input.lastProgressAt >= input.idleMs;
}
/** Who a turn answers. `human`: you spoke — typed, the quick-ask box, the palette, a toast's Ask, the
 *  New-draft box. `agents`: an automated wake, woken by worker reports alone. Recorded on the
 *  orchestrator's turns (the chat's Chat / Agents channels); a worker's turns leave it unset. */
export type TurnSource = "human" | "agents";

/** Orca's own verification of a run that committed: the repo's `checkCommand` run in the worktree
 *  afterwards (server/check.ts). Deterministic evidence, as opposed to the agent's self-reported
 *  Verification section. Absent when the run made no commit or the repo has no check command. */
export type TurnCheck = {
  command: string; ok: boolean; exitCode: number; output: string; durationMs: number;
  /** `github`: the verdict came from the PR's GitHub check runs, not a command on the box (the
   *  repo's `check: "github"`, server/ciGate.ts). `command` is then GITHUB_CHECK. */
  via?: "github";
};
/** The `command` of a check whose verdict is GitHub CI's (shared/ciGate.ts). */
export const GITHUB_CHECK = "GitHub CI";

// The first line of the follow-up Orca itself queues when a check fails. Also the loop guard: a
// run whose instruction starts with it is already the fix attempt, and a second failure stops there.
export const AUTOFIX_MARKER = "The repo's check command failed after your last commit.";
export function autofixInstruction(check: TurnCheck): string {
  const next = check.via === "github"
    ? "Fix the cause. Run only the tests for the files you touch, then commit and push: GitHub CI checks the push again."
    : "Fix the cause, run the same check until it passes, then commit.";
  return `${AUTOFIX_MARKER}\n\n\`${check.command}\` exited ${check.exitCode}:\n\n\`\`\`\n${check.output}\n\`\`\`\n\n${next}`;
}
export const isAutofix = (instruction: string | undefined): boolean => Boolean(instruction?.startsWith(AUTOFIX_MARKER));

/** A background task (Claude Code's `run_in_background` Bash, a background subagent) that was still
 *  running when its run ended — what the resume message tells the agent about. */
export type UnfinishedTask = { id: string; description?: string; command?: string; outputTail?: string };
/** The system message that resumes a session whose run ended while its background tasks still ran
 *  (server/agent.ts). Its marker is the loop guard: a resumed run that again ends this way is not
 *  resumed a second time. */
export const BACKGROUND_MARKER = "[Orca system message] Your last run ended while background tasks still ran.";
export function backgroundResumeInstruction(tasks: UnfinishedTask[], reason: "cap" | "exit", capMinutes: number): string {
  const why = reason === "cap"
    ? `Your turn ended, and Orca waited ${capMinutes} minutes for these tasks. They did not finish, so Orca stopped them.`
    : "The run ended before these tasks finished, and they stopped with it.";
  const items = tasks.map((t) => [
    `- \`${t.command ?? t.description ?? t.id}\` (task ${t.id}): no exit code, the task was stopped.`,
    t.outputTail ? `  Output tail:\n\n\`\`\`\n${t.outputTail}\n\`\`\`` : "  No output was recorded.",
  ].join("\n"));
  return [
    BACKGROUND_MARKER, why, "", ...items, "",
    "Run each unfinished command again in the foreground, and wait for it in the same Bash call (`orca-run` waits for its slot).",
    "Do not end your turn while a command runs. Then continue the task (push, then the rest of the brief).",
  ].join("\n");
}
export const isBackgroundResume = (instruction: string | undefined): boolean => Boolean(instruction?.startsWith(BACKGROUND_MARKER));

/** Why a workstream turn exists: the orchestrator wake that started it (`orca spawn` / `send` /
 *  `address`) and the person's messages in that wake, by REFERENCE: `queued_message` ids, never a copy
 *  of the text. Stored in `turn.structured.origin`; the chat and `orca read` join the rows to show the
 *  words. For humans only: it is never sent to the worker. */
export type TurnOrigin = {
  wakeRunId: string;
  /** The `queued_message` rows of the wake that a person wrote (your chat, or an outside sender), in order. */
  messageIds: number[];
  /** How many messages of the wake were worker reports or Orca events (not referenced). */
  otherCount: number;
  /** The named agent whose wake it was (shared/rooms.ts: the room's other end). Absent on an older
   *  origin: that reads as the Chief of Staff, the only agent that may brief a worker. */
  agent?: string;
};
/** One referenced message, joined from its `queued_message` row (`missing`: the row is gone). */
export type OriginMessage = {
  id: number; at?: number; text?: string; missing?: true;
  /** An outside sender: its adapter, name and place. Absent for the user's own chat. */
  from?: { adapter: string; sender?: string; place?: string };
};

export type AgentTurn = {
  id: string;
  provider: AgentProvider;
  stopReason?: StopReason;
  check?: TurnCheck;
  source?: TurnSource;
  /** What the user actually typed (or the board action's label). `prompt` is the full text the CLI
   *  was given — the instruction plus the scenario's scaffolding and the outcome contract. */
  instruction?: string;
  prompt: string;
  response: string;
  structured?: AgentOutcome;
  sessionId?: string;
  failed?: boolean;
  /** You stopped this run from the chat. Distinct from `failed`: the work it did stands, and its
   *  session is still resumable — a follow-up picks up where it left off. */
  stopped?: boolean;
  startedAt?: number;
  finishedAt?: number;
  // The agent's recorded steps — its thought process — server-decorated onto /api/turns from the
  // run's transcript. Present for finished turns too, so the chat can show HOW a turn got there and
  // not just what it concluded.
  steps?: AgentStep[];
  /** Sequence number of the last step above — the cursor the chat's live tail resumes from. */
  stepSeq?: number;
  /** Files the message carried (stored attachments, `/api/attachments/<id>`) — server-decorated. */
  attachments?: { id: string; name: string }[];
  /** Files the agent's reply names under the Orca attachments dir (`replyAttachments`): drawn like
   *  `attachments`. `url` is set for an `orca-shot` PNG (`/api/screenshots/<id>`) — server-decorated. */
  replyAttachments?: { id: string; name: string; url?: string }[];
  /** Handoff packs this turn made (`orca handoff create`), by id — server-decorated (handoff.linkTurns). */
  handoffs?: string[];
  /** Forms this turn asked (`orca ask-form`), by id — server-decorated (forms.linkTurns). */
  forms?: string[];
  /** `orca secret show` tokens in this turn's tool results, each checked by the bridge — server-
   *  decorated (secrets.linkTurns). A token holds no value: the chat's card asks the reveal route. */
  secretShows?: string[];
  /** The orchestrator wake that started this turn and its person messages, by id (read off `structured`). */
  origin?: TurnOrigin;
  /** `origin.messageIds` joined to their rows — server-decorated (`originMessages` in server/db.ts). */
  originMessages?: OriginMessage[];
  /** Who sent the turn and whose chat it is in (shared/rooms.ts TurnRoute), read off `structured`.
   *  Absent on a row from before it was recorded: shared/rooms.ts `routeOf` derives it. */
  route?: { sender: { kind: "person" | "agent" | "worker" | "orca"; id: string }; recipient: { kind: "person" | "agent" | "worker" | "orca"; id: string } };
};

const OUTCOME_HEADINGS = ["outcome", "verification", "decisions", "remaining", "commits"] as const;
const BULLET_MARKER = /^(?:[-*+]\s+|\d+[.)]\s+)/;

// A fenced code block (``` or ~~~, three or more) is read as a whole: a `## Outcome` line inside
// one is text, not a section (PR text in a ```md snippet has its own `## Outcome`), and its lines
// keep their indentation and blank lines.
const fenceOpen = (line: string): string | undefined => line.match(/^\s*(`{3,}|~{3,})/)?.[1];
const fenceCloses = (line: string, marker: string): boolean => new RegExp(`^\\s*\\${marker[0]}{${marker.length},}\\s*$`).test(line);

// One array entry per TOP-LEVEL bullet (indentation 0 in the raw section). A line indented under
// one — a nested sub-bullet, or wrapped continuation prose — is appended to that item's text rather
// than becoming its own flat sibling, so a markdown renderer sees a real nested list instead of
// every depth flattened to one level. A line that isn't a bullet at all (most commonly a stray `##`
// sub-heading a model emits inside a section) keeps its own markdown syntax verbatim as its own
// item, rather than being stripped into bullet-less text with no way to tell it was a heading. A
// fenced block is one item (or part of the bullet it is indented under), verbatim.
const sectionValue = (raw: string): string[] => {
  const items: string[] = [];
  let fence: string | undefined;
  for (const rawLine of raw.split("\n")) {
    if (fence) {
      items[items.length - 1] += `\n${rawLine}`;
      if (fenceCloses(rawLine, fence)) fence = undefined;
      continue;
    }
    if (!rawLine.trim()) continue;
    const indented = /^\s/.test(rawLine);
    const trimmed = rawLine.trim();
    fence = fenceOpen(rawLine);
    if (indented && items.length > 0) {
      items[items.length - 1] += fence ? `\n${rawLine}` : `\n  ${trimmed}`;
      continue;
    }
    if (fence) { items.push(trimmed); continue; }
    const text = trimmed.replace(BULLET_MARKER, "").trim();
    if (text && text.toLowerCase() !== "none") items.push(text);
  }
  return items;
};

/** The reply split at its outcome headings (never one inside a fenced block): `lead` is the text
 *  before the first, `sections` each heading's lines. The LAST of a repeated heading wins. */
function outcomeSections(raw: string): { lead: string; sections: Map<string, string[]> } {
  const sections = new Map<string, string[]>();
  const lead: string[] = [];
  let current: string | undefined, fence: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const heading = fence ? undefined : line.match(/^\s*##\s+(Outcome|Verification|Decisions|Remaining|Commits)\s*#*\s*$/i)?.[1]?.toLowerCase();
    if (heading && OUTCOME_HEADINGS.includes(heading as typeof OUTCOME_HEADINGS[number])) {
      current = heading;
      sections.set(current, []);
    } else (current ? sections.get(current)! : lead).push(line);
    if (fence) { if (fenceCloses(line, fence)) fence = undefined; } else fence = fenceOpen(line);
  }
  return { lead: lead.join("\n").trim(), sections };
}

/** What a reply says BEFORE its outcome sections — often a snippet to paste (PR text, a command).
 *  `structured` holds only the sections, so the chat shows this above them. "" when it has none. */
export function outcomeLead(raw: string): string {
  const { lead, sections } = outcomeSections(raw);
  return sections.size ? lead : "";
}

/** Tolerantly parse the compact Markdown contract without affecting run success. */
export function parseAgentOutcome(raw: string): AgentOutcome | undefined {
  const { sections } = outcomeSections(raw);
  const outcome = sectionValue((sections.get("outcome") ?? []).join("\n")).join("\n");
  const parsed: AgentOutcome = {
    outcome,
    verification: sectionValue((sections.get("verification") ?? []).join("\n")),
    decisions: sectionValue((sections.get("decisions") ?? []).join("\n")),
    remaining: sectionValue((sections.get("remaining") ?? []).join("\n")),
    commits: sectionValue((sections.get("commits") ?? []).join("\n")),
  };
  const summary = outcomeSummary(outcome);
  if (summary) parsed.summary = summary;
  return parsed.outcome || parsed.verification.length || parsed.decisions.length || parsed.remaining.length || parsed.commits.length
    ? parsed
    : undefined;
}

// One `What:` / `Why:` / `How:` line, as a bullet or not, its label bold or not.
const SUMMARY_LINE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(what|why|how)\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i;

/** The `What:` / `Why:` / `How:` lines of an Outcome section. An indented line under one continues
 *  it; any other line ends it. undefined when the text has none of the three. */
export function outcomeSummary(text: string): OutcomeSummary | undefined {
  const out: OutcomeSummary = {};
  let field: keyof OutcomeSummary | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(SUMMARY_LINE);
    if (m) {
      field = m[1]!.toLowerCase() as keyof OutcomeSummary;
      const v = m[2]!.replace(/(?:\*\*|__)\s*$/, "").trim();
      if (v) out[field] = v;
      else delete out[field];
    } else if (field && /^\s/.test(line) && line.trim()) out[field] = [out[field], line.trim()].filter(Boolean).join(" ");
    else field = undefined;
  }
  return out.what || out.why || out.how ? out : undefined;
}

export const OUTCOME_CONTRACT = [
  "End your final response with these sections. Keep each section short.",
  "## Outcome",
  "What: the problem or the request, in one line.",
  "Why: the cause of the problem, or the reason for the request, in one line.",
  "How: what you changed or found, in one line. Name the PR when there is one.",
  "What, Why and How describe the whole change on the branch for its task, not only this run.",
  "In a run that fixes CI, lint, conflicts or review threads, repeat the task's What, Why and How unchanged.",
  "Then describe what changed or what you found. Put the work of this run here.",
  "## Verification",
  "- List each command or check that you ran, and its result.",
  "## Decisions",
  "- List each important decision or tradeoff, and the reason for it.",
  `- Write a choice that the task's words left open as one line in this form: ${DECISION_FORM}`,
  "- Use that form only for a choice that the user can make differently and that changes the result. Do not stop to ask: choose, and continue.",
  "- \"Under: 2/1\" means: made because of option 1 of decision line 2. \"Under: d12/1\" names a stored decision.",
  "## Remaining",
  "- List each item that is not complete, is blocked or needs attention. Write “None” when the work is complete.",
  "## Commits",
  "- List each commit hash and subject. Write “None” when you made no commit.",
].join("\n");

/** Add the readable outcome contract once while preserving the caller's instruction verbatim. */
export function withOutcomeContract(instruction: string): string {
  if (/^\s*##\s+Outcome\s*$/im.test(instruction) && /^\s*##\s+Commits\s*$/im.test(instruction)) return instruction;
  return `${instruction}\n\nAvoid unrelated cleanup.\n\n${WRITING_STYLE}\n\n${SNIPPETS}\n\n${OUTCOME_CONTRACT}`;
}

export const agentLabel = (provider: AgentProvider): string => provider === "codex" ? "Codex" : provider === "cursor" ? "Cursor" : "Claude";

/** The CLI binary each provider shells out to — Cursor's is `cursor-agent`, not `cursor`. */
export const providerBinary = (provider: AgentProvider): string => provider === "cursor" ? "cursor-agent" : provider;

export function isAgentProvider(value: unknown): value is AgentProvider {
  return AGENT_PROVIDERS.includes(value as AgentProvider);
}

// A handoff is intentionally portable prose, not a provider's private session format. The worktree
// remains the source of truth; the bounded transcript supplies decisions, conversational intent, and
// — when the turns carry their steps — what the agent actually touched. About 12k tokens in typical
// code/task prose: the newest turns are kept whole, oldest dropped first. This is the LOSSY rung of
// the handover ladder (CLAUDE.md); every lossless rung (native resume, session copy) is tried first.
const HANDOFF_LIMIT = 48_000;
const ACTIVITY_LINES = 24; // per turn: the tools it ran and what on, newest last

/** One line per tool call: the tool and the file/command/pattern it acted on. Pure. */
export function activityLines(steps: AgentStep[] | undefined): string[] {
  if (!steps?.length) return [];
  const lines = steps
    .filter((s) => (s.kind === "tool" && s.name && s.name !== "result") || s.kind === "message")
    .map((s) => {
      if (s.kind === "message") return `User message mid-turn: ${(s.text ?? "").trim().replace(/\s+/g, " ").slice(0, 160)}`;
      const input = (s.input ?? {}) as Record<string, unknown>;
      const target = [input.file_path, input.path, input.command, input.pattern, input.query, input.url, s.detail]
        .find((v): v is string => typeof v === "string" && v.trim().length > 0);
      return `${s.name}${target ? `: ${target.trim().slice(0, 160)}` : ""}${s.isError ? " (failed)" : ""}`;
    });
  return lines.length > ACTIVITY_LINES ? [`… ${lines.length - ACTIVITY_LINES} earlier`, ...lines.slice(-ACTIVITY_LINES)] : lines;
}

export function handoffPrompt(turns: AgentTurn[], prompt: string, from: AgentProvider | undefined, to: AgentProvider): string {
  const header = [
    from === to
      ? `You are ${agentLabel(to)}, continuing this worktree from its portable conversation transcript.`
      : `You are ${agentLabel(to)}, taking over this worktree from ${from ? agentLabel(from) : "another agent"}.`,
    "Continue the work using the portable conversation transcript below.",
    "Treat the files, git status, commits, and test results in the worktree as the source of truth;",
    "verify the transcript against them before changing anything. Do not repeat already-completed work.",
  ].join(" ");
  const renderOutcome = (turn: AgentTurn): string => turn.structured ? [
    turn.structured.remaining.length ? `Remaining:\n${turn.structured.remaining.map((v) => `- ${v}`).join("\n")}` : "",
    turn.structured.decisions.length ? `Decisions:\n${turn.structured.decisions.map((v) => `- ${v}`).join("\n")}` : "",
    turn.structured.outcome ? `Outcome:\n${turn.structured.outcome}` : "",
    turn.structured.verification.length ? `Verification:\n${turn.structured.verification.map((v) => `- ${v}`).join("\n")}` : "",
    turn.structured.commits.length ? `Commits:\n${turn.structured.commits.map((v) => `- ${v}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n") : turn.response;
  const rendered = turns.map((t) => {
    const activity = activityLines(t.steps);
    return [
      `### ${agentLabel(t.provider)} turn`,
      "User / Orca instruction:",
      t.instruction ?? t.prompt,
      "",
      ...(activity.length ? ["Activity:", ...activity.map((l) => `- ${l}`), ""] : []),
      `${agentLabel(t.provider)} outcome:`,
      renderOutcome(t),
    ].join("\n");
  });
  // Preserve the newest decisions when history is large. Add whole turns until the cap is reached.
  const kept: string[] = [];
  let used = header.length + prompt.length + 200;
  for (let i = rendered.length - 1; i >= 0; i--) {
    const turn = rendered[i]!;
    if (used + turn.length > HANDOFF_LIMIT) break;
    kept.unshift(turn);
    used += turn.length;
  }
  return [
    header,
    "",
    "## Prior conversation",
    kept.length ? kept.join("\n\n") : "(No completed portable turns were available.)",
    "",
    "## Current instruction",
    prompt,
  ].join("\n");
}

// Three cases: a known session id → resume it exactly; no id but the provider HAS run here → continue
// its most recent conversation; `fresh` (the provider has never run in this worktree, e.g. right
// after switching the pinned agent) → start a new session, since `--continue`/`resume --last`/`-c`
// would error with "no conversation to continue".
export function attachCommand(input: { worktreePath: string; provider?: AgentProvider; sessionId?: string; fresh?: boolean; seedFile?: string }): string {
  const cd = `cd "${input.worktreePath}" && `;
  // A seed file (written when handing off to a provider that hasn't run here) starts a NEW interactive
  // session with the portable transcript as its opening prompt — so the maxed/previous model is never
  // resumed, and you can carry on prompting the new model in-context. Only set on the `fresh` path.
  const seed = input.seedFile ? `"$(cat "${input.seedFile}")" ` : "";
  // Orca launches Codex through `codex exec`, so its threads are marked non-interactive. The TUI's
  // resume command excludes those by default; include them explicitly or it opens a blank session.
  if (input.provider === "codex") {
    if (input.sessionId) return `${cd}codex resume --include-non-interactive --dangerously-bypass-approvals-and-sandbox ${input.sessionId}`;
    if (seed) return `${cd}codex ${seed}--dangerously-bypass-approvals-and-sandbox`;
    return input.fresh ? `${cd}codex --dangerously-bypass-approvals-and-sandbox` : `${cd}codex resume --include-non-interactive --dangerously-bypass-approvals-and-sandbox --last`;
  }
  if (input.provider === "cursor") {
    if (input.sessionId) return `${cd}cursor-agent --resume ${input.sessionId} --force`;
    if (seed) return `${cd}cursor-agent ${seed}--force`;
    return `${cd}cursor-agent ${input.fresh ? "" : "--continue "}--force`;
  }
  if (input.sessionId) return `${cd}claude --resume ${input.sessionId} --permission-mode auto`;
  if (seed) return `${cd}claude ${seed}--permission-mode auto`;
  return `${cd}claude ${input.fresh ? "" : "--continue "}--permission-mode auto`;
}

// ── Usage limits (a Claude login at its 5-hour, weekly or model window) ──────────────────────────
// What Claude Code 2.1.302 prints, read from its bundle (not a guess): the turn ends on an assistant
// message with `error: "rate_limit"` whose text is `You've hit your <label>[ · resets <time>][ ·
// progress saved]` (labels: session limit, weekly limit, Opus limit, Sonnet limit, Fable limit, usage
// limit), and `-p` ends with `{"type":"result","subtype":"success","is_error":true,"result":"<that
// text>","api_error_status":429}`. Before it, stream-json emits `{"type":"rate_limit_event",
// "rate_limit_info":{"status":"rejected","resetsAt":<epoch s>,"rateLimitType":"five_hour",…}}`.
// "Server is temporarily limiting requests (not your usage limit)" is a transient 429, NOT a limit.

/** The text the CLI gives a run that hit its login's limit. Pure. */
export const USAGE_LIMIT_TEXT = /^You[’']ve hit your (?:session|weekly|Opus|Sonnet|Fable|usage)? ?limit\b/;

/** The prompt of a run started again after a limit: the CLI's own words for its auto-continue. */
export const LIMIT_CONTINUE_PROMPT = "You can continue now. Continue the task you were working on when the usage limit was reached; do not repeat work that is already complete.";

export type UsageLimitHit = { message: string; resetsAt?: number; window?: string };

/** Did this Claude run end on its login's usage limit? Reads the stream-json lines the exit parse
 *  keeps: the final result (is_error + the limit text) and a rejected `rate_limit_event` (its reset,
 *  epoch ms). A transient 429 or any other error is not a hit. Pure. */
export function usageLimitHit(raw: string): UsageLimitHit | undefined {
  let result: { is_error?: unknown; result?: unknown } | undefined;
  let rejected: { resetsAt?: unknown; rateLimitType?: unknown } | undefined;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e?.type === "result") result = e;
      if (e?.type === "rate_limit_event" && e.rate_limit_info?.status === "rejected") rejected = e.rate_limit_info;
    } catch { /* not JSON */ }
  }
  const message = typeof result?.result === "string" ? result.result.trim() : "";
  if (!result?.is_error || !USAGE_LIMIT_TEXT.test(message)) return undefined;
  const resetsAt = Number(rejected?.resetsAt);
  return {
    message: message.split("\n")[0]!,
    ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetsAt: resetsAt * 1000 } : {}),
    ...(typeof rejected?.rateLimitType === "string" ? { window: rejected.rateLimitType } : {}),
  };
}

/** The login hydra sent the run to: its routing line on stderr (`hydra → <login>   5h …`), printed
 *  because Orca sets HYDRA_QUIET=0. Pure. */
export function hydraLogin(stderr: string): string | undefined {
  return /^hydra → (\S+)/m.exec(stderr)?.[1];
}

/** stderr without hydra's routing lines, so a failed run's error is the CLI's own. Pure. */
export const withoutHydraLines = (stderr: string): string => stderr.split("\n").filter((l) => !l.startsWith("hydra → ")).join("\n");

/** One login as the decision reads it: hydra's verdict and when each window resets. */
export type LimitLogin = { name: string; enabled: boolean; windows: { pct: number; resetsAt: number | null }[] };
/** The logins one turn hit the limit on so far, each with its reset when known (epoch ms). */
export type LimitTried = { name: string; resetsAt?: number };
export type LimitPlan = { kind: "retry"; login: string } | { kind: "hold"; until: number } | { kind: "fail" };

/** Most holds for one turn: each waits for a reset, so this bounds a turn that never gets through. */
export const LIMIT_MAX_HOLDS = 6;
/** A hold waits at least this long: a reset already past (a stale reading) must not spin. */
export const LIMIT_MIN_HOLD_MS = 60_000;
/** A hold with no reset time known (no hydra, no rate_limit_event) waits this long. */
export const LIMIT_UNKNOWN_HOLD_MS = 30 * 60_000;

/** After a limit hit: start the turn again now on another login, hold it until a reset, or fail it.
 *  hydra keeps the choice of login (`pick`, what its next launch takes): Orca only checks that it is
 *  a login the turn has not hit the limit on yet. So it retries once per login switch, and a pick of
 *  the same login is a hold, never a loop. The hold ends at the earliest time an enabled login is
 *  free: a tried login at its recorded reset, any login at the latest reset of its windows at 100%.
 *  Pure. */
export function limitPlan(o: { tried: LimitTried[]; pick?: string; logins: LimitLogin[]; holds: number; now: number; minHoldMs?: number }): LimitPlan {
  const tried = new Set(o.tried.map((t) => t.name));
  if (o.pick && !tried.has(o.pick)) return { kind: "retry", login: o.pick };
  if (o.holds >= LIMIT_MAX_HOLDS) return { kind: "fail" };
  const freeAt = (l: LimitLogin): number | undefined => {
    const full = l.windows.filter((w) => w.pct >= 100 && w.resetsAt).map((w) => w.resetsAt!);
    const recorded = o.tried.find((t) => t.name === l.name)?.resetsAt;
    const times = [...full, ...(recorded ? [recorded] : [])];
    if (times.length) return Math.max(...times);
    return tried.has(l.name) ? undefined : o.now; // a tried login with no reset known: no time to wait for
  };
  const times = o.logins.filter((l) => l.enabled).map(freeAt).filter((t): t is number => t !== undefined);
  // No hydra (one login): the reset the CLI reported for the run.
  if (!o.logins.length) times.push(...o.tried.map((t) => t.resetsAt).filter((t): t is number => t !== undefined));
  const until = times.length ? Math.min(...times) : o.now + LIMIT_UNKNOWN_HOLD_MS;
  return { kind: "hold", until: Math.max(until, o.now + (o.minHoldMs ?? LIMIT_MIN_HOLD_MS)) };
}

/** The short line the card and the chat show while a turn is held. Pure. */
export function limitHeldLine(until: number, now = Date.now()): string {
  const d = new Date(until);
  const hhmm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const sameDay = new Date(now).toISOString().slice(0, 10) === d.toISOString().slice(0, 10);
  return `All Claude logins at their limit; resumes at ${hhmm} UTC${sameDay ? "" : ` on ${d.toISOString().slice(0, 10)}`}`;
}

/** The short line the chat shows when the turn starts again on another login. Pure. */
export const limitRetryLine = (from: string | undefined, to: string): string =>
  `Usage limit${from ? ` on ${from}` : ""}; Orca starts this turn again on ${to}`;
