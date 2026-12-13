import { heavyQueueProblems, type HeavyQueueConfig } from "./heavy";
import * as db from "./db";
import { setGithubAccounts } from "./env";
import { readJsonSync, statePath, writeJsonSync } from "./state";
import { AGENT_PROVIDERS, type AgentProvider } from "../shared/agent";
import { MERGE_WHEN_GREEN, type MergePolicy } from "../web/src/workstream";
import { GOOGLE_CLIENT_ID_ENV, GOOGLE_CLIENT_SECRET_ENV, GOOGLE_REDIRECT_ORIGIN_ENV } from "../shared/serverKeys";
import { serverSwitcherProblems, type ServerSwitcherConfig } from "./servers";
import { serverIdentityProblems, type ServerIdentityConfig } from "../shared/serverIdentity";
import { remotePreviewProblems, type RemotePreviewConfig } from "../shared/remotePreview";

/** Preview service: `{port}` = this service's assigned port; `{svc:name}` = another's;
 *  `{url:name}` = the URL the browser opens for a service (HTTPS on a box, see server/tsserve.ts);
 *  `{hosts}` = every host the browser may use, comma-separated. The full list: `preview.expandCommand`. */
export type PreviewService = {
  name: string;
  command: string;
  open?: boolean;
  /** Command run when the preview is torn down (Discard / preview-stop), NOT on the reap-before-restart
   *  or on shutdown. `{db}` is substituted with this preview's per-worktree database name — the hook is
   *  how a per-preview Postgres DB gets dropped. Runs with the worktree as cwd, best-effort. */
  onStop?: string;
  /** Also serve port + 1 over HTTPS, at this service's HTTPS port + 1: a socket the app reaches at
   *  its URL's port + 1 (branch-demo's collab server beside the backend). Only for an HTTPS preview. */
  httpsNextPort?: boolean;
};

/** Per-repo opt-ins. Every one defaults to OFF, because each either spends money, is externally
 *  visible, or hands an agent more authority than a repo's owner might expect. A repo has to say yes.
 *
 *  (Existing repos are backfilled at migration 3 with what they were already doing, so turning this
 *  on changes nothing about a board that already works — the behaviour just becomes explicit and
 *  revocable rather than implicit.) */
export type RepoFeatures = {
  /** Post the notify/bump message to `slackChannel`. Off → the client copies it to your clipboard. */
  slack?: boolean;
  /** Let a PR's new feedback fire agent actions on its own. Spends money while you aren't looking. */
  followAutomation?: boolean;
  /** Have the agent write the PR body. Off → the repo's template, or the commit list. */
  aiPrDescription?: boolean;
  /** Offer GitHub auto-merge. */
  autoMerge?: boolean;
  /** Start preview services. Heavy: database clones, ports, disk. */
  previews?: boolean;
  /** Name and rename cards with a model. */
  aiTitles?: boolean;
};

/** How much authority a repo's agents get. Orca has always run `--permission-mode bypassPermissions`
 *  unconditionally; that's fine for your own repo and much less so for a client's, so it becomes a
 *  per-repo choice. `bypass` preserves today's behaviour. */
export type AgentPermissionMode = "bypass" | "ask";
/** Where a repo's check gate runs (`RepoConfig.check`). */
export const REPO_CHECKS = ["local", "github"] as const;
export type RepoCheck = (typeof REPO_CHECKS)[number];

export type RepoConfig = {
  /** Short id used in the URL and repo switcher, e.g. "orca". */
  name: string;
  /** Absolute path to the git repo. */
  repoPath: string;
  /** Directory under which per-workstream worktrees are created. */
  worktreeRoot: string;
  /** Branch PRs target and change summaries diff against. */
  baseBranch: string;
  /** Services started per workstream preview. `open` marks the one to open in the browser. */
  previewServices: PreviewService[];
  /** The previewed app only works in a SECURE CONTEXT (e.g. it calls `crypto.randomUUID`), which a
   *  plain-http tailnet name is not. Then a preview relayed from another instance gets its opened
   *  service forwarded to this machine's loopback and a `localUrl` (server/forward.ts), which a page
   *  served from localhost opens. Off by default: the owner's tailnet `url` everywhere, no forward. */
  previewSecureContext?: boolean;
  /** Channel the Slack notify/bump message names (the agent posts to it via its Slack tool). */
  slackChannel?: string;
  /** Label that triggers the deploy-preview action (added by the "Add preview" button). */
  previewLabel?: string;
  /** Labels offered as toggles in the Promote-to-PR menu; `default: true` starts checked. */
  prLabels?: { name: string; default?: boolean }[];
  /**
   * Gitignored config files to copy from the main repo into each new/adopted worktree, so
   * previews inherit local secrets a checkout can't (e.g. `backend/.env`). Repo-relative paths;
   * missing ones are skipped.
   */
  copyToWorktree?: string[];
  /**
   * Repo-relative globs for changelog files (`**` any directories, `*` within one). A merge of the base
   * whose ONLY conflicts are in these is resolved by Orca itself — both sides' added lines kept, in
   * order — and pushed, with no agent run (`git.mergeBaseUnioningChangelogs`). Default
   * `["**\/CHANGELOG.md"]`; `[]` turns it off.
   */
  changelogFiles?: string[];
  /**
   * Model for this repo's headless Claude agent runs, e.g. `claude-opus-5[1m]` or a shorthand like
   * `opus`. Overrides the top-level `agentModel` default; with neither set the `claude` CLI's own
   * default applies (`model` in ~/.claude/settings.json), which is what your interactive sessions use.
   * Claude only: Codex/Cursor pick their model from their own CLI config. Does NOT affect the title
   * and PR-description one-shots — those pin haiku/sonnet deliberately (they're short, blocking calls).
   */
  agentModel?: string;
  /** Per-repo opt-ins; absent means every feature is off. See RepoFeatures. */
  features?: RepoFeatures;
  /** Agent providers this repo may use. Absent/empty = none, so a repo opts in to the models it
   *  wants — a client project need not be reachable by every CLI you happen to have installed. */
  providers?: AgentProvider[];
  /** Authority granted to this repo's agents (default `ask`, i.e. NOT bypassPermissions). */
  agentPermissionMode?: AgentPermissionMode;
  /** The repo's own verification, e.g. `bun run check` — run by Orca in the worktree after every
   *  run that committed, and recorded on the turn (server/check.ts). With `followAutomation` on, a
   *  failure queues one fix follow-up carrying the output. Unset = no gate. */
  checkCommand?: string;
  /** Where the check gate runs. `local` (the default): Orca runs `checkCommand` on this box after a
   *  run that committed. `github`: Orca runs nothing; it pushes, opens the PR of an orchestrated
   *  workstream, and takes the verdict from the GitHub check runs of the head commit
   *  (server/ciGate.ts). Workers are told to run only the tests of the files they touch. */
  check?: RepoCheck;
  /** Cost ceiling for ONE agent run, in US dollars (Claude's `--max-budget-usd`). The run ends with
   *  stop reason `budget_reached` — a runaway run can't drain a login. Unset = no cap. */
  agentMaxBudgetUsd?: number;
  /** Memory ceiling for ONE agent run, in GB (`server/cgroup.ts`'s `MemoryMax` on the run's own
   *  systemd scope, Linux only). Unlike the budget cap, there is no "uncapped" — unset means the
   *  default (4GB). A run that hits it is killed by the kernel alone, not the box; the turn's
   *  response says so and its stop reason is `error`. */
  agentMemoryMaxGb?: number;
  /** The servers of the repo's committed `.mcp.json` that its agents may start (server/mcp.ts).
   *  Unset or empty = none: every claude run gets `--strict-mcp-config`. A browser server
   *  (playwright, chrome-devtools, puppeteer) never starts, even when listed. */
  mcpAllow?: string[];
  /** Which Orca instance executes this repo (`db.instanceName()`). Absent = whichever instance is
   *  reading, i.e. today's single-machine behaviour. An instance ignores repos assigned elsewhere,
   *  which is how a laptop and a cloud box divide the work without a queue between them. */
  runsOn?: string;
  /** Which signed-in `gh` account this repo belongs to (its login), when the host has more than one
   *  (`gh auth login` twice — a work account and a personal one). Every `gh` and `git` Orca runs for
   *  this repo, and every agent in its worktrees, gets that account's token as `GH_TOKEN`
   *  (`server/env.ts` githubEnv), so `@me`, PRs and pushes land on the right account with no
   *  `gh auth switch`. Unset: whichever account is active on the host, as before. */
  githubUser?: string;
  /**
   * Heavy dirs to provision from the main repo into each worktree — a fresh checkout has no
   * `node_modules`, and a real per-worktree install is slow/huge. Repo-relative paths.
   * `node_modules` is CoW-cloned (APFS clonefile) so each worktree gets an independent, block-shared
   * copy — isolated, so no worktree's install/build can corrupt another's deps (see git.ts). Other
   * paths are symlinked. Safe while the branch hasn't changed its lockfile (else install in the WT).
   */
  linkToWorktree?: string[];
  /** Name prefix of this repo's own test-harness Docker containers (e.g. branch-demo's
   *  `branch_demo_test_postgres_<port>`), so Orca's hourly reaper can remove ones its test run left
   *  running. Unset (the default) means no reaping — a repo whose harness already cleans up, or has
   *  none, opts in by naming its own prefix. */
  testContainerPrefix?: string;
  /** Merge-when-green and auto-PR (server/mergeQueue.ts): which PRs Orca may squash-merge on its own
   *  once checks pass and it merges clean, which paths it never merges, and whether it opens a
   *  finished orchestrated worker's PR itself. Absent = Orca never merges and never opens a PR. */
  mergePolicy?: MergePolicy;
  /** When an orchestrated worker fails twice in a row on one model (the run errors or its commit
   *  fails the check): `suggest` (the default) puts the next model up the ladder in the worker
   *  report; `apply` re-pins the workstream to it, so the retry runs there, and the report says so. */
  modelEscalation?: "suggest" | "apply";
  /** Automatic PR upkeep (server/upkeep.ts): an orchestrated workstream's open PR that conflicts,
   *  goes red on a required check, or gets actionable review threads is Address-PR'd by Orca on its
   *  own. On unless set to false. */
  autoUpkeep?: boolean;
  /** Where this repo's PRs deploy a preview (shared/remotePreview.ts), so `orca-shot --preview`
   *  shoots it instead of a local stack. Absent = no remote preview: `orca-shot <url>` only. */
  remotePreview?: RemotePreviewConfig;
};

export type UiOptions = { showBoard?: boolean };

/** The app-config key the Google sign-in client lived under before it became a server key
 *  (shared/serverKeys.ts). A stored document may still hold it: parsing accepts it, loading ignores it
 *  with ONE log line that names the variables to set, and the next save drops it. */
export const RETIRED_GOOGLE_OAUTH_KEY = "googleOAuth";
let retiredLogged = false;
/** Log the retired-key line again (tests). */
export function resetRetiredNote(): void { retiredLogged = false; }
/** The log line for a stored `googleOAuth`, once per process; undefined after the first time or when absent. */
export function retiredGoogleOAuthNote(app: Record<string, unknown>): string | undefined {
  if (app[RETIRED_GOOGLE_OAUTH_KEY] === undefined || retiredLogged) return undefined;
  retiredLogged = true;
  return `orca: config: ${RETIRED_GOOGLE_OAUTH_KEY} in the stored config is ignored: Google sign-in is a server key now. Set ${GOOGLE_CLIENT_ID_ENV}, ${GOOGLE_CLIENT_SECRET_ENV} (and optionally ${GOOGLE_REDIRECT_ORIGIN_ENV}) in the environment.`;
}

export type OrcaConfig = {
  /** Where each named instance can be reached, e.g. `{ cloud: "http://orca.tail1234.ts.net:8787" }`.
   *  A request for a repo this instance doesn't run is forwarded to its owner — that is how a board
   *  on the laptop acts on a session executing in the cloud without a job queue between them. */
  instances?: Record<string, string>;
  /** What each named instance costs per hour, in USD, e.g. `{ cloud: 0.2331, local: 0 }` — the
   *  instance cards' Cost · this month is this rate over the hours the instance was up. Absent for
   *  an instance: an EC2 on-demand estimate from IMDS, else 0 (`instanceRate`). */
  instanceHourlyUsd?: Record<string, number>;
  /** When each named instance started billing (its launch), as an ISO date, e.g.
   *  `{ cloud: "2026-10-12T09:19:00Z" }`. Its Cost · this month counts nothing before it and assumes
   *  the machine ran from it until the first boot its uptime ledger knows; absent, that stretch is
   *  shown as unknown hours (`billedUptime`). */
  instanceBillingSince?: Record<string, string>;
  /** Which instances serve the web terminal (server/terminal.ts), e.g. `{ cloud: true }`. Off unless
   *  exactly `true`. ONLY Settings sets it (`/api/config/terminal`): a pasted config document keeps
   *  the stored value and the checked-in file never seeds it. */
  terminal?: Record<string, boolean>;
  /** Console options shared by every browser. `showBoard`: the Board view's nav entry and route
   *  (on unless false). Settings sets it (`/api/config/ui`). */
  ui?: UiOptions;
  /** Repos Orca manages; the first is the default. */
  repos: RepoConfig[];
  /** Inclusive [min, max] port range for preview services (shared across repos). */
  portRange: [number, number];
  /** Hours a PR's Slack message may sit before a bump is allowed. */
  staleHours: number;
  /** Stop a headless agent run after this many minutes with no progress (default 20). Progress is
   *  any new event on the CLI's stream, or a heavy-queue job of the run that is queued or running. */
  agentIdleMinutes?: number;
  /** The hard ceiling for one headless agent run, a safety net above the idle limit (default 240). */
  agentMaxRunMinutes?: number;
  /** Deprecated alias of `agentMaxRunMinutes`, read only when that key is unset. */
  agentTimeoutMinutes?: number;
  /** Default model for every repo's headless Claude runs (`--model`), e.g. `claude-fable-5-1`. A
   *  repo's own `agentModel` overrides it. Unset → the `claude` CLI's own default. Claude only. */
  agentModel?: string;
  /** The orchestrator runs with Claude Code's full terminal toolset (`bypassPermissions`) — ON unless
   *  set to false. `false` keeps it to the `orca` command, file reads, the web and read-only
   *  subagents. Worth turning off on a shared box: it reads every worker's output, so a shell makes
   *  that output a path to running commands outside any worktree. */
  orchestratorShell?: boolean;
  /** A user message to a busy agent (shared/yield.ts) — ON unless set to false. Off: the message waits
   *  for the run to end. On, `userMessageMode` says how. */
  yieldOnHumanMessage?: boolean;
  /** How a busy agent (the chief, a named agent, a worker) takes a user message at its next tool call.
   *  `steer` (default): the message goes into the running turn, and the agent answers briefly and goes
   *  on, or switches to it. `stop`: the run stops, and the next run starts with the message. */
  userMessageMode?: "steer" | "stop";
  /** Named agents (docs/design/named-agents-and-memory.md §7.4). `default`: the agent that gets what
   *  names no agent (a problem worker report, a message to no agent, a link with no agent); a name that
   *  is no active row reads as the first active agent (server/agents.ts defaultAgent). Settings >
   *  Agents sets it. `cleanReportsTo`: the agent that takes a clean worker report; unset or gone = the
   *  default agent. */
  agents?: { default?: string; cleanReportsTo?: string };
  /** `--max-budget-usd` for ONE orchestrator wake (default 5). A wake on a long resumed session
   *  re-reads its whole history, so the cap can bite after a tool call or two; a wake that hits it
   *  says so in the chat and its message is retried. Workers are capped per repo (`agentMaxBudgetUsd`). */
  orchestratorWakeBudgetUsd?: number;
  /** How many automatic PR-upkeep address runs (server/upkeep.ts) may go at once on one instance
   *  (default 2) — each is a full agent run, and the box's memory is shared. */
  autoUpkeepConcurrency?: number;
  /** The box-wide queue for heavy commands (server/heavy.ts, `orca-run`): per-kind and total slot
   *  limits, the max wait and run time in minutes, and each command's memory cap. Unset: defaults
   *  for a 4 vCPU box (e2e 1, test 2, lint 2, build 1, total 4; 20 min wait, 30 min run; memory caps
   *  e2e/lint/build 6 GB, test 4 GB, others 2 GB, their sum under the agents' slice minus 3 GB). */
  heavyQueue?: HeavyQueueConfig;
  /** Which instance the orchestrator lives on, when there are several sharing the database. Its
   *  routes are forwarded there and worker reports from other instances are posted there, so ONE
   *  process wakes it (two would resume one session at once). Unset: wherever it is spoken to. */
  orchestratorOn?: string;
  /** `CPUWeight` on every agent run's own scope (`server/cgroup.ts`), 1-10000, systemd's neutral
   *  default is 100 but Orca's own default is 50 — a worker should yield to the bridge serving the
   *  board, not compete with it. Unset means the default. */
  agentCpuWeight?: number;
  /** Commit identity per `gh` account (RepoConfig.githubUser), e.g. `{ finnformica: { name: "Finn",
   *  email: "finn@example.com" } }` — set as GIT_AUTHOR_* / GIT_COMMITTER_* for every process under
   *  that account's repos, so no clone needs its own `git config`. Absent, or a field absent: the
   *  account's GitHub profile (`gh api user`) — its name, and its public email else the
   *  `<id>+<login>@users.noreply.github.com` address. */
  githubAccounts?: Record<string, { name?: string; email?: string }>;
  /** The server switcher (server/servers.ts): other Orca servers a browser may switch to, and the
   *  CORS + Tailscale whois gate for their pages' calls. Off unless `enabled` is true. */
  serverSwitcher?: ServerSwitcherConfig;
  /** This server's display name and theme colour (shared/serverIdentity.ts), e.g. `{ name: "Work",
   *  color: "#2f6feb" }`. Absent: the Tailscale host name and a colour from it. Settings' Server
   *  identity sets it (`/api/config/identity`); a pasted config document keeps the stored value. */
  serverIdentity?: ServerIdentityConfig;
};

/** The model a repo's Claude runs use: its own pin, else the global default, else the CLI's. Pure. */
/** Defaults of the run limits (minutes). */
export const DEFAULT_AGENT_IDLE_MINUTES = 20;
export const DEFAULT_AGENT_MAX_RUN_MINUTES = 240;
/** The limits every headless run gets, as launch options: no progress for `agentIdleMinutes`, and
 *  the hard ceiling `agentMaxRunMinutes` (else the deprecated `agentTimeoutMinutes`). Pure. */
export const runLimits = (cfg: Pick<OrcaConfig, "agentIdleMinutes" | "agentMaxRunMinutes" | "agentTimeoutMinutes">): { idleMs: number; timeoutMs: number } => ({
  idleMs: (cfg.agentIdleMinutes ?? DEFAULT_AGENT_IDLE_MINUTES) * 60_000,
  timeoutMs: (cfg.agentMaxRunMinutes ?? cfg.agentTimeoutMinutes ?? DEFAULT_AGENT_MAX_RUN_MINUTES) * 60_000,
});

export const modelFor = (cfg: Pick<OrcaConfig, "agentModel">, repo: Pick<RepoConfig, "agentModel">): string | undefined =>
  repo.agentModel ?? cfg.agentModel;

/** A repo path as STORED. Paths are per-machine — once a laptop and a cloud box share one database,
 *  the same repo lives at different absolute paths on each — so a stored config keeps them as
 *  templates and each instance expands them on read. `${ORCA_DEV_ROOT}` and a leading `~` are the two
 *  forms; anything else is taken literally. */
export function expandPath(value: string): string {
  const devRoot = process.env.ORCA_DEV_ROOT ?? "";
  const home = process.env.HOME ?? "";
  return value
    .replace(/\$\{ORCA_DEV_ROOT\}/g, devRoot)
    .replace(/^~(?=\/|$)/, home);
}

/** The inverse, used when seeding the database from the checked-in file: store the portable form so
 *  another machine reading the same row resolves it against its own ORCA_DEV_ROOT. */
export function templatePath(value: string): string {
  const devRoot = process.env.ORCA_DEV_ROOT;
  if (devRoot && value.startsWith(devRoot)) return `\${ORCA_DEV_ROOT}${value.slice(devRoot.length)}`;
  return value;
}

const PATH_FIELDS = ["repoPath", "worktreeRoot"] as const;

/** Validate a pasted configuration document. Returns the parsed config or a list of problems — the
 *  point of a paste-a-document flow is that a bad paste is REJECTED with reasons, not half-applied.
 *  Pure, so the rules are testable without a database. */
export function parseConfigDocument(doc: unknown): { config?: OrcaConfig; errors: string[] } {
  const errors: string[] = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { errors: ["config must be an object"] };
  const d = doc as Record<string, unknown>;
  const repos = d.repos;
  if (!Array.isArray(repos) || repos.length === 0) {
    errors.push("repos must be a non-empty array");
    return { errors };
  }
  const seen = new Set<string>();
  for (const [i, raw] of repos.entries()) {
    const where = `repos[${i}]`;
    if (!raw || typeof raw !== "object") { errors.push(`${where} must be an object`); continue; }
    const r = raw as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    if (!name) errors.push(`${where}.name is required`);
    else if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) errors.push(`${where}.name must be a slug (letters, digits, dashes)`);
    else if (seen.has(name)) errors.push(`${where}.name "${name}" is duplicated`);
    else seen.add(name);
    for (const f of ["repoPath", "worktreeRoot", "baseBranch"] as const) {
      if (typeof r[f] !== "string" || !(r[f] as string).trim()) errors.push(`${where}.${f} is required`);
    }
    if (r.providers !== undefined) {
      const bad = Array.isArray(r.providers)
        ? (r.providers as unknown[]).filter((v) => !AGENT_PROVIDERS.includes(v as AgentProvider))
        : ["(not an array)"];
      if (bad.length) errors.push(`${where}.providers must contain only ${AGENT_PROVIDERS.join(", ")}`);
    }
    if (r.runsOn !== undefined && (typeof r.runsOn !== "string" || !r.runsOn.trim())) {
      errors.push(`${where}.runsOn must be an instance name`);
    }
    if (r.githubUser !== undefined && (typeof r.githubUser !== "string" || !/^[\w.-]+$/.test(r.githubUser))) {
      errors.push(`${where}.githubUser must be a GitHub login`);
    }
    if (r.agentPermissionMode !== undefined && !["bypass", "ask"].includes(r.agentPermissionMode as string)) {
      errors.push(`${where}.agentPermissionMode must be "bypass" or "ask"`);
    }
    if (r.checkCommand !== undefined && (typeof r.checkCommand !== "string" || !r.checkCommand.trim())) {
      errors.push(`${where}.checkCommand must be a shell command`);
    }
    if (r.check !== undefined && !REPO_CHECKS.includes(r.check as RepoCheck)) {
      errors.push(`${where}.check must be "local" or "github"`);
    }
    if (r.agentMaxBudgetUsd !== undefined && (typeof r.agentMaxBudgetUsd !== "number" || !(r.agentMaxBudgetUsd > 0))) {
      errors.push(`${where}.agentMaxBudgetUsd must be a positive number of dollars`);
    }
    if (r.agentMemoryMaxGb !== undefined && (typeof r.agentMemoryMaxGb !== "number" || !(r.agentMemoryMaxGb > 0))) {
      errors.push(`${where}.agentMemoryMaxGb must be a positive number of GB`);
    }
    if (r.mcpAllow !== undefined && (!Array.isArray(r.mcpAllow) || r.mcpAllow.some((n) => typeof n !== "string" || !n.trim()))) {
      errors.push(`${where}.mcpAllow must be a list of MCP server names`);
    }
    if (r.features !== undefined) {
      if (!r.features || typeof r.features !== "object" || Array.isArray(r.features)) {
        errors.push(`${where}.features must be an object`);
      } else {
        const known = ["slack", "followAutomation", "aiPrDescription", "autoMerge", "previews", "aiTitles"];
        for (const [k, v] of Object.entries(r.features as Record<string, unknown>)) {
          // An unknown key is almost always a typo, and a silently-ignored typo here means a feature
          // you believe you enabled is off.
          if (!known.includes(k)) errors.push(`${where}.features.${k} is not a known feature (${known.join(", ")})`);
          else if (typeof v !== "boolean") errors.push(`${where}.features.${k} must be true or false`);
        }
      }
    }
    if (r.autoUpkeep !== undefined && typeof r.autoUpkeep !== "boolean") errors.push(`${where}.autoUpkeep must be true or false`);
    if (r.modelEscalation !== undefined && r.modelEscalation !== "suggest" && r.modelEscalation !== "apply") {
      errors.push(`${where}.modelEscalation must be "suggest" or "apply"`);
    }
    if (r.remotePreview !== undefined) errors.push(...remotePreviewProblems(r.remotePreview, `${where}.remotePreview`));
    if (r.mergePolicy !== undefined) {
      const m = r.mergePolicy as Record<string, unknown> | null;
      if (!m || typeof m !== "object" || Array.isArray(m)) errors.push(`${where}.mergePolicy must be an object`);
      else {
        for (const k of Object.keys(m)) if (!["whenGreen", "denyPaths", "autoPr"].includes(k)) errors.push(`${where}.mergePolicy.${k} is not a known setting (whenGreen, denyPaths, autoPr)`);
        if (m.whenGreen !== undefined && !MERGE_WHEN_GREEN.includes(m.whenGreen as never)) errors.push(`${where}.mergePolicy.whenGreen must be one of ${MERGE_WHEN_GREEN.join(", ")}`);
        if (m.denyPaths !== undefined && !(Array.isArray(m.denyPaths) && m.denyPaths.every((g) => typeof g === "string" && g.trim()))) errors.push(`${where}.mergePolicy.denyPaths must be an array of path globs`);
        if (m.autoPr !== undefined && typeof m.autoPr !== "boolean") errors.push(`${where}.mergePolicy.autoPr must be true or false`);
      }
    }
    if (r.previewSecureContext !== undefined && typeof r.previewSecureContext !== "boolean") {
      errors.push(`${where}.previewSecureContext must be true or false`);
    }
    if (r.previewServices !== undefined && !Array.isArray(r.previewServices)) {
      errors.push(`${where}.previewServices must be an array`);
    }
    for (const [j, svc] of ((r.previewServices as unknown[]) ?? []).entries()) {
      const s = svc as Record<string, unknown> | null;
      if (!s || typeof s !== "object") { errors.push(`${where}.previewServices[${j}] must be an object`); continue; }
      if (typeof s.name !== "string" || !s.name.trim()) errors.push(`${where}.previewServices[${j}].name is required`);
      if (typeof s.command !== "string" || !s.command.trim()) errors.push(`${where}.previewServices[${j}].command is required`);
      if (s.httpsNextPort !== undefined && typeof s.httpsNextPort !== "boolean") errors.push(`${where}.previewServices[${j}].httpsNextPort must be true or false`);
    }
  }
  const portRange = d.portRange;
  if (portRange !== undefined) {
    const ok = Array.isArray(portRange) && portRange.length === 2
      && portRange.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 65536)
      && (portRange[0] as number) <= (portRange[1] as number);
    if (!ok) errors.push("portRange must be [min, max] port numbers with min <= max");
  }
  if (d.instances !== undefined) {
    const ok = d.instances && typeof d.instances === "object" && !Array.isArray(d.instances)
      && Object.values(d.instances as Record<string, unknown>).every((v) => typeof v === "string" && /^https?:\/\//.test(v));
    if (!ok) errors.push("instances must map an instance name to its base URL");
  }
  if (d.instanceHourlyUsd !== undefined) {
    const ok = d.instanceHourlyUsd && typeof d.instanceHourlyUsd === "object" && !Array.isArray(d.instanceHourlyUsd)
      && Object.values(d.instanceHourlyUsd as Record<string, unknown>).every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
    if (!ok) errors.push("instanceHourlyUsd must map an instance name to its non-negative USD per hour");
  }
  if (d.instanceBillingSince !== undefined) {
    const ok = d.instanceBillingSince && typeof d.instanceBillingSince === "object" && !Array.isArray(d.instanceBillingSince)
      && Object.values(d.instanceBillingSince as Record<string, unknown>).every((v) => typeof v === "string" && Number.isFinite(Date.parse(v)));
    if (!ok) errors.push("instanceBillingSince must map an instance name to an ISO date (when it started billing)");
  }
  if (d.staleHours !== undefined && (typeof d.staleHours !== "number" || d.staleHours < 0)) {
    errors.push("staleHours must be a non-negative number");
  }
  for (const k of ["agentIdleMinutes", "agentMaxRunMinutes", "agentTimeoutMinutes"] as const) {
    if (d[k] !== undefined && (typeof d[k] !== "number" || (d[k] as number) <= 0)) errors.push(`${k} must be a positive number`);
  }
  if (d.agentModel !== undefined && (typeof d.agentModel !== "string" || !d.agentModel.trim())) {
    errors.push("agentModel must be a model id such as claude-fable-5-1");
  }
  if (d.orchestratorOn !== undefined && (typeof d.orchestratorOn !== "string" || !d.orchestratorOn.trim())) {
    errors.push("orchestratorOn must be an instance name");
  }
  if (d.agents !== undefined && (typeof d.agents !== "object" || d.agents === null || Array.isArray(d.agents)
    || ["default", "cleanReportsTo"].some((k) => (d.agents as Record<string, unknown>)[k] !== undefined && typeof (d.agents as Record<string, unknown>)[k] !== "string"))) {
    errors.push("agents must be an object: { default?: \"<agent name>\", cleanReportsTo?: \"<agent name>\" }");
  }
  if (d.orchestratorShell !== undefined && typeof d.orchestratorShell !== "boolean") {
    errors.push("orchestratorShell must be true or false");
  }
  if (d.orchestratorWakeBudgetUsd !== undefined && (typeof d.orchestratorWakeBudgetUsd !== "number" || !(d.orchestratorWakeBudgetUsd > 0))) {
    errors.push("orchestratorWakeBudgetUsd must be a positive number of dollars");
  }
  if (d.autoUpkeepConcurrency !== undefined && !(Number.isInteger(d.autoUpkeepConcurrency) && (d.autoUpkeepConcurrency as number) >= 0)) {
    errors.push("autoUpkeepConcurrency must be a whole number (0 turns automatic upkeep off)");
  }
  if (d.githubAccounts !== undefined) {
    const ok = d.githubAccounts && typeof d.githubAccounts === "object" && !Array.isArray(d.githubAccounts)
      && Object.values(d.githubAccounts as Record<string, unknown>).every((v) => v && typeof v === "object" && ["name", "email"].every((k) => (v as Record<string, unknown>)[k] === undefined || typeof (v as Record<string, unknown>)[k] === "string"));
    if (!ok) errors.push("githubAccounts must map a GitHub login to { name?, email? }");
  }
  if (d.agentCpuWeight !== undefined && (typeof d.agentCpuWeight !== "number" || !(d.agentCpuWeight > 0))) {
    errors.push("agentCpuWeight must be a positive number (systemd CPUWeight, 1-10000)");
  }
  if (d.ui !== undefined) {
    const ui = d.ui as Record<string, unknown> | null;
    const ok = ui && typeof ui === "object" && !Array.isArray(ui) && (ui.showBoard === undefined || typeof ui.showBoard === "boolean");
    if (!ok) errors.push("ui must be { showBoard?: true | false }");
  }
  // d.googleOAuth (RETIRED_GOOGLE_OAUTH_KEY) is accepted and ignored: an old document must still load.
  errors.push(...heavyQueueProblems(d.heavyQueue));
  errors.push(...serverSwitcherProblems(d.serverSwitcher));
  errors.push(...serverIdentityProblems(d.serverIdentity));
  if (errors.length) return { errors };
  return {
    errors: [],
    config: {
      repos: repos as RepoConfig[],
      portRange: (portRange as [number, number]) ?? [30000, 40000],
      staleHours: (d.staleHours as number) ?? 24,
      agentIdleMinutes: d.agentIdleMinutes as number | undefined,
      agentMaxRunMinutes: d.agentMaxRunMinutes as number | undefined,
      agentTimeoutMinutes: d.agentTimeoutMinutes as number | undefined,
      agentModel: d.agentModel as string | undefined,
      instances: d.instances as Record<string, string> | undefined,
      instanceHourlyUsd: d.instanceHourlyUsd as Record<string, number> | undefined,
      instanceBillingSince: d.instanceBillingSince as Record<string, string> | undefined,
      orchestratorShell: d.orchestratorShell as boolean | undefined,
      orchestratorWakeBudgetUsd: d.orchestratorWakeBudgetUsd as number | undefined,
      autoUpkeepConcurrency: d.autoUpkeepConcurrency as number | undefined,
      heavyQueue: d.heavyQueue as HeavyQueueConfig | undefined,
      orchestratorOn: d.orchestratorOn as string | undefined,
      agents: d.agents as OrcaConfig["agents"],
      agentCpuWeight: d.agentCpuWeight as number | undefined,
      githubAccounts: d.githubAccounts as OrcaConfig["githubAccounts"],
      serverSwitcher: d.serverSwitcher as ServerSwitcherConfig | undefined,
      serverIdentity: d.serverIdentity as ServerIdentityConfig | undefined,
      ui: d.ui as UiOptions | undefined,
    },
  };
}


/** Look up a repo by name, defaulting to the first configured repo. */
export const repoOf = (cfg: OrcaConfig, name?: string): RepoConfig =>
  cfg.repos.find((r) => r.name === name) ?? cfg.repos[0]!;

/** API server port (the local bridge). Defined in a leaf module so the Vite proxy can import it
 *  without dragging orca.config into Vite's config-dependency graph — see server/ports.ts. */
export { API_PORT } from "./ports";

// The configuration lives in the DATABASE, so adding a project is a paste rather than an edit-and-
// restart — and so a second Orca instance sharing the database inherits it. `orca.config.ts` remains
// only as the seed for a database that has never been configured, and as the escape hatch if you'd
// rather keep editing a file.
//
// Cached in memory because the board polls constantly; `invalidateConfig()` clears it on write, so a
// paste takes effect on the next request with no restart.
let cached: OrcaConfig | null = null;
let cachedAt = 0;
// The cache is per process, and the database is shared by two: a config written on the laptop
// must reach the box without a restart. A short TTL does that (one read per few seconds, not one
// per request); a write still invalidates locally at once.
const CONFIG_TTL_MS = 5_000;

export function invalidateConfig(): void {
  cached = null;
}

/** The checked-in file, or undefined when there isn't one (a fresh install, or ORCA_DEV_ROOT unset). */
async function fileConfig(): Promise<OrcaConfig | undefined> {
  try {
    const mod = await import("../orca.config.ts");
    return mod.default as OrcaConfig;
  } catch {
    return undefined;
  }
}

/** Store the checked-in file as the initial rows, with machine-specific path prefixes turned back
 *  into `${ORCA_DEV_ROOT}` templates so another machine resolves them against its own root. */
async function seedFromFile(file: OrcaConfig): Promise<void> {
  await db.saveConfig({
    repos: file.repos.map(({ name, ...rest }) => ({
      name,
      config: {
        ...rest,
        repoPath: templatePath(rest.repoPath),
        worktreeRoot: templatePath(rest.worktreeRoot),
      } as unknown as db.Fields,
    })),
    app: {
      portRange: file.portRange,
      staleHours: file.staleHours,
      ...(file.agentIdleMinutes === undefined ? {} : { agentIdleMinutes: file.agentIdleMinutes }),
      ...(file.agentMaxRunMinutes === undefined ? {} : { agentMaxRunMinutes: file.agentMaxRunMinutes }),
      ...(file.agentTimeoutMinutes === undefined ? {} : { agentTimeoutMinutes: file.agentTimeoutMinutes }),
      ...(file.agentModel === undefined ? {} : { agentModel: file.agentModel }),
      ...(file.orchestratorShell === undefined ? {} : { orchestratorShell: file.orchestratorShell }),
      ...(file.orchestratorWakeBudgetUsd === undefined ? {} : { orchestratorWakeBudgetUsd: file.orchestratorWakeBudgetUsd }),
      ...(file.autoUpkeepConcurrency === undefined ? {} : { autoUpkeepConcurrency: file.autoUpkeepConcurrency }),
      ...(file.heavyQueue === undefined ? {} : { heavyQueue: file.heavyQueue as unknown as db.Fields }),
      ...(file.orchestratorOn === undefined ? {} : { orchestratorOn: file.orchestratorOn }),
      ...(file.agents === undefined ? {} : { agents: file.agents as unknown as db.Fields }),
      ...(file.agentCpuWeight === undefined ? {} : { agentCpuWeight: file.agentCpuWeight }),
      ...(file.githubAccounts === undefined ? {} : { githubAccounts: file.githubAccounts }),
      ...(file.serverSwitcher === undefined ? {} : { serverSwitcher: file.serverSwitcher as unknown as db.Fields }),
    },
  });
}

// The last config the database gave, on disk: `<state dir>/config.cache.json`. A bridge that starts
// while the database is unreachable (the shared Postgres lives on the cloud box) still knows its
// repos, instances and preview services from it. Written only when the config changed, and tagged
// with the database it came from (a hash), so a copy for another database is never served. Under
// `bun test` only into a test's own ORCA_STATE_DIR — never over the real bridge's copy in ~/.orca.
const cacheFile = () => statePath("config.cache.json");
type ConfigCache = { db: string; config: OrcaConfig };
const cacheAllowed = () => process.env.NODE_ENV !== "test" || Boolean(process.env.ORCA_STATE_DIR);
function readCache(): OrcaConfig | undefined {
  const c = readJsonSync<ConfigCache>(cacheFile());
  return c?.db === db.databaseKey() && Array.isArray(c.config?.repos) ? c.config : undefined;
}
let cacheWritten = "";

/** The effective configuration: database rows, seeded once from the file if the database is empty.
 *  With the database unreachable: the last good config — in memory, else the state dir's copy, else
 *  the checked-in file — so the bridge keeps serving and running agents through the outage. */
export async function loadConfig(): Promise<OrcaConfig> {
  if (cached && Date.now() - cachedAt < CONFIG_TTL_MS) return cached;
  try {
    return await loadFromDb();
  } catch (e) {
    if (!(e instanceof db.DbUnavailable)) throw e;
    const fallback = cached ?? readCache() ?? await fileConfig();
    if (!fallback) throw e;
    cached = fallback;
    cachedAt = Date.now(); // re-try the database after the TTL, not on every request
    setGithubAccounts(fallback.repos, fallback.githubAccounts);
    return fallback;
  }
}

async function loadFromDb(): Promise<OrcaConfig> {
  let rows = await db.repoConfigs();
  if (!rows.length) {
    const file = await fileConfig();
    if (file?.repos.length) {
      await seedFromFile(file);
      rows = await db.repoConfigs();
    }
  }
  const app = await db.appConfig();
  const retired = retiredGoogleOAuthNote(app);
  if (retired) console.warn(retired);
  const config: OrcaConfig = {
    repos: rows.map((r) => {
      const c = r.config as unknown as RepoConfig;
      return {
        ...c, name: r.name, repoPath: expandPath(c.repoPath ?? ""), worktreeRoot: expandPath(c.worktreeRoot ?? ""),
        // A preview command names Orca's own scripts by path (`${ORCA_DEV_ROOT}/orca/scripts/…`),
        // which differs per machine like the repo paths do.
        previewServices: (c.previewServices ?? []).map((svc) => ({ ...svc, command: expandPath(svc.command), ...(svc.onStop ? { onStop: expandPath(svc.onStop) } : {}) })),
      };
    }),
    portRange: (app.portRange as [number, number]) ?? [30000, 40000],
    staleHours: (app.staleHours as number) ?? 24,
    agentIdleMinutes: app.agentIdleMinutes as number | undefined,
    agentMaxRunMinutes: app.agentMaxRunMinutes as number | undefined,
    agentTimeoutMinutes: app.agentTimeoutMinutes as number | undefined,
    agentModel: app.agentModel as string | undefined,
    instances: app.instances as Record<string, string> | undefined,
    instanceHourlyUsd: app.instanceHourlyUsd as Record<string, number> | undefined,
    instanceBillingSince: app.instanceBillingSince as Record<string, string> | undefined,
    terminal: app.terminal as Record<string, boolean> | undefined,
    orchestratorShell: app.orchestratorShell !== false,
    orchestratorWakeBudgetUsd: app.orchestratorWakeBudgetUsd as number | undefined,
    autoUpkeepConcurrency: app.autoUpkeepConcurrency as number | undefined,
    heavyQueue: app.heavyQueue as HeavyQueueConfig | undefined,
    orchestratorOn: app.orchestratorOn as string | undefined,
    agents: app.agents as OrcaConfig["agents"],
    agentCpuWeight: app.agentCpuWeight as number | undefined,
    githubAccounts: app.githubAccounts as OrcaConfig["githubAccounts"],
    serverSwitcher: app.serverSwitcher as ServerSwitcherConfig | undefined,
    serverIdentity: app.serverIdentity as ServerIdentityConfig | undefined,
    ui: app.ui as UiOptions | undefined,
  };
  cached = config;
  cachedAt = Date.now();
  setGithubAccounts(config.repos, config.githubAccounts);
  const text = JSON.stringify(config);
  if (text !== cacheWritten && cacheAllowed()) {
    try { writeJsonSync(cacheFile(), { db: db.databaseKey(), config } satisfies ConfigCache); cacheWritten = text; } catch (e) { console.error("orca: config cache write failed", e); }
  }
  return config;
}

/** Persist a validated document, storing paths in their portable form. Invalidates the cache, so the
 *  next request sees it — no restart. */
export async function saveConfigDocument(config: OrcaConfig): Promise<void> {
  await db.saveConfig({
    repos: config.repos.map(({ name, ...rest }) => ({
      name,
      config: {
        ...rest,
        repoPath: templatePath(rest.repoPath),
        worktreeRoot: templatePath(rest.worktreeRoot),
      } as unknown as db.Fields,
    })),
    app: {
      portRange: config.portRange,
      staleHours: config.staleHours,
      ...(config.agentIdleMinutes === undefined ? {} : { agentIdleMinutes: config.agentIdleMinutes }),
      ...(config.agentMaxRunMinutes === undefined ? {} : { agentMaxRunMinutes: config.agentMaxRunMinutes }),
      ...(config.agentTimeoutMinutes === undefined ? {} : { agentTimeoutMinutes: config.agentTimeoutMinutes }),
      ...(config.agentModel === undefined ? {} : { agentModel: config.agentModel }),
      ...(config.instances === undefined ? {} : { instances: config.instances }),
      ...(config.instanceHourlyUsd === undefined ? {} : { instanceHourlyUsd: config.instanceHourlyUsd }),
      ...(config.instanceBillingSince === undefined ? {} : { instanceBillingSince: config.instanceBillingSince }),
      ...(config.terminal === undefined ? {} : { terminal: config.terminal }),
      ...(config.orchestratorShell === undefined ? {} : { orchestratorShell: config.orchestratorShell }),
      ...(config.orchestratorWakeBudgetUsd === undefined ? {} : { orchestratorWakeBudgetUsd: config.orchestratorWakeBudgetUsd }),
      ...(config.autoUpkeepConcurrency === undefined ? {} : { autoUpkeepConcurrency: config.autoUpkeepConcurrency }),
      ...(config.heavyQueue === undefined ? {} : { heavyQueue: config.heavyQueue as unknown as db.Fields }),
      ...(config.orchestratorOn === undefined ? {} : { orchestratorOn: config.orchestratorOn }),
      ...(config.agents === undefined ? {} : { agents: config.agents as unknown as db.Fields }),
      ...(config.agentCpuWeight === undefined ? {} : { agentCpuWeight: config.agentCpuWeight }),
      ...(config.githubAccounts === undefined ? {} : { githubAccounts: config.githubAccounts }),
      ...(config.serverSwitcher === undefined ? {} : { serverSwitcher: config.serverSwitcher as unknown as db.Fields }),
      ...(config.serverIdentity === undefined ? {} : { serverIdentity: config.serverIdentity as unknown as db.Fields }),
      ...(config.ui === undefined ? {} : { ui: config.ui as unknown as db.Fields }),
    },
  });
  invalidateConfig();
}

/** Turn one instance's web terminal on or off — Settings' Terminal row, the ONLY writer of
 *  `terminal`. Re-saves the stored document with just that entry changed (no db.ts helper: it goes
 *  through the same parse + save as a pasted document, so nothing else in it can change). */
export async function setInstanceTerminal(instance: string, on: boolean): Promise<void> {
  invalidateConfig();
  const current = await loadConfig();
  const { config, errors } = parseConfigDocument(await configDocument());
  if (!config) throw new Error(`the stored config does not parse: ${errors.join("; ")}`);
  const next = { ...(current.terminal ?? {}) };
  if (on) next[instance] = true; else delete next[instance];
  await saveConfigDocument({ ...config, ...(Object.keys(next).length ? { terminal: next } : {}) });
}

/** Set (or, with null, clear) this server's identity — Settings' Server identity, the ONLY writer of
 *  `serverIdentity`. Same path as `setInstanceTerminal`, so nothing else in the document changes. */
export async function setServerIdentity(identity: ServerIdentityConfig | null): Promise<void> {
  invalidateConfig();
  const current = await loadConfig();
  const { config, errors } = parseConfigDocument(await configDocument());
  if (!config) throw new Error(`the stored config does not parse: ${errors.join("; ")}`);
  const { serverIdentity: _old, ...rest } = config;
  await saveConfigDocument({ ...rest, ...(current.terminal ? { terminal: current.terminal } : {}), ...(identity ? { serverIdentity: identity } : {}) });
}

/** Set the console options — Settings' Board view row. Same path as `setServerIdentity`, so nothing
 *  else in the document changes. */
export async function setUiOptions(ui: UiOptions): Promise<void> {
  invalidateConfig();
  const current = await loadConfig();
  const { config, errors } = parseConfigDocument(await configDocument());
  if (!config) throw new Error(`the stored config does not parse: ${errors.join("; ")}`);
  await saveConfigDocument({ ...config, ...(current.terminal ? { terminal: current.terminal } : {}), ui: { ...config.ui, ...ui } });
}

/** Set one repo's check gate (Settings > Repos): `local` removes the key (the default), `github` sets
 *  it. Same path as `setUiOptions`, so nothing else in the document changes. */
export async function setRepoCheck(name: string, check: RepoCheck): Promise<void> {
  invalidateConfig();
  const current = await loadConfig();
  const { config, errors } = parseConfigDocument(await configDocument());
  if (!config) throw new Error(`the stored config does not parse: ${errors.join("; ")}`);
  if (!config.repos.some((r) => r.name === name)) throw new Error(`no repo named "${name}"`);
  const repos = config.repos.map((r) => {
    if (r.name !== name) return r;
    const { check: _old, ...rest } = r;
    return check === "github" ? { ...rest, check } : rest;
  });
  await saveConfigDocument({ ...config, ...(current.terminal ? { terminal: current.terminal } : {}), repos });
}

/** Set the default agent (Settings > Agents): one key of `agents`, the rest of the document unchanged.
 *  An empty name clears it (the first active agent). */
export async function setDefaultAgent(name: string): Promise<void> {
  invalidateConfig();
  const current = await loadConfig();
  const { config, errors } = parseConfigDocument(await configDocument());
  if (!config) throw new Error(`the stored config does not parse: ${errors.join("; ")}`);
  const { default: _old, ...rest } = config.agents ?? {};
  const agents = name ? { ...rest, default: name } : rest;
  await saveConfigDocument({ ...config, ...(current.terminal ? { terminal: current.terminal } : {}), agents });
}

/** The document as stored (paths still templated) — what the settings UI shows you to edit. */
export async function configDocument(): Promise<Record<string, unknown>> {
  const rows = await db.repoConfigs();
  const app = await db.appConfig();
  return { repos: rows.map((r) => ({ name: r.name, ...r.config })), ...app };
}


/** A repo's opt-ins with every default applied — the single place "off unless asked" is decided. */
export function featuresOf(repo: RepoConfig): Required<RepoFeatures> {
  const f = repo.features ?? {};
  return {
    slack: f.slack === true,
    followAutomation: f.followAutomation === true,
    aiPrDescription: f.aiPrDescription === true,
    autoMerge: f.autoMerge === true,
    previews: f.previews === true,
    aiTitles: f.aiTitles === true,
  };
}

/** The providers a repo may launch, intersected with what's actually installed on THIS machine — a
 *  repo can opt into Codex without every instance having the binary. */
export function providersFor(repo: RepoConfig, available: readonly AgentProvider[]): AgentProvider[] {
  const allowed = repo.providers?.length ? repo.providers : [];
  return AGENT_PROVIDERS.filter((p) => allowed.includes(p) && available.includes(p));
}

/** Whether a repo may run this provider — the check every launch path goes through. */
export function providerAllowed(repo: RepoConfig, provider: AgentProvider): boolean {
  return (repo.providers ?? []).includes(provider);
}


/** Is THIS instance the repo's DEFAULT home — where a new workstream goes unless placed elsewhere?
 *  Absent `runsOn` means yes. A repo may be checked out on several instances; a workstream lives on
 *  the one holding its worktree (verbs.placement), whatever the default. */
export function runsHere(repo: RepoConfig, instance: string): boolean {
  return !repo.runsOn || repo.runsOn === instance;
}
