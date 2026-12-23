// Launches Claude, Codex, or Cursor headlessly and tracks status + provider-native
// session id, so the UI can show done/error and "Copy CLI" can resume the exact conversation.
// Keyed by an arbitrary string: worktree path for
// feature/fix runs, `slack:…` for repo-level. The subprocess handle is kept so we can kill it.
import { retryTitle } from "./title";
import { autofixInstruction, backgroundResumeInstruction, handoffPrompt, hydraLogin, idleExpired, isAutofix, isBackgroundResume, LIMIT_CONTINUE_PROMPT, LIMIT_MIN_HOLD_MS, limitHeldLine, limitPlan, limitRetryLine, parseAgentOutcome, runStopLabel, usageLimitHit, withoutHydraLines, type LimitTried, type UsageLimitHit, type UnfinishedTask, type AgentOutcome, type AgentProvider, type AgentStep, type AgentTurn, type RunStop, type StopReason, type TurnCheck, type TurnOrigin, type TurnSource } from "../shared/agent";
import type { Side } from "../shared/rooms";
import { runCheck } from "./check";
import { CI_GATE_GUIDANCE } from "../shared/ciGate";
import { run, runCmd } from "./run";
import { agentEnv, githubEnv } from "./env";
import * as procs from "./proc";
import * as lease from "./lease";
import * as ledger from "./ledger";
import * as db from "./db";
import * as secrets from "./secrets";
import * as primary from "./primary";
import * as transcript from "./transcript";
import * as outbox from "./outbox";
import * as bus from "./bus";
import * as usage from "./usage";
import { resolvePrompt } from "./attachments";
import * as cgroup from "./cgroup";
import * as heavy from "./heavy";
import { noteOomKill } from "./health";
import { existsSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import { stateDir } from "./state";
import { mcpArgs, mcpLockdown, type McpAllow } from "./mcp";
import { humanFirstIndex, isHumanQueued, shouldYield, steerableIndex, steerHookOutput, steerStep, YIELD_NOTE, yieldHookOutput, yieldHookSettings, type UserMessageMode } from "../shared/yield";
import { AGENTS_REPO } from "../shared/integrations";
import { API_PORT } from "./ports";
type McpLockdown = ReturnType<typeof mcpLockdown>;

/** Persist a turn, but never let the history write break the run that produced it. Repo-level runs
 *  (Slack, keyed `slack:…`) carry no branch and so belong to no workstream — they're skipped.
 *
 *  Fire-and-forget on purpose: the database is async (Postgres) but `launch()` returns its receipt
 *  synchronously, and a history write must never be something the run waits on. The write is still
 *  ordered per run, because `startTurn` is awaited inside the same chain the exit handler joins.
 *
 *  Every write goes through the outbox (server/outbox.ts): with the database unreachable the turn is
 *  journaled to the state dir and replayed when it is back, so a run never depends on Postgres. */
function recordTurn(options: LaunchOptions, write: () => Promise<unknown>): Promise<void> {
  if (!options.repo || !options.branch) return Promise.resolve();
  const pending = write().then(() => {}).catch((e) => console.error("orca: chat history write failed", e));
  historyWrites.add(pending);
  void pending.finally(() => historyWrites.delete(pending));
  return pending;
}

// In-flight history writes. Fire-and-forget is right for the RUN (it must never wait on the DB), but
// shutdown and tests need a point at which they are known to have landed — otherwise the pool closes
// underneath a write and the turn is lost for the very reason the DB exists.
const historyWrites = new Set<Promise<unknown>>();

/** Wait for every outstanding history write. Call before closing the pool (shutdown, teardown). */
// A finished run is marked done (runs.set) BEFORE its after-run path — the queued send and the
// onRunFinished hook (the orchestrator's wake / death handling, which may rewrite the turn) — has
// run. Track that window, so a caller can tell "finished" from "finished and fully handled".
const afterRuns = new Set<Promise<void>>();
function afterRunStarted(): () => void {
  let done!: () => void;
  const p = new Promise<void>((r) => { done = r; });
  afterRuns.add(p);
  void p.finally(() => afterRuns.delete(p));
  return done;
}

/** Resolves once every finished run's after-run path (queued send + onRunFinished hook) is done. */
export async function afterRunsSettled(): Promise<void> {
  while (afterRuns.size) await Promise.all([...afterRuns]);
}

export async function flushHistory(): Promise<void> {
  while (historyWrites.size) await Promise.all([...historyWrites]);
}

// Per-run metadata pulled from the `claude -p` JSON: which model ran, how full its context got, its
// cost, turns, and wall-clock. Surfaced on the card so a session shows what ran. (contextPct is the
// FINAL turn's prompt over the model's window — NOT the top-level `usage`, which sums every turn and
// so overshoots 100%.)
export type RunMeta = {
  model?: string; // friendly, e.g. "Opus 4.8"
  contextPct?: number; // % of the model's context window the last turn's prompt filled
  costUsd?: number;
  numTurns?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** The tool calls the CLI refused (its `permission_denials`), as `Tool: target` lines — what a
   *  scoped run (`permissionMode: "scoped"`) was not allowed to do. */
  permissionDenials?: string[];
};
export type RunState = {
  status: "idle" | "running" | "done" | "error";
  error?: string;
  provider?: AgentProvider;
  runId?: string;
  prompt?: string;
  sessionId?: string;
  result?: string;
  structured?: AgentOutcome;
  meta?: RunMeta;
  check?: TurnCheck; // Orca's verification of this run's commit, once it has run
  startedAt?: number;
  finishedAt?: number;
  /** A turn held after a usage limit: the short line the card shows (`limitHeldLine`). */
  note?: string;
};
type Run = RunState & { proc?: Bun.Subprocess; options?: LaunchOptions };
export type LaunchReceipt = { status: "running"; provider: AgentProvider; runId: string; sessionId?: string };

export type LaunchOptions = {
  provider?: AgentProvider;
  resume?: string;
  history?: AgentTurn[];
  handoffFrom?: AgentProvider;
  /** The hard ceiling for the whole run (`agentMaxRunMinutes`): a safety net, far above `idleMs`. */
  timeoutMs?: number;
  /** Stop the run after this long with no progress (`agentIdleMinutes`): no new event on the CLI's
   *  stream, and no heavy-queue job of the run queued or running. */
  idleMs?: number;
  repo?: string; // with `branch`, identifies the workstream this run's turn is recorded against
  branch?: string; // recorded on the lease so restart recovery can match by branch
  model?: string; // the CLI's --model; unset means its own default
  /** The repo's `agentPermissionMode` (`ask`, the default, is NOT bypass), or `scoped` for a
   *  workstream an outside sender's "work" grant started or steered (`scopedRules`). */
  permissionMode?: PermissionMode;
  /** `scoped` only: what the rules need from the repo. */
  scope?: { baseBranch?: string; checkCommand?: string };
  action?: string; // ledger label: launch | followup | conflict | ci | review | rerun | agent
  evidenceChars?: number; // size of CI/review evidence sent with this run (ledger)
  instruction?: string; // what the user typed (or the action's label) — recorded on the turn, shown in the chat
  source?: TurnSource; // the orchestrator's turns: who it answers (you, or worker reports) — the chat's two channels
  /** A turn the orchestrator started: its wake and the person's words in it, stored on the turn for
   *  humans (the chat, `orca read`). Never part of the prompt. */
  origin?: TurnOrigin;
  /** Who sent the turn when its text does not say (the upkeep tick): recorded as its route (shared/rooms.ts). */
  sender?: Side;
  maxBudgetUsd?: number; // claude only: the repo's per-run cost cap (`--max-budget-usd`)
  /** The repo's `checkCommand`, run in the worktree after a run that committed (server/check.ts).
   *  `autofix`: queue a follow-up with the failure as evidence — once; a fix attempt that fails
   *  again stops there (isAutofix). `via: "github"` (the repo's `check: "github"`): nothing runs on
   *  the box; the run ends with `ciPending` and server/ciGate.ts reads GitHub CI's verdict. */
  check?: { command: string; autofix: boolean; via?: "github" };
  /** claude only: `--allowedTools`, for a run that must act without `bypassPermissions` (the
   *  orchestrator, which may run the `orca` command and nothing else). */
  allowedTools?: string[];
  /** claude only: the project MCP servers this run may start (server/mcp.ts). Unset: none. A
   *  browser server never starts. */
  mcpAllow?: McpAllow;
  /** Extra environment for the process, over agentEnv(). */
  env?: Record<string, string>;
  /** `orca send|spawn --secret <name>[=VAR]`: stored secrets put in THIS run's env (server/secrets.ts
   *  `envFor`), by name. Their values are in the scrub cache, so the transcript and report hide them. */
  secrets?: string[];
  /** `false`: this run's queue is drained by whoever launched it, not by the exit handler (the
   *  orchestrator batches every pending wake into one run). */
  queue?: false;
  /** The repo's `agentMemoryMaxGb` (server/cgroup.ts); unset means the default (4GB). Every launch
   *  is capped — there is no "uncapped" option, only a bigger number. */
  memoryMaxGb?: number;
  /** The app's `agentCpuWeight`; unset means the default (50, systemd's own neutral weight). */
  cpuWeight?: number;
  /** Set by Orca only: this launch starts a turn again after a usage limit (`limitPlan`). */
  limit?: LimitChain;
};

/** A turn that hit its login's usage limit and runs again with `--resume` on the same session: the
 *  SAME run id and turn row, so one turn, one worker report, one wake. hydra picks the login. */
export type LimitChain = {
  runId: string; startedAt: number; prompt: string; headBefore?: string;
  /** Logins this turn hit the limit on since its last hold, with their reset when known. */
  tried: LimitTried[];
  holds: number;
  /** The login hydra picked for this attempt, when its stderr line is missing. */
  expected?: string;
};

/** What a finished run looked like — handed to the onRunFinished hook. */
export type RunFinished = {
  key: string; cwd: string; runId: string; options: LaunchOptions;
  status: db.TurnStatus; sessionId?: string; result?: string; structured?: AgentOutcome;
  check?: TurnCheck; meta?: RunMeta;
  /** How the process ended, uncollapsed: the orchestrator turns this into the reason a wake died. */
  exit: { code: number; timedOut: boolean; budgetReached: boolean; stderr: string; stop?: RunStop; usageLimit?: boolean };
  /** A queued follow-up (an autofix, a typed instruction) launched straight after: not idle yet. */
  continued: boolean;
  /** The yield hook stopped it for a user message (shared/yield.ts): status `stopped`, and the next
   *  run starts with that message. Nobody needs a notification for it. */
  yielded?: boolean;
  /** The run committed in a repo whose gate is GitHub CI: its verdict for `sha` comes later
   *  (server/ciGate.ts), so `check` is unset and the worker report waits for it. */
  ciPending?: { sha: string };
};

// Orca's own secrets never reach the agent's process (server/env.ts); re-exported for callers.
export { agentEnv, WORKER_BIN } from "./env";

/** The prompt's note for a run with `--secret`: which variables hold which stored secret. Pure. */
export function secretEnvNote(specs: readonly string[] | undefined): string {
  if (!specs?.length) return "";
  const lines = specs.map((spec) => { const { ref, variable } = secrets.envVarFor(spec); return `- $${variable}: the stored secret ${ref}`; });
  return `\n\n## Secrets in your environment\n${lines.join("\n")}\nUse them from the environment (for example to call an API). Never print, echo, log, write or commit a value. Orca masks each value in your transcript and report as [secret <name>].`;
}

/** What a run's process knows about itself, for `orca-run`'s slot. Pure. */
export function runIdentity(runId: string, options: { repo?: string; branch?: string }): Record<string, string> {
  return { ORCA_RUN_ID: runId, ...(options.repo ? { ORCA_REPO: options.repo } : {}), ...(options.branch ? { ORCA_BRANCH: options.branch } : {}) };
}

/** How this run reuses prior context — derived from what the launch options carry, so the ledger's
 *  resume/reset/handoff breakdown matches the store's actual continuation decision. Pure. */
export function runMode(options: LaunchOptions): ledger.RunMode {
  if (options.resume) return "resume";
  if (options.handoffFrom) return options.handoffFrom === (options.provider ?? "claude") ? "reset" : "handoff";
  if (options.history?.length) return "handoff";
  return "fresh";
}

import { prettyModel } from "../shared/models";
export { prettyModel };

/** Pull model + context/cost/turn metadata out of a `claude -p --output-format json` object. Pure. */
export function parseRunMeta(j: any, compactedTokens?: number): RunMeta {
  const mu = (j?.modelUsage && typeof j.modelUsage === "object") ? j.modelUsage as Record<string, any> : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  // A single `claude -p` run reports usage for EVERY model it touched: Claude Code fires an
  // auxiliary Haiku alongside the main model, and Haiku is usually listed FIRST. Pick the PRIMARY
  // model — the one that generated the most output — not modelUsage's first key. Otherwise an Opus
  // run gets mislabelled "Haiku" AND its last-turn prompt is divided by Haiku's 200k window instead
  // of Opus's, pushing contextPct past 100%.
  const modelId = Object.keys(mu).sort((a, b) => (num(mu[b]?.outputTokens) ?? 0) - (num(mu[a]?.outputTokens) ?? 0))[0];
  // Context occupancy = the LAST turn's prompt (read side: fresh input + cache read + cache
  // creation), NOT the top-level `usage` (which sums every turn and would overshoot the window).
  const iters = Array.isArray(j?.usage?.iterations) ? j.usage.iterations : [];
  const lastTurn = iters.length ? iters[iters.length - 1] : j?.usage;
  // A `/compact` run makes no model turn; what is left in context is the CLI's post-compaction count.
  const ctxTokens = compactedTokens ?? (lastTurn
    ? (num(lastTurn.input_tokens) ?? 0) + (num(lastTurn.cache_read_input_tokens) ?? 0) + (num(lastTurn.cache_creation_input_tokens) ?? 0)
    : 0);
  const window = modelId ? num(mu[modelId]?.contextWindow) : undefined;
  return {
    model: modelId ? prettyModel(modelId) : undefined,
    contextPct: window && window > 0 && ctxTokens > 0 ? Math.round((ctxTokens / window) * 100) : undefined,
    costUsd: num(j?.total_cost_usd),
    numTurns: num(j?.num_turns),
    durationMs: num(j?.duration_ms),
    inputTokens: num(j?.usage?.input_tokens),
    outputTokens: num(j?.usage?.output_tokens),
    cacheReadTokens: num(j?.usage?.cache_read_input_tokens),
    cacheCreationTokens: num(j?.usage?.cache_creation_input_tokens),
    ...(denials(j).length ? { permissionDenials: denials(j) } : {}),
  };
}

/** The result event's `permission_denials` as `Tool: target` lines (the command, else the path).
 *  Pure. */
export function denials(j: any): string[] {
  const list = Array.isArray(j?.permission_denials) ? j.permission_denials : [];
  return list.map((d: any) => {
    const i = d?.tool_input ?? {};
    const target = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url;
    return `${String(d?.tool_name ?? "?")}: ${typeof target === "string" ? target.slice(0, 200) : JSON.stringify(i).slice(0, 200)}`;
  });
}

export type PermissionMode = "bypass" | "ask" | "scoped";
export type ScopedRules = { allow: string[]; deny: string[]; addDirs: string[] };

/** The tool rules of a scoped run: `claude -p --permission-mode dontAsk`, which denies every call
 *  that would prompt (there is nobody to approve), plus these allow and deny rules. Deny wins over
 *  allow. Not `bypassPermissions`: it approves everything, so an allow list under it restricts
 *  nothing. The guard against Discord text (untrusted) is this list, not an approval prompt.
 *  - Files: Read, Edit, Write in the worktree only (and reads of this instance's attachments);
 *    `blockReadsOutsideWorkingDirectories` refuses every other path, other repos included.
 *  - Bash: git, the toolchain, the repo's check command and orca-shot. No --no-verify, no
 *    `git -c` / `git config` (a hooks path), no push to the base branch.
 *  - Secrets: explicit Read and Edit denies, which also cover `cat` / redirects in Bash.
 *  A Bash rule matches the command text, not the program: `node -e` can still open a file. The
 *  agent's environment holds no secret (agentEnv); the OS sandbox is the next step. Pure. */
export function scopedRules(cwd: string, o: { baseBranch?: string; checkCommand?: string; home?: string; stateDir?: string; orcaRoots?: string[] } = {}): ScopedRules {
  const abs = (p: string) => `/${resolve(p)}`; // `//path` is absolute in a rule; a lone `/` is relative
  const wt = abs(cwd);
  const home = o.home ?? homedir();
  const state = o.stateDir ?? join(home, ".orca");
  const base = o.baseBranch ?? "main";
  const tool = ["git", "bun", "bunx", "pnpm", "npm", "npx", "node", "orca-shot"];
  const check = o.checkCommand?.trim() && !o.checkCommand.includes(",") ? [`Bash(${o.checkCommand.trim()})`, `Bash(${o.checkCommand.trim()} *)`] : [];
  const secrets = [
    ...(o.orcaRoots ?? []).map((r) => `${abs(r)}/.env`), "//opt/orca/.env",
    "~/.ssh/**", "~/.config/gh/**", "~/.hydra/**", "~/.claude/**", "~/.claude.json", "~/.aws/**", "~/.netrc", "~/.git-credentials",
    `${abs(state)}/secrets/**`, `${abs(state)}/outbox/**`, `${abs(state)}/config.cache.json`,
  ];
  return {
    allow: [`Read(${wt}/**)`, `Edit(${wt}/**)`, `Write(${wt}/**)`, "Glob", "Grep", ...tool.map((t) => `Bash(${t} *)`), ...check],
    deny: [
      "Bash(git *--no-verify*)",
      // Each git rule in both spellings: a model often writes `git -C <worktree> push …`, which a
      // `git push` rule does not match (seen in the headless check).
      ...["git", "git -C *"].flatMap((g) => [
        `Bash(${g} commit -n*)`, `Bash(${g} commit * -n)`, `Bash(${g} commit * -n *)`, `Bash(${g} -c *)`, `Bash(${g} config *)`,
        `Bash(${g} push * ${base})`, `Bash(${g} push * ${base} *)`, `Bash(${g} push *:${base})`, `Bash(${g} push *:${base} *)`,
        `Bash(${g} push *:refs/heads/${base}*)`, `Bash(${g} push * +${base}*)`,
      ]),
      ...[...new Set(secrets)].flatMap((p) => [`Read(${p})`, `Edit(${p})`]),
    ],
    addDirs: [join(state, "attachments")],
  };
}

/** The scoped rules for a run in `cwd`, from this host's paths. */
const scopedRulesHere = (cwd: string, scope: LaunchOptions["scope"]): ScopedRules =>
  scopedRules(cwd, { ...scope, stateDir: stateDir(), orcaRoots: [resolve(import.meta.dir, "..")] });

const runs = new Map<string, Run>();

// How long to let stdout/stderr drain after the process exits before finalizing the turn anyway.
// Generous for a normal exit (the pipe closes immediately), bounded for the pathological one.
const DRAIN_GRACE_MS = 2_000;

/** How long a run may wait on its own background tasks after its turn ended, and the least time its
 *  next turn gets when the agent timeout's clock starts again. Mutable so a test needn't wait. */
export const backgroundWait = { ms: 30 * 60_000, floorMs: 10 * 60_000 };

/** How often the idle watch looks at a run. Mutable so a test needn't wait. */
export const idleWatch = { everyMs: 30_000 };
/** Does this run hold or wait for a heavy-queue slot (`orca-run`)? That time is never idle. */
const runInHeavyQueue = (runId: string): boolean => {
  const v = heavy.slots().view();
  return v.running.some((e) => e.runId === runId) || v.queued.some((e) => e.runId === runId);
};

/** The background tasks of a claude run, read off its stream (2026-10-23: six runs ended mid-push).
 *  `claude -p` does not exit while a `run_in_background` task runs: it waits, and its next turn
 *  starts on the task's notification. Orca's agent timeout counted that wait and killed the CLI, and
 *  the task (a push, `npm install`) died with it. `waiting` is the state where the turn ended (a
 *  `result`) and a task still runs; the timeout is paused there and `backgroundWait` caps it. */
type BackgroundTask = { id: string; description?: string; toolUseId?: string };
export type BackgroundState = {
  live: Map<string, BackgroundTask>;
  /** Tasks that stopped AFTER the turn ended: the CLI stops each one as it exits (a SIGTERM, Orca's
   *  wait cap) and reports it `stopped` — the tasks the run left unfinished. */
  stopped: Map<string, BackgroundTask>;
  /** tool_use id → the Bash command, and → the output file the tool result names. */
  commands: Map<string, string>;
  outputs: Map<string, string>;
  turnEnded: boolean;
};
export const backgroundState = (): BackgroundState => ({ live: new Map(), stopped: new Map(), commands: new Map(), outputs: new Map(), turnEnded: false });
export const backgroundWaiting = (s: BackgroundState): boolean => s.turnEnded && s.live.size > 0;
/** What the run leaves unfinished if it ends now. */
const leftBehindTasks = (s: BackgroundState): BackgroundTask[] => [...new Map([...s.stopped, ...s.live]).values()];

/** Fold one stream event into the state. Pure apart from mutating `s`. */
export function trackBackground(s: BackgroundState, event: unknown): void {
  const e = event as Record<string, any> | null;
  if (!e || typeof e !== "object") return;
  if (e.type === "result") { s.turnEnded = true; return; }
  if ((e.type === "system" && e.subtype === "init") || e.type === "assistant" || e.type === "stream_event") {
    s.turnEnded = false;
    s.stopped.clear();
  }
  if (e.type === "assistant" && Array.isArray(e.message?.content)) {
    for (const b of e.message.content) {
      if (b?.type === "tool_use" && b.input?.run_in_background && typeof b.input.command === "string") s.commands.set(String(b.id), b.input.command);
    }
  }
  if (e.type === "user" && Array.isArray(e.message?.content)) {
    for (const b of e.message.content) {
      const file = b?.type === "tool_result" ? /Output is being written to: (\S+?)\.?(?:\s|$)/.exec(toolResultText(b.content) ?? "")?.[1] : undefined;
      if (file) s.outputs.set(String(b.tool_use_id), file);
    }
  }
  if (e.type !== "system") return;
  const id = typeof e.task_id === "string" ? e.task_id : undefined;
  if (e.subtype === "task_started" && id) {
    s.live.set(id, { id, description: typeof e.description === "string" ? e.description : undefined, toolUseId: typeof e.tool_use_id === "string" ? e.tool_use_id : undefined });
  } else if (e.subtype === "task_notification" && id) {
    const t = s.live.get(id) ?? { id, description: typeof e.summary === "string" ? e.summary : undefined, toolUseId: typeof e.tool_use_id === "string" ? e.tool_use_id : undefined };
    s.live.delete(id);
    if (s.turnEnded && (e.status === "stopped" || e.status === "killed")) s.stopped.set(id, t);
  } else if (e.subtype === "background_tasks_changed" && Array.isArray(e.tasks)) {
    // The CLI's own list of what still runs: authoritative over the start/notification pairs.
    const next = new Map<string, BackgroundTask>();
    for (const t of e.tasks) {
      if (typeof t?.task_id !== "string") continue;
      next.set(t.task_id, { ...s.live.get(t.task_id), id: t.task_id, ...(typeof t.description === "string" ? { description: t.description } : {}) });
    }
    s.live = next;
  }
}

/** The tasks still running in `s`, each with its command and the tail of its output file. */
export async function unfinishedTasks(s: BackgroundState, tailLines = 20): Promise<UnfinishedTask[]> {
  return Promise.all(leftBehindTasks(s).map(async (t) => {
    const file = t.toolUseId ? s.outputs.get(t.toolUseId) : undefined;
    let outputTail: string | undefined;
    try {
      if (file) outputTail = (await Bun.file(file).text()).trimEnd().split("\n").slice(-tailLines).join("\n").slice(-2000) || undefined;
    } catch { /* gone: no tail */ }
    return { id: t.id, description: t.description, command: t.toolUseId ? s.commands.get(t.toolUseId) : undefined, outputTail };
  }));
}

/** Does the exit parse (parseClaudeStreamOutput / parseCodexOutput / parseCursorOutput) need this
 *  stdout event? A run's stdout used to be kept WHOLE until exit — every reply delta and tool
 *  result, tens of MB for a long run — and the bridge grew by about that much per run (2026-10-18:
 *  3 GB plus 2.7 GB swap in 9 hours). The steps are already in the transcript; only the session id,
 *  the result and the compact markers are read at exit. Pure. */
export function keepForOutcome(provider: AgentProvider, event: unknown): boolean {
  const e = event as { type?: string; subtype?: string; compact_result?: unknown; item?: { type?: string } } | null;
  if (!e || typeof e !== "object") return false;
  if (provider === "codex") {
    return e.type === "thread.started" || e.type === "turn.completed" || e.type === "turn.failed" || e.type === "error"
      || (e.type === "item.completed" && e.item?.type === "agent_message");
  }
  if (e.type === "result") return true;
  if (provider === "cursor") return e.type === "system" && e.subtype === "init";
  return (e.type === "system" && (e.subtype === "init" || e.subtype === "compact_boundary")) || e.compact_result !== undefined
    || e.type === "rate_limit_event"; // its reset time, for a usage-limit hold (usageLimitHit)
}

/** How much of a run's non-JSON stdout (and its stderr) is kept: the newest part only. */
export const OUTPUT_TAIL_CHARS = 256 << 10;

/** The part of a run's stdout the exit parse reads: the events `keepForOutcome` names, then a bounded
 *  tail of the lines that were not JSON (a crash's message, an old single-body answer). */
export function outcomeLines(provider: AgentProvider) {
  let kept = "";
  let tail = "";
  return {
    add(line: string, event: unknown): void {
      if (event === undefined) tail = (tail + line + "\n").slice(-OUTPUT_TAIL_CHARS);
      else if (keepForOutcome(provider, event)) kept += line + "\n";
    },
    text: (pending = ""): string => kept + tail + pending.slice(-OUTPUT_TAIL_CHARS),
  };
}

/** A stream's newest `max` characters — stderr is read only for its tail. */
async function tailText(stream: ReadableStream<Uint8Array>, max = OUTPUT_TAIL_CHARS): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  for (let r = await reader.read(); !r.done; r = await reader.read()) tail = (tail + decoder.decode(r.value, { stream: true })).slice(-max);
  return tail + decoder.decode();
}

const parseLine = (line: string): unknown => { try { return JSON.parse(line); } catch { return undefined; } };

function codexSessionId(line: string): string | undefined {
  try {
    const event = JSON.parse(line);
    return event.type === "thread.started" && typeof event.thread_id === "string" ? event.thread_id : undefined;
  } catch {
    return undefined;
  }
}

/** Read Codex JSONL without waiting for the process to finish. Codex chooses its own thread UUID
 *  (there is no Claude-style `--session-id` flag), but emits it first. Publishing it into `runs`
 *  immediately lets the next `/api/agents` poll persist and copy the exact resumable thread id. */
async function readCodexOutput(key: string, proc: Bun.Subprocess<"ignore", "pipe", "pipe">, holder: { raw: string }, runId?: string, owner?: { repo?: string; branch?: string }, onEvent?: (event: unknown) => void): Promise<string> {
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const out = outcomeLines("codex");
  let pending = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += value;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      out.add(line, event);
      holder.raw = out.text();
      if (event !== undefined) onEvent?.(event);
      const sessionId = codexSessionId(line);
      const current = runs.get(key);
      if (sessionId && current?.proc === proc && current.sessionId !== sessionId) {
        runs.set(key, { ...current, sessionId });
      }
      if (!runId || event === undefined) continue;
      const written = await transcript.append(runId, codexSteps(event));
      if (written.length && owner?.repo && owner.branch) {
        bus.publish({ kind: "step", runId, repo: owner.repo, branch: owner.branch, steps: written });
      }
    }
  }
  return (holder.raw = out.text(pending));
}

/** Read Cursor's stream-json without waiting for exit, recording each step as it lands. Returns the
 *  part of the stream parseCursorOutput reads at exit (outcomeLines), never the whole of it. */
async function readCursorOutput(proc: Bun.Subprocess<"ignore", "pipe", "pipe">, holder: { raw: string }, runId?: string, owner?: { repo?: string; branch?: string }, onEvent?: (event: unknown) => void): Promise<string> {
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const state = { thinking: "" };
  const out = outcomeLines("cursor");
  let pending = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += value;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      out.add(line, event);
      holder.raw = out.text();
      if (event !== undefined) onEvent?.(event);
      if (!runId || event === undefined) continue;
      const written = await transcript.append(runId, cursorSteps(event, state));
      if (written.length && owner?.repo && owner.branch) {
        bus.publish({ kind: "step", runId, repo: owner.repo, branch: owner.branch, steps: written });
      }
    }
  }
  return (holder.raw = out.text(pending));
}

/** A run's recorded steps — the agent's thought process — oldest first, `tail` limiting to the last
 *  N. Read from the transcript file rather than memory, so it works for a FINISHED run and survives a
 *  bridge restart (that's the whole point: the chat's history used to die with the process). */
export function runSteps(runId: string, tail?: number): Promise<AgentStep[]> {
  return transcript.read(runId, tail);
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The step(s) one claude stream-json event contributes. Assistant events carry the model's text,
 *  its thinking, and the tools it invokes; `user` events carry the tool RESULTS that come back.
 *  A call is stored as the content part it came in as — id, name, and the whole input — and a result
 *  with the id of the call it answers; what the chat shows for either is decided at render time.
 *  Everything else (init, result) adds no step. Pure, so a test pins the event→step mapping without
 *  a running CLI. */
export function claudeSteps(event: unknown): AgentStep[] {
  const e = event as { type?: string; message?: { content?: unknown } };
  if (!Array.isArray(e?.message?.content)) return [];
  const at = Date.now();
  const steps: AgentStep[] = [];
  for (const block of e.message.content as Array<Record<string, unknown>>) {
    if (e.type === "assistant" && block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      steps.push({ at, kind: "text", text: block.text.trim() });
    } else if (e.type === "assistant" && block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      steps.push({ at, kind: "thinking", text: block.thinking.trim() });
    } else if (e.type === "assistant" && block?.type === "tool_use" && typeof block.name === "string") {
      steps.push({ at, kind: "tool", id: str(block.id), name: block.name, input: block.input });
    } else if (e.type === "user" && block?.type === "tool_result") {
      // Recorded even when empty: the result is what marks the call finished.
      steps.push({ at, kind: "result", id: str(block.tool_use_id), output: toolResultText(block.content), isError: block.is_error === true });
    }
  }
  return steps;
}

/** The step(s) one Codex `exec --json` event contributes. Codex reports work as items with a
 *  lifecycle: `item.started` announces a tool call, `item.completed` carries its result (and, for
 *  `agent_message`, the model's prose). Shapes taken from a real run rather than guessed —
 *  `command_execution` carries `command` / `aggregated_output` / `exit_code`.
 *
 *  Unknown item types still produce a step: a new Codex tool should show up as "Using <type>" rather
 *  than silently vanishing from the conversation. Pure. */
export function codexSteps(event: unknown): AgentStep[] {
  const e = event as { type?: string; item?: Record<string, unknown> };
  const item = e?.item;
  if (!item || typeof item !== "object") return [];
  const at = Date.now();
  const kind = typeof item.type === "string" ? item.type : "";

  if (kind === "agent_message") {
    const text = typeof item.text === "string" ? item.text.trim() : "";
    // Only on completion: the started event carries no text yet.
    return e.type === "item.completed" && text ? [{ at, kind: "text", text }] : [];
  }
  if (kind === "reasoning") {
    const text = typeof item.text === "string" ? item.text.trim() : "";
    return e.type === "item.completed" && text ? [{ at, kind: "thinking", text }] : [];
  }

  // The item IS the call's input (command, path, query, tool, changes…); its lifecycle fields aren't.
  const { id, type: _type, status: _status, aggregated_output, output: out, exit_code, ...input } = item;
  if (e.type === "item.started") return [{ at, kind: "tool", id: str(id), name: kind, input }];
  if (e.type !== "item.completed") return [];
  const output = typeof aggregated_output === "string" ? aggregated_output.trim() : typeof out === "string" ? out.trim() : "";
  const failed = typeof exit_code === "number" ? exit_code !== 0 : item.status === "failed";
  return [{ at, kind: "result", id: str(id), output: output || (failed ? `exited ${String(exit_code ?? item.status)}` : undefined), isError: failed }];
}

/** The step(s) one Cursor `stream-json` event contributes. Shapes taken from a real run:
 *  `assistant` carries the model's prose, `thinking` arrives as DELTAS with the text (and a
 *  `completed` event that carries none), and `tool_call` wraps a named tool object whose `args` and
 *  `result` shapes vary per tool — `shellToolCall` has command/stdout/exitCode.
 *
 *  Cursor is the one provider that exposes real reasoning text, so the deltas are accumulated in
 *  `state` and emitted as a single thinking step rather than a stutter of fragments. */
export function cursorSteps(event: unknown, state: { thinking: string }): AgentStep[] {
  const e = event as Record<string, any>;
  const at = Date.now();
  if (e?.type === "thinking") {
    if (e.subtype === "delta" && typeof e.text === "string") { state.thinking += e.text; return []; }
    if (e.subtype === "completed") {
      const text = state.thinking.trim();
      state.thinking = "";
      return text ? [{ at, kind: "thinking", text }] : [];
    }
    return [];
  }
  if (e?.type === "assistant" && Array.isArray(e.message?.content)) {
    const text = e.message.content
      .map((b: Record<string, unknown>) => (b?.type === "text" ? String(b.text ?? "") : ""))
      .join("").trim();
    return text ? [{ at, kind: "text", text }] : [];
  }
  if (e?.type !== "tool_call" || !e.tool_call || typeof e.tool_call !== "object") return [];
  // One wrapper key names the tool, e.g. { shellToolCall: { args, result } }.
  const [name, body] = Object.entries(e.tool_call as Record<string, any>)
    .find(([, v]) => v && typeof v === "object" && !Array.isArray(v)) ?? [];
  if (!name || !body) return [];
  const label = name.replace(/ToolCall$/, "");
  const id = str(e.call_id ?? e.tool_call_id ?? e.id);
  if (e.subtype === "started") return [{ at, kind: "tool", id, name: label, input: body.args ?? {} }];
  if (e.subtype !== "completed") return [];
  const success = (body.result ?? {}) as Record<string, any>;
  const ok = success.success ?? success;
  const output = [ok?.stdout, ok?.stderr, typeof ok === "string" ? ok : undefined]
    .filter((v) => typeof v === "string" && v.trim()).join("\n").trim();
  const failed = typeof ok?.exitCode === "number" ? ok.exitCode !== 0 : Boolean(success.error);
  return [{ at, kind: "result", id, output: output || (failed ? "failed" : undefined), isError: failed }];
}

/** A tool_result's content is either a plain string or an array of typed blocks. */
function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((b) => (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" ? String((b as Record<string, unknown>).text ?? "") : ""))
    .filter(Boolean).join("\n").trim();
  return text || undefined;
}

/** The reply text one `--include-partial-messages` event adds, if any — a `text_delta` of the
 *  message being generated. Pure. */
export function claudeDelta(event: unknown): string | undefined {
  const e = event as { type?: string; event?: { type?: string; delta?: { type?: string; text?: unknown } } };
  if (e?.type !== "stream_event" || e.event?.type !== "content_block_delta" || e.event.delta?.type !== "text_delta") return undefined;
  return typeof e.event.delta.text === "string" && e.event.delta.text ? e.event.delta.text : undefined;
}

/** How often a run's streamed text is pushed: tokens arrive tens of times a second, and each push is
 *  an SSE frame to every tab (and relayed between instances). */
const DELTA_FLUSH_MS = 100;

/** Read claude's `--output-format stream-json` JSONL without waiting for exit, persisting each step
 *  to the run's transcript so `/api/turns` can show it live AND after the fact. Returns the part of
 *  the stream parseClaudeStreamOutput reads at exit (outcomeLines), never the whole of it. */
async function readClaudeStream(runId: string, proc: Bun.Subprocess<"ignore", "pipe", "pipe">, holder: { raw: string }, owner?: { repo?: string; branch?: string }, onEvent?: (event: unknown) => void): Promise<string> {
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const out = outcomeLines("claude");
  let pending = "";
  // Streamed reply text, coalesced and pushed live; never written anywhere (see claudeDelta).
  let delta = "";
  let flushAt: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    flushAt = undefined;
    if (delta && owner?.repo && owner.branch) bus.publish({ kind: "delta", runId, repo: owner.repo, branch: owner.branch, text: delta });
    delta = "";
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += value;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      out.add(line, event);
      if (event === undefined || keepForOutcome("claude", event)) holder.raw = out.text();
      if (event === undefined) continue;
      onEvent?.(event);
      const text = claudeDelta(event);
      if (text) {
        delta += text;
        flushAt ??= setTimeout(flush, DELTA_FLUSH_MS);
        continue;
      }
      // A whole message landed: what streamed before it goes first, so the step supersedes it.
      if (flushAt) { clearTimeout(flushAt); flush(); }
      const written = await transcript.append(runId, claudeSteps(event));
      // Push to any chat stream open on THIS instance — which is the only place a stream for this
      // run can be served, since a request for a repo owned elsewhere is proxied to its owner.
      if (written.length && owner?.repo && owner.branch) {
        bus.publish({ kind: "step", runId, repo: owner.repo, branch: owner.branch, steps: written });
      }
    }
  }
  if (flushAt) { clearTimeout(flushAt); flush(); }
  transcript.forget(runId);
  return (holder.raw = out.text(pending));
}

/** Extract claude's final outcome from the stream. The last `type:"result"` event is the same object
 *  the old `--output-format json` emitted (result text, is_error, usage/cost/modelUsage), so
 *  parseRunMeta is unchanged; a missing result event (crash) falls back to a bare parse. Pure. */
export function parseClaudeStreamOutput(raw: string): { sessionId?: string; result?: string; isError: boolean; meta?: RunMeta; subtype?: string } {
  let resultEvent: Record<string, unknown> | undefined;
  let sessionId: string | undefined;
  // A `/compact` run (the context ring's Compact button) makes no model turn: its result carries no
  // usage and is_error false even when compaction failed. The CLI reports it in its own events.
  let compactFailed = false;
  let compacted: { pre?: number; post?: number } | undefined;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Record<string, any>;
      if (typeof e.session_id === "string") sessionId = e.session_id;
      if (e.type === "result") resultEvent = e;
      if (e.compact_result === "failed") compactFailed = true;
      if (e.subtype === "compact_boundary") compacted = { pre: e.compact_metadata?.pre_tokens, post: e.compact_metadata?.post_tokens };
    } catch { /* tolerate non-JSON diagnostic lines */ }
  }
  if (!resultEvent) {
    try {
      const j = JSON.parse(raw.trim());
      return { sessionId, result: j.result, isError: Boolean(j.is_error), meta: parseRunMeta(j), subtype: typeof j.subtype === "string" ? j.subtype : undefined };
    } catch { return { sessionId, isError: false }; }
  }
  const done = compactFailed ? undefined : compacted;
  const meta = parseRunMeta(resultEvent, typeof done?.post === "number" ? done.post : undefined);
  let result = resultEvent.result as string | undefined;
  if (done && !result?.trim()) result = `Compacted${typeof done.pre === "number" && typeof done.post === "number" ? `: ${done.pre} → ${done.post} tokens` : ""}.`;
  return { sessionId, result, isError: Boolean(resultEvent.is_error) || compactFailed, meta, subtype: typeof resultEvent.subtype === "string" ? resultEvent.subtype : undefined };
}

/** Parse Codex's `exec --json` JSONL stream into the session id, final response, and card metadata. */
export function parseCodexOutput(raw: string): { sessionId?: string; result?: string; isError: boolean; meta: RunMeta } {
  let sessionId: string | undefined;
  let result: string | undefined;
  let isError = false;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      sessionId = codexSessionId(line) ?? sessionId;
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") result = event.item.text;
      if (event.type === "turn.completed") {
        turns++;
        inputTokens += Number(event.usage?.input_tokens) || 0;
        outputTokens += Number(event.usage?.output_tokens) || 0;
        cachedInputTokens += Number(event.usage?.cached_input_tokens) || 0;
      }
      if (event.type === "turn.failed" || event.type === "error") isError = true;
    } catch { /* tolerate non-JSON diagnostic lines */ }
  }
  return { sessionId, result, isError, meta: {
    model: "Codex", numTurns: turns || undefined,
    inputTokens: inputTokens || undefined, outputTokens: outputTokens || undefined,
    cacheReadTokens: cachedInputTokens || undefined,
  } };
}

/** Cursor's `--print --output-format json` emits a single result object carrying the response, the
 *  chosen chat id (`session_id`, resumable with `cursor-agent --resume <id>`), and token usage.
 *  Cursor doesn't report which model ran, so the card just labels it "Cursor". Pure. */
export function parseCursorOutput(raw: string): { sessionId?: string; result?: string; isError: boolean; meta: RunMeta } {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  try {
    // stream-json: the outcome is the last `result` event. A single JSON body (the older buffered
    // form, and what a crash may leave) still parses, so both shapes are handled.
    const lines = raw.split("\n").filter((l) => l.trim());
    const resultLine = [...lines].reverse().find((l) => {
      try { return (JSON.parse(l) as { type?: string }).type === "result"; } catch { return false; }
    });
    const j = JSON.parse((resultLine ?? raw).trim());
    return {
      sessionId: typeof j.session_id === "string" ? j.session_id : undefined,
      result: typeof j.result === "string" ? j.result : undefined,
      isError: Boolean(j.is_error),
      meta: {
        model: "Cursor", numTurns: 1, durationMs: num(j.duration_ms),
        inputTokens: num(j.usage?.inputTokens), outputTokens: num(j.usage?.outputTokens),
        cacheReadTokens: num(j.usage?.cacheReadTokens), cacheCreationTokens: num(j.usage?.cacheWriteTokens),
      },
    };
  } catch {
    return { isError: false, meta: { model: "Cursor" } }; // non-JSON (crash) — let the exit code decide
  }
}

/** Provider-specific argv. Kept pure so tests pin the native resume contracts. */
// The prompt is passed as a positional AFTER a `--` end-of-options marker in every form. Follow-up
// and launch prompts are user-authored and often start with `-` (a Markdown bullet). Without `--`,
// all three CLIs' arg parsers read that leading dash as an unknown option and the run dies before the
// agent ever sees the prompt — e.g. claude `error: unknown option '- gather children…'`. Reproduced
// and each `--` form verified against the real CLIs (see multiAgent.test's leading-dash case).
export function agentCommand(provider: AgentProvider, cwd: string, prompt: string, resume?: string, sessionId?: string, model?: string, permissionMode: PermissionMode = "ask", maxBudgetUsd?: number, allowedTools?: string[], scoped?: ScopedRules, mcp?: McpLockdown, yieldHook?: readonly string[]): string[] {
  // `model` is the card's pinned model (shared/models.ts) or the config default; unset → each CLI's own.
  const m = model ? ["--model", model] : [];
  if (provider === "codex") {
    return resume
      ? ["codex", "exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", ...m, resume, "--", prompt]
      : ["codex", "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", ...m, "-C", cwd, "--", prompt];
  }
  if (provider === "cursor") {
    // stream-json (not json) so the run's steps arrive AS THEY HAPPEN, the same reason claude uses
    // it. The final `result` event is the same object the buffered form emitted, so
    // parseCursorOutput still extracts the outcome.
    return ["cursor-agent", "-p", ...m, ...(resume ? ["--resume", resume] : []), "--output-format", "stream-json", "--force", "--trust", "--", prompt];
  }
  // stream-json (not json) so the run's steps arrive AS THEY HAPPEN — read incrementally in
  // readClaudeStream to feed the chat modal's live activity trail. --verbose is mandatory with
  // stream-json under -p. The final `result` event is the same object the old `json` form emitted,
  // so parseClaudeStreamOutput extracts the identical outcome/meta at exit.
  // --include-partial-messages adds `stream_event` lines carrying the reply's text as it is generated
  // (claudeDelta): the chat types it out live. They are never stored — the whole message still
  // arrives as its `assistant` event, which is the step.
  // The permission
  // mode is the repo's: `bypassPermissions` was unconditional, which is fine for your own repo and
  // much less so for a client's, so a repo now opts into it.
  // `maxBudgetUsd` is the repo's cost ceiling per run: the CLI stops issuing model requests once
  // the run's spend reaches it and reports a budget result, which the turn records as
  // `budget_reached` — the same stop reason Managed Agents uses for a session budget.
  // `scoped` (a "work" grant): dontAsk + the rules of scopedRules, never bypassPermissions.
  // `mcp` (server/mcp.ts): only Orca's MCP config, never the repo's `.mcp.json`, and the browser
  // servers' tools denied — a deny rule holds under bypassPermissions too.
  // `yieldHook` (shared/yield.ts): the PreToolUse / PostToolUse hook that stops the turn at a tool
  // call when a user message waits. It shares the ONE `--settings` value with a scoped run's rules.
  const deny = [...(permissionMode === "scoped" ? scoped?.deny ?? [] : []), ...(mcp?.deny ?? [])];
  const hooks = yieldHook?.length ? yieldHookSettings(yieldHook) : undefined;
  const perms = permissionMode === "scoped"
    ? ["--permission-mode", "dontAsk", "--settings", JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true }, ...hooks }),
      ...(scoped?.addDirs.length ? ["--add-dir", ...scoped.addDirs] : []),
      "--allowedTools", [...(scoped?.allow ?? []), ...(allowedTools ?? [])].join(",")]
    : ["--permission-mode", permissionMode === "bypass" ? "bypassPermissions" : "default", ...(allowedTools?.length ? ["--allowedTools", allowedTools.join(",")] : []),
      ...(hooks ? ["--settings", JSON.stringify(hooks)] : [])];
  return ["claude", "-p", ...perms, ...(deny.length ? ["--disallowedTools", deny.join(",")] : []), ...(mcp ? mcpArgs(mcp) : []), ...m, ...(maxBudgetUsd ? ["--max-budget-usd", String(maxBudgetUsd)] : []), ...(resume ? ["--resume", resume] : ["--session-id", sessionId ?? crypto.randomUUID()]), "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--", prompt];
}

/** Linux refuses ONE argv string over 128 KB (MAX_ARG_STRLEN) with `E2BIG: argument list too long`.
 * An orchestrator wake carrying a batch of worker reports passed it (2026-12-23), and each retry of
 * the wake failed the same way. A claude prompt over `ARGV_PROMPT_MAX` goes on stdin instead:
 * `claude -p` with no positional reads it there (checked with a 200 KB prompt that starts with `-`).
 * A small prompt keeps argv, so nothing else changes. */
// ponytail: claude only; codex (`exec -`) and cursor take worker prompts, far under the limit.
export const ARGV_PROMPT_MAX = 64 * 1024;
export function promptViaStdin(argv: string[]): { argv: string[]; stdin?: Uint8Array } {
  const prompt = argv.at(-1) ?? "";
  if (argv[0] !== "claude" || argv.at(-2) !== "--" || Buffer.byteLength(prompt) <= ARGV_PROMPT_MAX) return { argv };
  return { argv: argv.slice(0, -2), stdin: new TextEncoder().encode(prompt) };
}

// Launches between their call and their return, by key: a Stop pressed while a run is still
// starting (its prompt resolving, its turn being written) waits here, then stops the run it started.
const starting = new Map<string, Promise<void>>();

export async function launch(key: string, cwd: string, prompt: string, options: LaunchOptions = {}): Promise<LaunchReceipt> {
  let done!: () => void;
  const p = new Promise<void>((r) => { done = r; });
  starting.set(key, p);
  try {
    return await launchRun(key, cwd, prompt, options);
  } finally {
    if (starting.get(key) === p) starting.delete(key);
    done();
  }
}

async function launchRun(key: string, cwd: string, prompt: string, options: LaunchOptions): Promise<LaunchReceipt> {
  // A branch preview's bridge launches NOTHING — the last line of defence under every route and loop
  // guard: the 2026-10-15 stray (a preview bridge on a branch's stale code) launched the
  // orchestrator's wakes with a deleted bin/ on PATH.
  if (db.previewBridge()) throw new Error("this is a branch preview's bridge: it launches no agent runs");
  // Reject an overlap whether we remember the run in-process OR a durable lease from before a restart
  // says one is still live in this worktree.
  // A usage-limit retry IS the running turn (`options.limit`): its own run id does not block it.
  const chain = options.limit;
  const current = runs.get(key);
  if ((current?.status === "running" && !(chain && current.runId === chain.runId)) || lease.leased(key)) throw new Error("an agent is already running for this worktree");
  // The same guard for the SESSION: a resume while another live run is on that session would have
  // two processes appending to one transcript, and both end with the same reply.
  if (options.resume && lease.sessionBusy(options.resume)) throw new Error("an agent is already running on this session");
  const provider = options.provider ?? "claude";
  // Only Claude Code has the rules a scoped run needs; codex / cursor run with approvals bypassed.
  if (options.permissionMode === "scoped" && provider !== "claude") throw new Error(`a scoped run (an outside sender's "work" grant) needs a Claude model; ${provider} has no tool rules`);
  const sessionId = options.resume ?? (provider === "claude" ? crypto.randomUUID() : undefined);
  // Attachment references become files on THIS instance (server/attachments.ts): the message may
  // have been uploaded on another machine.
  const effectivePrompt = await resolvePrompt(!options.resume && (options.handoffFrom || options.history?.length)
    ? handoffPrompt(options.history ?? [], prompt, options.handoffFrom, provider)
    : prompt) + (options.check?.via === "github" && !chain ? `\n\n${CI_GATE_GUIDANCE}` : "") + secretEnvNote(options.secrets);
  // The values now, on THIS instance: a missing secret or another key fails the launch with its reason.
  const secretEnv = options.secrets?.length ? await secrets.envFor(options.secrets, `worker ${options.repo ?? ""}/${options.branch ?? ""}`, "orca send|spawn --secret") : {};
  const runId = chain?.runId ?? crypto.randomUUID();
  const startedAt = chain?.startedAt ?? Date.now(); // the TURN's start: a retry continues it
  const launchedAt = Date.now();
  const turnPrompt = chain?.prompt ?? prompt; // what the turn row holds: the first attempt's prompt
  // HEAD before the run, so "did it commit?" is a comparison, not a guess from the outcome text.
  const headBefore = chain ? chain.headBefore : options.check ? await headOf(cwd) : undefined;
  // Every run gets its own memory/CPU-limited scope when one is available (server/cgroup.ts) — so
  // THIS worker's runaway build or browser gets killed by the kernel alone, not the box. No-op on
  // darwin or an unprovisioned Linux box (no systemd-run, or no reachable user bus).
  // The unit names its owner (this bridge's state dir), so only this bridge's sweep may stop it.
  const scopeUnit = cgroup.runScopeUnit(runId);
  const memoryMaxGb = options.memoryMaxGb ?? cgroup.DEFAULT_MEMORY_MAX_GB;
  const cpuWeight = options.cpuWeight ?? cgroup.DEFAULT_CPU_WEIGHT;
  const linux = cgroup.linux();
  let scoped = cgroup.available();
  const scopedEnv = cgroup.runtimeEnv();
  // A user manager that SHOULD be there (lingering is on) but does not answer: report it and start
  // unscoped, never fail every run silently (the 2026-10-18 incident).
  if (linux && (scoped || cgroup.lingering())) {
    const manager = await cgroup.userManagerCheck({ ...process.env, ...scopedEnv });
    cgroup.noteUserManager(manager, { repo: options.repo, branch: options.branch });
    if (!manager.ok) scoped = false;
  }
  // Set on every launch: a user-manager restart drops the runtime property.
  const sliceMaxGb = cgroup.agentsSliceMaxGb();
  if (scoped && !(await cgroup.limitAgentsSlice(sliceMaxGb, { ...process.env, ...scopedEnv }))) {
    console.error(`orca: could not set ${cgroup.AGENTS_SLICE} MemoryMax=${sliceMaxGb}G`);
  }
  // The slices' `oom` counters before the run, so its exit can name the limit that killed it.
  const oomBefore = scoped ? cgroup.oomCounters() : {};
  const command = promptViaStdin(agentCommand(provider, cwd, effectivePrompt, options.resume, sessionId, options.model, options.permissionMode, options.maxBudgetUsd, options.allowedTools,
    options.permissionMode === "scoped" ? scopedRulesHere(cwd, options.scope) : undefined, mcpLockdown(cwd, options.mcpAllow),
    provider === "claude" ? yieldHookCommand(runId) : undefined));
  const proc = Bun.spawn(
    cgroup.scopedCommand(
      command.argv,
      // A positive OOM score scoped or not: the bridge's -500 must not pass to its agents.
      { available: scoped, memoryMaxGb, cpuWeight, unit: scopeUnit, slice: cgroup.AGENTS_SLICE, oomScoreAdj: linux ? cgroup.oomScoreAdj() : undefined },
    ),
    // ORCA_RUN_ID / ORCA_REPO / ORCA_BRANCH: `orca-run` (server/heavy.ts) ties its slot to this run.
    // HYDRA_QUIET=0: hydra names the login it picked on stderr (hydraLogin), for a usage-limit retry.
    { cwd, env: { ...agentEnv(githubEnv(cwd)), ...(scoped ? scopedEnv : {}), ...runIdentity(runId, options), ...(provider === "claude" ? { HYDRA_QUIET: "0" } : {}), ...options.env, ...secretEnv }, stdin: command.stdin ?? "ignore", stdout: "pipe", stderr: "pipe" },
  );
  // Why Orca stopped the run itself, if it did: no progress for `idleMs`, or the hard ceiling.
  let stop: RunStop | undefined;
  const stopRun = (s: RunStop) => { if (stop || proc.exitCode !== null) return; stop = s; proc.kill(); };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timeoutEndsAt = 0;
  const armTimeout = (ms: number) => { timeoutEndsAt = Date.now() + ms; timeout = setTimeout(() => stopRun({ kind: "ceiling", minutes: (options.timeoutMs ?? ms) / 60_000 }), ms); };
  if (options.timeoutMs) armTimeout(options.timeoutMs);
  // The hard ceiling counts the agent's work, not its wait on its own background task (a push
  // behind the pre-push gate, a build): there the turn is over and `backgroundWait` caps the wait.
  const bg = backgroundState();
  let leftAtPause: number | undefined; // the timeout's time left when the wait began; the clock is stopped
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let waitCapped = false;
  // The idle watch: every stream event is progress, and so is a heavy-queue job of this run (queued
  // or running) or a wait on the CLI's own background task (`backgroundWait` caps that).
  let lastProgressAt = launchedAt;
  const idleMs = options.idleMs;
  const idleTimer = idleMs ? setInterval(() => {
    const now = Date.now();
    const busy = runInHeavyQueue(runId) || backgroundWaiting(bg);
    if (busy) lastProgressAt = now;
    if (idleExpired({ now, lastProgressAt, idleMs, busy })) stopRun({ kind: "idle", minutes: idleMs / 60_000 });
  }, Math.min(idleWatch.everyMs, idleMs)) : undefined;
  const onStreamEvent = (event: unknown) => {
    lastProgressAt = Date.now();
    trackBackground(bg, event);
    const waiting = backgroundWaiting(bg);
    if (waiting && !waitTimer) {
      if (timeout) { clearTimeout(timeout); timeout = undefined; leftAtPause = timeoutEndsAt - Date.now(); }
      waitTimer = setTimeout(() => { waitCapped = true; proc.kill(); }, backgroundWait.ms);
    } else if (!waiting && waitTimer) {
      clearTimeout(waitTimer);
      waitTimer = undefined;
      // The next turn (the task's notification) gets what was left, never less than the floor.
      if (leftAtPause !== undefined && !stop) armTimeout(Math.max(leftAtPause, backgroundWait.floorMs));
      leftAtPause = undefined;
    }
  };
  runs.set(key, { status: "running", provider, runId, prompt: turnPrompt, sessionId, proc, startedAt, options });
  lease.acquire({ key, worktreePath: cwd, branch: options.branch, provider, runId, sessionId, pid: proc.pid, startedAt: launchedAt, timeoutMs: options.timeoutMs });
  // Record the turn NOW, not at exit: a run whose bridge dies then survives as an interrupted turn
  // instead of vanishing. Keyed by runId, so a fast follow-up can't clobber the previous turn.
  // Awaited, not fire-and-forget: "the turn exists before the run can produce output" is the whole
  // reason it is written at launch, and an async database must not quietly weaken it.
  // A usage-limit retry continues the turn its first attempt wrote.
  const started = chain ? Promise.resolve() : recordTurn(options, () => outbox.startTurn({
    repo: options.repo!, branch: options.branch!, runId, provider, instruction: options.instruction, prompt, sessionId, startedAt, source: options.source,
    ...(options.origin ? { origin: options.origin } : {}), ...(options.sender ? { sender: options.sender } : {}),
  }));
  await started;
  void (async () => {
    // Read stdout/stderr, but NEVER let the pipe decide when the turn is finalized. Killing the CLI
    // does not necessarily close its stdout — a grandchild (a shell's `sleep`, a spawned build) can
    // hold the write end open indefinitely, and waiting on EOF would leave the turn stuck `running`
    // forever with its work unrecorded. So: wait for the process to exit, then give the readers a
    // short grace to drain, then proceed with whatever landed (the holders expose partial output).
    const outHolder = { raw: "" };
    const errHolder = { raw: "" };
    const reads = Promise.all([
      provider === "codex" ? readCodexOutput(key, proc, outHolder, runId, { repo: options.repo, branch: options.branch }, onStreamEvent)
        : provider === "claude" ? readClaudeStream(runId, proc, outHolder, { repo: options.repo, branch: options.branch }, onStreamEvent)
        : readCursorOutput(proc, outHolder, runId, { repo: options.repo, branch: options.branch }, onStreamEvent),
      tailText(proc.stderr).then((t) => (errHolder.raw = t)),
    ]);
    const code = await proc.exited;
    // A heavy command of this run (bin/worker/orca-run) must not keep its slot past the run.
    heavy.slots().releaseRun(runId);
    await Promise.race([reads, new Promise((r) => setTimeout(r, DRAIN_GRACE_MS))]);
    const out = outHolder.raw;
    const login = hydraLogin(errHolder.raw);
    const err = withoutHydraLines(errHolder.raw); // the CLI's own error, never hydra's routing line
    if (timeout) clearTimeout(timeout);
    if (waitTimer) clearTimeout(waitTimer);
    if (idleTimer) clearInterval(idleTimer);
    // A superseded (re-run) or stopped run must not clobber the live `runs` entry — but its output is
    // still real work that happened, so it's parsed and its turn is still completed in the DB. This
    // is exactly the history the old in-memory map lost when a fast follow-up overwrote its key.
    const superseded = runs.get(key)?.proc !== proc;
    let result: string | undefined, isError = false, meta: RunMeta | undefined, resolvedSessionId = sessionId;
    let budgetReached = false;
    if (provider === "codex") {
      const parsed = parseCodexOutput(out);
      result = parsed.result;
      isError = parsed.isError;
      meta = parsed.meta;
      resolvedSessionId = parsed.sessionId ?? resolvedSessionId;
    } else if (provider === "cursor") {
      const parsed = parseCursorOutput(out);
      result = parsed.result;
      isError = parsed.isError;
      meta = parsed.meta;
      resolvedSessionId = parsed.sessionId ?? resolvedSessionId;
    } else {
      const parsed = parseClaudeStreamOutput(out);
      result = parsed.result;
      isError = parsed.isError;
      meta = parsed.meta;
      resolvedSessionId = parsed.sessionId ?? resolvedSessionId;
      budgetReached = /budget/i.test(parsed.subtype ?? ""); // the CLI's result subtype for --max-budget-usd
    }
    transcript.forget(runId); // run finished — the transcript file stays; it IS the history now
    const finishedAt = Date.now();
    if (meta) meta.durationMs ??= finishedAt - startedAt;
    const structured = result ? parseAgentOutcome(result) : undefined;
    // A yield (the hook stopped the turn for a user message) is a stop: the work stands, the session
    // stays resumable, and the queue below starts the next run with that message.
    const yielded = yieldedRuns.delete(runId) && !stoppedRuns.has(runId);
    const wasStopped = stoppedRuns.delete(runId) || yielded;
    if (yielded) result = `${result ? `${result}\n\n` : ""}> Orca: ${YIELD_NOTE}.`;
    // Background tasks still running as the run ended: the wait cap stopped it, or the CLI exited
    // with them. Not after a stop, the idle watch or the hard ceiling — those end the run on purpose.
    // The session is resumed with their output, once: a resumed run that ends the same way is a failure.
    const leftBehind = !wasStopped && !stop && bg.turnEnded ? await unfinishedTasks(bg) : [];
    const resumeTasks = leftBehind.length > 0 && Boolean(options.repo && options.branch) && options.queue !== false
      && primary.held() && !isBackgroundResume(options.instruction);
    const capFailed = waitCapped && !resumeTasks;
    const ok = (code === 0 || waitCapped) && !isError && !capFailed;
    const waitMinutes = Math.round(backgroundWait.ms / 60_000);
    // 137 is plain SIGKILL from anything; ask the scope itself (its Result, read while it still has
    // one — see cgroup.wasOomKilled) and the slices' `oom` counters (cgroup.oomCause) rather than
    // assume, so a run you stopped or that died some other way at 137 isn't mislabelled.
    const scopeOom = scoped && !wasStopped && await cgroup.wasOomKilled(scopeUnit, { ...process.env, ...scopedEnv });
    const oomCause = scoped && !wasStopped
      ? cgroup.oomCause({ scopeOom, before: oomBefore, after: cgroup.oomCounters(), memoryMaxGb, agentsSliceMaxGb: sliceMaxGb })
      : undefined;
    const oomKilled = !ok && !wasStopped && code === 137 && oomCause !== undefined;
    if (oomKilled || (scopeOom && oomCause)) noteOomKill(); // the instance card's Memory chart marks it at the next sample
    // The agent is gone, but a dev server or build it left in the background keeps its scope alive
    // (17:55 on 2026-10-19: a finished worker's nest, vite and backend held 1.7 GB for 14 minutes).
    // After the OOM read above, which needs the scope: stop it, and every process in it.
    if (scoped) await stopRunScope(runId, { ...process.env, ...scopedEnv });
    // The login hit its usage limit: start the SAME turn again on another login, or hold it until a
    // reset. Nothing below runs for this attempt: no finish write, no queue, no run-finished hook.
    const limitHit = provider === "claude" && !ok && !wasStopped && !stop && !oomKilled && !superseded ? usageLimitHit(out) : undefined;
    if (limitHit && await continueAfterLimit({
      key, cwd, options, provider, runId, startedAt, prompt: turnPrompt, headBefore, sessionId: resolvedSessionId, login, hit: limitHit,
      current: () => runs.get(key)?.proc === proc && !stoppedRuns.has(runId), attemptMs: finishedAt - launchedAt,
    })) return;
    if (leftBehind.length) {
      const names = leftBehind.map((t) => `\`${(t.command ?? t.description ?? t.id).slice(0, 120)}\``).join(", ");
      const why = waitCapped ? `still ran ${waitMinutes} minutes after the turn ended, and Orca stopped ${leftBehind.length === 1 ? "it" : "them"}` : "did not finish before the run ended";
      result = `${result ?? ""}\n\n> Orca: background task${leftBehind.length === 1 ? "" : "s"} ${names} ${why}. ${resumeTasks ? "Orca resumes the session with the output." : "Run it again in the foreground."}`.trimStart();
    }
    // Orca's own stop is named, never a bare "exit 143": the label leads the error and the reply.
    const stopLabel = stop ? runStopLabel(stop) : undefined;
    if (stopLabel && !wasStopped && !ok && result) result = `${result}\n\n> Orca: ${stopLabel}. The work so far stands in the worktree.`;
    const rawError = capFailed
      ? `background task still ran ${waitMinutes} minutes after the turn ended: ${(leftBehind[0]?.command ?? leftBehind[0]?.description ?? "").slice(0, 200)}`
      : stopLabel ? `${stopLabel} (exit ${code}). The work so far stands in the worktree.`
      : (err.trim() || result || `exit ${code}`).slice(0, 300);
    // A process of THIS run was OOM-killed (its scope says so) but the agent went on, or failed some
    // other way: a build, or a git push hook. Name it, so a push that never happened is not silent.
    const error = ok ? undefined : oomKilled ? oomCause : scopeOom && oomCause ? `${oomCause}: ${rawError}`.slice(0, 300) : rawError;
    if (ok && scopeOom && oomCause) {
      result = `${result ?? ""}\n\n> Orca: a process of this run was killed — ${oomCause}. A build or a git push hook may not have finished; check that the push happened.`;
    }
    const common = { provider, runId, prompt: turnPrompt, sessionId: resolvedSessionId, result, structured, meta, startedAt, finishedAt };
    const stopReason: StopReason = wasStopped ? "interrupted" : budgetReached ? "budget_reached" : ok ? "end_turn" : "error";
    await started; // finish can never overtake start, however fast the run was
    recordTurn(options, () => outbox.finishTurn(runId, {
      // A run you stopped is not a failure: whatever it completed stands, and the session id below
      // keeps it resumable, so a follow-up redirects it rather than starting over.
      status: wasStopped ? "stopped" : ok ? "done" : "error",
      stopReason,
      // A failed run still has something worth keeping — the error is the turn's outcome.
      response: wasStopped ? (result ?? "Stopped. The work so far stands; reply to redirect.") : (result ?? error),
      structured, sessionId: resolvedSessionId, finishedAt,
      // Everything needed to write the turn from scratch if its start write was lost.
      identity: { repo: options.repo!, branch: options.branch!, provider, instruction: options.instruction, prompt: turnPrompt, startedAt, source: options.source },
    }));
    if (superseded) return;
    lease.release(key, runId); // this run is done — free the worktree (no-op if a re-run already took the lease)
    ledger.record({
      kind: "run", provider, action: options.action, mode: runMode(options),
      status: ok ? "done" : "error", durationMs: meta?.durationMs ?? finishedAt - startedAt,
      inputTokens: meta?.inputTokens, outputTokens: meta?.outputTokens,
      cacheReadTokens: meta?.cacheReadTokens, cacheCreationTokens: meta?.cacheCreationTokens,
      evidenceChars: options.evidenceChars, costUsd: meta?.costUsd,
      errorKind: ok ? undefined : limitHit ? "usage-limit" : oomKilled ? "oom" : capFailed ? "background-wait" : budgetReached ? "budget" : stop?.kind === "idle" ? "idle" : stop ? "timeout" : code !== 0 ? "nonzero-exit" : "agent-error",
      repo: options.repo,
    });
    // The verification gate: a run that committed gets the repo's check command run over it, and
    // the result lands on the turn as evidence. Only a successful run is checked — a failed one has
    // its own error, and a stopped one is mid-work by definition.
    let check: TurnCheck | undefined;
    let ciPending: { sha: string } | undefined;
    const headAfter = ok && options.check && headBefore !== undefined ? await headOf(cwd) : undefined;
    // GitHub CI is the gate: nothing runs on the box. The verdict for this head comes later.
    if (headAfter && headAfter !== headBefore && options.check?.via === "github") ciPending = { sha: headAfter };
    else if (ok && options.check && headBefore !== undefined && headAfter !== headBefore) {
      check = await runCheck(cwd, options.check.command, { repo: options.repo, branch: options.branch });
      // Awaited (the run is over; this only delays the status flip by one round trip), so a run that
      // reads as finished has its verdict on the turn — a reader that polls "finished, then fetch"
      // otherwise sees the check missing when the pool is busy (the notification writes below).
      await recordTurn(options, () => outbox.setCheck(runId, check!, options));
      if (!check.ok && options.check.autofix && primary.held() && options.repo && options.branch && !isAutofix(options.instruction)) {
        // Queued rather than launched: the same path a typed follow-up takes, so it inherits the
        // session, profile routing, and the run lease. dispatchQueued below sends it. `replace`: a
        // second autofix still queued replaces the first (Orca's own nudge, one in a queue).
        await db.queueMessage({
          repo: options.repo, branch: options.branch, worktreePath: cwd, provider,
          instruction: autofixInstruction(check), attachments: [],
        }, { replace: true }).catch(db.logUnlessDown("orca: autofix queue failed"));
      }
    }
    if (resumeTasks) {
      // Queued, like the autofix: the queued launch takes the handover ladder onto the SAME session.
      await db.queueMessage({
        repo: options.repo!, branch: options.branch!, worktreePath: cwd, provider,
        instruction: backgroundResumeInstruction(leftBehind, waitCapped ? "cap" : "exit", waitMinutes), attachments: [],
      }, { replace: true }).catch(db.logUnlessDown("orca: background resume queue failed"));
    }
    const handled = afterRunStarted();
    runs.set(key, ok || yielded
      ? { status: "done", ...common, check }
      : { status: "error", ...common, error });
    // An instruction typed while this run was in flight goes now. Fire-and-forget and after the run
    // is marked finished, so the queued launch sees a free worktree.
    // Awaited now (it was fire-and-forget) only so the hook below can say whether the branch went
    // straight into another run; nothing else waits on this function.
    const continued = options.repo && options.branch && options.queue !== false
      ? await dispatchQueued(options.repo, options.branch, options) : false;
    try {
      await runFinished?.({
        key, cwd, runId, options, status: wasStopped ? "stopped" : ok ? "done" : "error",
        sessionId: resolvedSessionId, result: result ?? error, structured, check, meta, continued, ...(ciPending ? { ciPending } : {}), ...(yielded ? { yielded } : {}),
        exit: { code, timedOut: stop !== undefined, budgetReached, stderr: err.trim().slice(-300), ...(stop && !wasStopped ? { stop } : {}), ...(limitHit ? { usageLimit: true } : {}) },
      });
    } catch (e) {
      db.logUnlessDown("orca: run-finished hook failed")(e); // a listener must never break the run it heard about
    }
    handled();
  })();
  return { status: "running", provider, runId, sessionId };
}

// Turns held after a usage limit, until the earliest reset: the timer starts the turn again; a Stop
// clears it and finishes the turn. In memory: a bridge restart ends a held worker turn as
// interrupted (boot reconcile); the orchestrator's `recover` queues its wake's messages again.
/** The shortest hold (`limitPlan`); mutable so a test need not wait a minute. */
export const limitWait = { minMs: LIMIT_MIN_HOLD_MS };
const limitHolds = new Map<string, { runId: string; timer: ReturnType<typeof setTimeout>; stopped: () => Promise<void> }>();

/** The line a held turn shows, while it is held. */
export const heldNote = (key: string): string | undefined => limitHolds.has(key) ? runs.get(key)?.note : undefined;

/** The short line in the chat, as a step of the turn (the chat draws it under `working…`). */
async function noteStep(runId: string, options: LaunchOptions, text: string): Promise<void> {
  const written = await transcript.append(runId, [{ at: Date.now(), kind: "text", text: `> Orca: ${text}.` }]).catch(() => []);
  transcript.forget(runId); // the next attempt reads its sequence from the database
  if (written.length && options.repo && options.branch) bus.publish({ kind: "step", runId, repo: options.repo, branch: options.branch, steps: written });
}

/** After a Claude run hit its login's usage limit: ask hydra (read only) which login its next launch
 *  takes, then start the SAME turn again on it with `--resume`, or hold the turn until the earliest
 *  reset (`limitPlan`). Returns false when the turn must fail as before (the hold cap, a Stop). */
async function continueAfterLimit(c: {
  key: string; cwd: string; options: LaunchOptions; provider: AgentProvider; runId: string; startedAt: number; prompt: string;
  headBefore?: string; sessionId?: string; login?: string; hit: UsageLimitHit; current: () => boolean; attemptMs: number;
}): Promise<boolean> {
  const { key, cwd, options, runId } = c;
  const prev = options.limit;
  const failed = c.login ?? prev?.expected ?? "claude"; // "claude": no hydra, the one login
  const tried: LimitTried[] = [...(prev?.tried ?? []).filter((t) => t.name !== failed), { name: failed, ...(c.hit.resetsAt ? { resetsAt: c.hit.resetsAt } : {}) }];
  const reading = await usage.limitReading(c.login ?? prev?.expected, options.model);
  const holds = prev?.holds ?? 0;
  const plan = limitPlan({ tried, pick: reading.pick, logins: reading.logins, holds, now: Date.now(), minHoldMs: limitWait.minMs });
  if (plan.kind === "fail" || !c.sessionId || !c.current()) return false;
  const line = plan.kind === "retry" ? limitRetryLine(c.login ?? prev?.expected, plan.login) : limitHeldLine(plan.until);
  console.log(`orca: ${c.hit.message} (run ${runId}${c.login ? `, login ${c.login}` : ""}) — ${line}`);
  lease.release(key, runId); // the next attempt takes the lease again; a hold has no process
  // The next attempt's scope has the same name (the run id): a unit left failed must not block it.
  if (cgroup.available()) {
    await runCmd(["systemctl", "--user", "reset-failed", `${cgroup.runScopeUnit(runId)}.scope`], { env: { ...process.env, ...cgroup.runtimeEnv() }, allowFail: true, timeoutMs: 10_000 }).catch(() => undefined);
  }
  ledger.record({
    kind: "run", provider: c.provider, action: options.action, mode: runMode(options), status: "error",
    durationMs: c.attemptMs, errorKind: "usage-limit", repo: options.repo,
  });
  const next: LimitChain = {
    runId, startedAt: c.startedAt, prompt: c.prompt, headBefore: c.headBefore,
    // After a hold the resets have passed: every login may be tried again.
    tried: plan.kind === "hold" ? [] : tried,
    holds: holds + (plan.kind === "hold" ? 1 : 0),
    ...(plan.kind === "retry" ? { expected: plan.login } : {}),
  };
  const sessionId = c.sessionId;
  const opts: LaunchOptions = { ...options, resume: c.sessionId, history: undefined, handoffFrom: undefined, limit: next };
  // Still "running": a send queues behind the turn, and no other run takes the worktree.
  runs.set(key, { status: "running", provider: c.provider, runId, prompt: c.prompt, sessionId, startedAt: c.startedAt, options: opts, note: line });
  await noteStep(runId, options, line);
  const identity = { repo: options.repo!, branch: options.branch!, provider: c.provider, instruction: options.instruction, prompt: c.prompt, startedAt: c.startedAt, source: options.source };
  const start = () => launch(key, cwd, LIMIT_CONTINUE_PROMPT, opts).catch(async (e) => {
    // The retry could not start: the turn fails here, as the run it continues did.
    const message = `${c.hit.message} — Orca could not start the turn again: ${e instanceof Error ? e.message : e}`;
    if (runs.get(key)?.runId === runId && !runs.get(key)?.proc) runs.set(key, { status: "error", provider: c.provider, runId, prompt: c.prompt, sessionId, startedAt: c.startedAt, finishedAt: Date.now(), error: message });
    await recordTurn(options, () => outbox.finishTurn(runId, { status: "error", stopReason: "error", response: message, sessionId, finishedAt: Date.now(), identity }));
    if (options.repo && options.branch && options.queue !== false) await dispatchQueued(options.repo, options.branch, options).catch(() => false);
    await runFinished?.({
      key, cwd, runId, options, status: "error", sessionId, result: message, continued: false,
      exit: { code: 1, timedOut: false, budgetReached: false, stderr: message.slice(-300), usageLimit: true },
    }).catch(db.logUnlessDown("orca: run-finished hook failed"));
  });
  if (plan.kind === "retry") { void start(); return true; }
  const timer = setTimeout(() => { limitHolds.delete(key); void start(); }, Math.max(0, plan.until - Date.now()));
  limitHolds.set(key, {
    runId, timer,
    // Stop during a hold: the turn ends as a stopped turn, resumable like any other.
    stopped: async () => {
      stoppedRuns.delete(runId);
      await recordTurn(options, () => outbox.finishTurn(runId, {
        status: "stopped", stopReason: "interrupted", response: `Stopped while the turn waited for a usage limit reset (${c.hit.message}). Reply to continue.`,
        sessionId, finishedAt: Date.now(), identity,
      }));
    },
  });
  return true;
}

/** The worktree's HEAD, or undefined when it isn't a git checkout. */
async function headOf(cwd: string): Promise<string | undefined> {
  try { return (await run(["git", "rev-parse", "HEAD"], cwd)).trim(); } catch { return undefined; }
}

/** Feature/fix run inside a worktree — keyed by the worktree path. */
export const runAgent = (worktreePath: string, prompt: string, options?: LaunchOptions): Promise<LaunchReceipt> => launch(worktreePath, worktreePath, prompt, options);

export const isRunning = (key: string): boolean => runs.get(key)?.status === "running" || lease.leased(key);
/** When the run on this key started: its in-memory run, else an adopted lease's. Undefined when idle. */
export const runStartedAt = (key: string): number | undefined => {
  const run = runs.get(key);
  if (run?.status === "running") return run.startedAt;
  return lease.leased(key) ? lease.current(key)?.startedAt : undefined;
};

/** A provider-isolated one-shot: never falls through to a different provider. */
export function oneShotCommand(provider: AgentProvider, cwd: string, prompt: string, purpose: "title" | "description"): string[] {
  if (provider === "claude") {
    return ["claude", "-p", prompt, "--model", purpose === "title" ? "haiku" : "sonnet", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json"];
  }
  if (provider === "codex") return ["codex", "exec", "--json", "--ephemeral", "--ignore-rules", "--sandbox", "read-only", "-C", cwd, prompt];
  return ["cursor-agent", "-p", prompt, "--output-format", "json", "--mode", "ask", "--trust"];
}

/** Read-only argv for asking the implementation agent's native session to author its PR body. */
export function prDescriptionCommand(provider: AgentProvider, cwd: string, prompt: string, resume: string): string[] {
  if (provider === "claude") {
    // Pin sonnet like the one-shot fallback: resuming otherwise inherits the implementation model
    // (opus), and writing a PR body from an already-loaded session doesn't need it — it's ~half the
    // wall clock of a Promote.
    return ["claude", "-p", prompt, "--resume", resume, "--model", "sonnet", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--output-format", "json"];
  }
  if (provider === "codex") {
    return ["codex", "exec", "resume", "--json", "-c", 'sandbox_mode="read-only"', resume, prompt];
  }
  return ["cursor-agent", "-p", prompt, "--resume", resume, "--output-format", "json", "--mode", "ask", "--trust"];
}

async function commandOutput(provider: AgentProvider, args: string[], cwd: string, purpose: "title" | "description"): Promise<string> {
  // A resumed session can run shell: the agent's env, never Orca's secrets.
  const { stdout: out, stderr: err, code } = await runCmd(args, { cwd, env: { PATH: agentEnv().PATH }, timeoutMs: 2 * 60_000, allowFail: true });
  if (code !== 0) throw new Error(err.trim() || `${provider} ${purpose} failed`);
  if (provider === "claude") return String(JSON.parse(out.trim()).result ?? "");
  if (provider === "codex") {
    const parsed = parseCodexOutput(out);
    if (parsed.isError) throw new Error(`${provider} ${purpose} failed`);
    return parsed.result ?? "";
  }
  const parsed = parseCursorOutput(out);
  if (parsed.isError) throw new Error(`${provider} ${purpose} failed`);
  return parsed.result ?? "";
}

async function oneShot(provider: AgentProvider, prompt: string, purpose: "title" | "description"): Promise<string> {
  // The prompt is self-contained. Running outside the repo avoids loading project instructions and
  // prevents the helper conversation from replacing the worktree's resumable session.
  const cwd = tmpdir();
  const args = oneShotCommand(provider, cwd, prompt, purpose);
  return commandOutput(provider, args, cwd, purpose);
}

/** Quick selected-provider summary of a prompt into a 2–5 word title. Asks for JSON, validates it, and
 *  refetches once if the reply doesn't parse to a valid title; null after that (caller falls back
 *  to titleFromPrompt). */
export function summarize(provider: AgentProvider, prompt: string): Promise<string | null> {
  const ask = () => oneShot(provider, `Respond with ONLY minified JSON: {"title":"<a 2-5 word Title Case name for this task>"}. No other text.\n\n${prompt}`, "title");
  return retryTitle(ask, 2); // validate + refetch once on a bad reply
}

/** Ask the implementation agent's native session for the PR body. Without a resumable session,
 *  use an isolated same-provider call with the self-contained prompt. */
export async function describePr(provider: AgentProvider, prompt: string, options?: { cwd?: string; resume?: string }): Promise<string | null> {
  try {
    const body = (options?.resume
      ? await commandOutput(provider, prDescriptionCommand(provider, options.cwd ?? tmpdir(), prompt, options.resume), options.cwd ?? tmpdir(), "description")
      : await oneShot(provider, prompt, "description")).trim();
    return body || null;
  } catch {
    return null;
  }
}

// Runs you stopped deliberately. The exit handler reads this so an interrupted run is recorded as
// `stopped` rather than `error` — the work it already did stands, and its session stays resumable.
const stoppedRuns = new Set<string>();

// Set by index.ts, which owns the config a queued launch needs (model, permission mode, timeout).
// A module-level hook rather than an import, so agent.ts keeps knowing nothing about config or HTTP.
let queuedLauncher: ((message: db.QueuedMessage) => Promise<void>) | undefined;
export function onQueuedMessage(fn: (message: db.QueuedMessage) => Promise<void>): void {
  queuedLauncher = fn;
}

// Set by index.ts: the orchestrator's wake loop listens here. A hook for the same reason as the
// queued launcher — agent.ts knows nothing about who cares that a run ended.
let runFinished: ((run: RunFinished) => Promise<unknown>) | undefined;
export function onRunFinished(fn: ((run: RunFinished) => Promise<unknown>) | undefined): void {
  runFinished = fn;
}

/** Send the next instruction queued for a branch, if any. Claimed in one statement, so a restart
 *  racing itself — or a second instance — cannot dispatch the same message twice. Resolves true
 *  when it launched one. */
async function dispatchQueued(repo: string, branch: string, options: LaunchOptions): Promise<boolean> {
  if (!queuedLauncher) return false;
  let next: db.QueuedMessage | undefined;
  try {
    next = await claimNext(repo, branch);
    if (!next) return false;
    await queuedLauncher(next);
    return true;
  } catch (e) {
    // Never let a queued send break the run that just finished. A message whose launch failed goes
    // back on the queue: it stayed claimed once, and the message was lost (the next send went
    // without it). Nothing retries it in a loop; the next run's end or send picks it up.
    if (next) await db.releaseQueuedMessage(next.id).catch(db.logUnlessDown("orca: queued message release failed"));
    db.logUnlessDown("orca: queued message dispatch failed")(e);
    return false;
  }
}

/** Claim the next message for a worker's branch: the oldest USER message first (shared/yield.ts
 *  `humanFirstIndex`), else the oldest. db.claimQueuedMessage takes only the head, so to reach a user
 *  message behind automated ones this claims in queue order up to it and puts the others back
 *  (db.releaseQueuedMessage): they keep their place and go next. */
async function claimNext(repo: string, branch: string): Promise<db.QueuedMessage | undefined> {
  const queue = await db.queuedMessages(repo, branch);
  const first = humanFirstIndex(queue, (m) => isHumanQueued(m, false));
  if (first <= 0) return db.claimQueuedMessage(repo, branch);
  // Another claimer took the user message meanwhile: send the head as before.
  return claimAt(repo, branch, queue[first]!.id, first, true);
}

/** Claim the queued message `target` (at `index` in the queue as read): claim in queue order up to it
 *  and put the others back (db.releaseQueuedMessage), so they keep their place. `orHead`: if another
 *  claimer took `target` meanwhile, keep the head instead (else nothing is kept). */
async function claimAt(repo: string, branch: string, target: number, index: number, orHead: boolean): Promise<db.QueuedMessage | undefined> {
  const claimed: db.QueuedMessage[] = [];
  let pick: db.QueuedMessage | undefined;
  try {
    for (let i = 0; i <= index; i++) {
      const m = await db.claimQueuedMessage(repo, branch);
      if (!m) break;
      claimed.push(m);
      if (m.id === target) break;
    }
    pick = claimed.find((m) => m.id === target) ?? (orHead ? claimed[0] : undefined);
    return pick;
  } finally {
    // Every other row goes back, a failed claim too: a passed message is never lost.
    for (const m of claimed) if (m !== pick) await db.releaseQueuedMessage(m.id).catch(db.logUnlessDown("orca: queued message release failed"));
  }
}

/** The argv of a Claude run's yield hook (bin/orca-yield-hook): this bridge's bun, on loopback (always
 *  bound), with the run id, so nothing in the agent's env can point it elsewhere. */
export const YIELD_HOOK = new URL("../bin/orca-yield-hook", import.meta.url).pathname;
export const yieldHookCommand = (runId: string): string[] => [process.execPath, YIELD_HOOK, `http://127.0.0.1:${API_PORT}`, runId];

// Runs the yield hook was told to stop. The exit handler reads this, as it reads stoppedRuns.
const yieldedRuns = new Set<string>();

/** `POST /api/agent/yield` (the hook): does a USER message wait for this run? `mode` (shared/yield.ts
 *  `userMessageMode`):
 *  - `steer`: on PostToolUse, claim the message (so no later run takes it), record it as a `message`
 *    step of the turn (the chat draws it there) and answer it as the hook's `additionalContext`. The
 *    turn goes on. A PreToolUse, a message the turn cannot take (`steerableIndex`) or a lost claim
 *    answers `{}`, and the message waits as before.
 *  - `stop`: mark the run as yielded and answer the hook output that stops the turn.
 *  No (or `off`, an unknown run, or the database down) answers `{}`, and the tool goes ahead. */
export async function yieldCheck(runId: string, event: string, mode: UserMessageMode = "steer"): Promise<Record<string, unknown>> {
  if (mode === "off") return {};
  const r = [...runs.values()].find((x) => x.runId === runId && x.status === "running");
  const repo = r?.options?.repo, branch = r?.options?.branch;
  if (!r || !repo || !branch) return {};
  if (yieldedRuns.has(runId)) return yieldHookOutput(event, true); // a later tool call of the same turn
  const run = { action: r.options?.action, queue: r.options?.queue, toAgent: repo === AGENTS_REPO };
  if (mode === "steer") return event === "PostToolUse" ? steer(runId, repo, branch, run) : {};
  const queue = await db.queuedMessages(repo, branch).catch(() => []);
  if (!shouldYield(run, queue)) return {};
  yieldedRuns.add(runId);
  return yieldHookOutput(event, true);
}

/** Steer the oldest user message the run can take into it (yieldCheck). */
async function steer(runId: string, repo: string, branch: string, run: Parameters<typeof steerableIndex>[0]): Promise<Record<string, unknown>> {
  try {
    const queue = await db.queuedMessages(repo, branch);
    const at = steerableIndex(run, queue);
    if (at < 0) return {};
    const m = await claimAt(repo, branch, queue[at]!.id, at, false);
    if (!m) return {}; // another claimer took it: it runs there
    const written = await transcript.append(runId, [steerStep(m.instruction, m.id)]);
    if (written.length) bus.publish({ kind: "step", runId, repo, branch, steps: written });
    return steerHookOutput(m.instruction, m.id);
  } catch (e) {
    db.logUnlessDown("orca: steer failed")(e);
    return {};
  }
}

/** Send what is queued for an IDLE branch, oldest first. A direct send onto a worktree with older
 *  messages still queued calls this after it queues its own, so the older ones go first. */
export async function drainQueue(key: string, repo: string, branch: string): Promise<boolean> {
  if (isRunning(key)) return false; // the run in flight sends the queue when it ends
  return dispatchQueued(repo, branch, {});
}

// How long Stop waits for the stopped process to exit before it sends the queue: the next run
// resumes the SAME session, and two processes on one session both write to its transcript.
export const stopGrace = { ms: 5_000 }; // mutable so a test needn't wait five seconds

// How often an adopted run's lease is checked for its process having exited.
export const adoptPoll = { ms: 5_000 }; // mutable so a test needn't wait five seconds

/** Runs that outlived the previous bridge. Their processes are fine — only the bridge's view of them
 *  died: the stdout reader, and the exit handler that records the result, wakes the orchestrator and
 *  sends what was queued. So a restart used to turn a finishing run into a card stuck on "running"
 *  and an orchestrator never told. Adopt each live lease instead: show it running, and when its
 *  process exits, finish its turn from the provider's own session file (`recover`) and run the same
 *  after-run path a watched run gets — minus the check gate, which needs the HEAD it started from.
 *  `skip` keeps the named agents' own wakes out of this; orchestrator.recover handles those. */
export function adoptLeases(
  recover: (runId: string, sessionId?: string, worktreePath?: string) => Promise<{ response?: string; structured?: AgentOutcome } | undefined>,
  skip?: string | string[],
): number {
  if (!primary.held()) return 0; // only the instance's primary finishes another bridge's runs
  const skipped = new Set(Array.isArray(skip) ? skip : skip ? [skip] : []);
  const adopted = lease.live().filter((l) => !skipped.has(l.key) && !runs.has(l.key));
  for (const l of adopted) {
    runs.set(l.key, { status: "running", provider: l.provider, runId: l.runId, sessionId: l.sessionId, startedAt: l.startedAt });
    const poll = setInterval(() => {
      if (lease.leased(l.key) && lease.current(l.key)?.runId === l.runId) return; // still going
      clearInterval(poll);
      void finishAdopted(l, recover).catch(db.logUnlessDown("orca: adopted run could not be finished"));
    }, adoptPoll.ms);
    poll.unref();
  }
  return adopted.length;
}

/** Stop a finished run's scope (`orca-run-<owner>-<runId>.scope`, or the untagged
 *  `orca-run-<runId>.scope` of a run adopted from older code): every process still in it is killed.
 *  A scope that is already gone is fine. Bounded, and never throws: the run is recorded either way. */
export async function stopRunScope(runId: string, env: Record<string, string | undefined>): Promise<void> {
  await Promise.all([cgroup.runScopeUnit(runId), `orca-run-${runId}`].map((unit) =>
    runCmd(["systemctl", "--user", "stop", `${unit}.scope`], { env, allowFail: true, timeoutMs: 10_000 }).catch(() => undefined)));
}

async function finishAdopted(l: lease.Lease, recover: Parameters<typeof adoptLeases>[0]): Promise<void> {
  if (runs.get(l.key)?.runId !== l.runId) return; // a new run took the key meanwhile
  // The journal knows the owner when the turn never reached the database (it was down at launch).
  const owner = await db.turnOwner(l.runId).catch(() => undefined) ?? outbox.owner(l.runId);
  const found = await recover(l.runId, l.sessionId, l.worktreePath).catch(() => undefined);
  const finishedAt = Date.now();
  const ok = Boolean(found?.response);
  const result = found?.response ?? "The bridge restarted during this run, and its result could not be recovered from the provider's session.";
  const status: db.TurnStatus = ok ? "done" : "error";
  if (owner) {
    const pending = outbox.finishTurn(l.runId, { status, response: result, structured: found?.structured, stopReason: ok ? "end_turn" : "error", sessionId: l.sessionId, finishedAt })
      .catch((e) => console.error("orca: chat history write failed", e));
    historyWrites.add(pending);
    void pending.finally(() => historyWrites.delete(pending));
    await pending;
  }
  lease.release(l.key, l.runId);
  if (cgroup.available()) await stopRunScope(l.runId, { ...process.env, ...cgroup.runtimeEnv() }); // what it left behind
  const handled = afterRunStarted();
  try {
    runs.set(l.key, { status, provider: l.provider, runId: l.runId, sessionId: l.sessionId, result, structured: found?.structured, startedAt: l.startedAt, finishedAt, error: ok ? undefined : result });
    if (!owner) return;
    const options: LaunchOptions = { repo: owner.repo, branch: owner.branch, provider: l.provider };
    const continued = await dispatchQueued(owner.repo, owner.branch, options);
    try {
      await runFinished?.({
        key: l.key, cwd: l.worktreePath, runId: l.runId, options, status, sessionId: l.sessionId, result, structured: found?.structured, continued,
        exit: { code: ok ? 0 : 1, timedOut: false, budgetReached: false, stderr: "" },
      });
    } catch (e) {
      db.logUnlessDown("orca: run-finished hook failed")(e);
    }
  } finally {
    handled();
  }
}

/** Forget finished runs whose worktree is gone. A finished entry is kept per worktree (the board
 *  reads its status, result and prompt), but a reaped worktree's entry was never removed, so the map
 *  grew with every worktree the bridge ever ran in. Hourly, from the reaper in index.ts. */
export function pruneRuns(exists: (path: string) => boolean = existsSync): number {
  let n = 0;
  for (const [key, r] of runs) {
    if (r.status !== "running" && !starting.has(key) && !exists(key)) { runs.delete(key); n++; }
  }
  return n;
}

/** How many runs the bridge holds in memory (/api/health's bridge memory). */
export const runCount = (): number => runs.size;

/** Kill and forget a run (e.g. on discard, or Stop from the chat). Returns the runId it stopped, if
 *  any, so a caller can report what it interrupted. */
export function stop(key: string): string | undefined {
  const r = runs.get(key);
  if (r?.runId && r.status === "running") stoppedRuns.add(r.runId);
  const held = limitHolds.get(key); // a turn held for a usage limit has no process: end it here
  if (held) { clearTimeout(held.timer); limitHolds.delete(key); void held.stopped(); }
  try { r?.proc?.kill(); } catch { /* already gone */ }
  // A run adopted after a restart has no handle: its lease names the process. Without this, Stop
  // left it running and the next run resumed a session it was still writing to.
  const leased = !r?.proc ? lease.current(key) : undefined;
  if (leased && (!r?.runId || leased.runId === r.runId) && lease.leased(key)) {
    try { process.kill(leased.pid); } catch { /* already gone */ }
  }
  runs.delete(key);
  lease.release(key); // discard/stop frees the worktree even if the run was recovered from a lease
  return r?.runId;
}

/** Stop from the chat: stop the run, then send the next queued message at once, as a finished run
 *  does. A stopped run's own exit never sends the queue (it reads as superseded), so without this
 *  the queue waited for the next message you typed. A Stop pressed while the run is still starting
 *  waits for it to exist, then stops it. `queue: false` is for a caller with its own queue (the
 *  orchestrator). Discard uses `stop`, which sends nothing. */
export async function interrupt(key: string, opts: { queue?: boolean } = {}): Promise<string | undefined> {
  await starting.get(key);
  const r = runs.get(key);
  const runId = stop(key);
  if (!runId || opts.queue === false || r?.options?.queue === false) return runId;
  if (r?.proc) await Promise.race([r.proc.exited, new Promise((res) => setTimeout(res, stopGrace.ms))]);
  // A run adopted from a lease after a restart has no options; its turn names the branch.
  const owner = r?.options?.repo && r.options.branch ? { repo: r.options.repo, branch: r.options.branch }
    : await db.turnOwner(runId).catch(() => undefined);
  if (owner) await dispatchQueued(owner.repo, owner.branch, r?.options ?? { provider: r?.provider });
  return runId;
}

export { cwdInWorktree, isHeadlessAgentProcess, processCwd } from "./proc";

/** Kill the headless agents running IN a worktree — works even after a restart lost the handle.
 *  Matched by the process's cwd, never by its argv: a prompt is passed in argv, and the
 *  orchestrator's carries the whole board, so "argv mentions the branch" matched the orchestrator's
 *  own wake whenever a PR it had just merged was reaped — a SIGTERM (exit 143) mid-reply. A process
 *  whose cwd can't be read is left alone. */
export async function killInWorktree(worktreePath: string): Promise<void> {
  for (const p of await procs.headlessAgents()) {
    if (procs.cwdInWorktree(p.cwd, worktreePath)) { try { process.kill(p.pid); } catch { /* already gone */ } }
  }
}

/** Branches that currently have a live headless agent process (recovers status lost on restart).
 *  Matched by cwd, never argv (the orchestrator's argv names every branch on the board): exactly,
 *  when the caller passes each branch's worktree path; else a cwd ending in `/<branch>` (worktrees
 *  live at `<worktreeRoot>/<branch>`). */
export async function detectRunning(branches: string[], worktreeOf: Record<string, string> = {}): Promise<Set<string>> {
  const found = new Set<string>();
  const agents = await procs.headlessAgents();
  for (const b of branches) {
    if (!b) continue;
    const path = worktreeOf[b];
    if (agents.some((a) => path ? procs.cwdInWorktree(a.cwd, path) : Boolean(a.cwd && (a.cwd.endsWith(`/${b}`) || a.cwd.includes(`/${b}/`))))) found.add(b);
  }
  // Union in leased branches: the lease records the branch explicitly.
  for (const b of lease.liveBranches(branches)) found.add(b);
  return found;
}

/** GitHub CI's verdict landed for a finished run (server/ciGate.ts): the card reads it from here, as
 *  it reads the box check. Only while the run is still the worktree's newest. */
export function setRunCheck(key: string, runId: string, check: TurnCheck): void {
  const r = runs.get(key);
  if (r?.runId === runId && r.status !== "running") r.check = check;
}

export const status = (key: string): RunState => {
  const r = runs.get(key);
  return r ? {
    status: r.status, error: r.error, provider: r.provider, runId: r.runId, prompt: r.prompt,
    sessionId: r.sessionId, result: r.result, structured: r.structured, meta: r.meta, check: r.check, startedAt: r.startedAt, finishedAt: r.finishedAt,
    ...(heldNote(key) ? { note: heldNote(key) } : {}),
  } : { status: "idle" };
};
