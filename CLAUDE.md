# Orca — durable brief for Claude

Read this first. It's the context that isn't obvious from the code.

## The problem Orca exists to solve

An engineer on a fast, high-PR-volume team drives features through a manual chain:
prompt a coding agent → open PR → watch CI/comments → fix conflicts → Slack the reviewers →
bump if it's been a day → merge. Every transition is hand-driven. **Orca automates the
connective tissue between "managing agents" and "managing PRs."**

**Orca launches Claude, Codex, or Cursor headless.** On create, the user selects a provider and Orca runs
`claude -p`, `codex exec`, or `cursor-agent -p` (using the CLI's existing login — no API key) in the new worktree, and shows a
status badge (running/done/error). Headless one-shot is the mechanism for the AUTOMATED board actions
(create, Address PR, Resolve conflicts on a local branch, Follow up, Slack, PR description) — they need the
structured outcome / portable transcript / run ledger, so **board automation is never routed through
tmux**. The card's **terminal** is now a conversation modal (the durable turns + a composer, see
below), not a live shell; a live tmux lane existed once and its backend is left dormant. For a quick
jump to a real terminal, "Copy CLI" still gives the provider-native resume
command to jump into an interactive session. When you
switch a card's agent (e.g. one model is maxed out), Copy CLI instead seeds a NEW interactive session
of the pinned provider with the portable transcript (written to a handoff file under the state dir,
never the worktree), so you keep prompting the new model in-context and the previous model is never
resumed. Same-provider follow-ups use the native session id. Cross-provider continuation starts a new native
session seeded with Orca's bounded portable transcript (instructions + final outcomes); files/git in
the shared worktree remain the source of truth. Each worktree is one feature/session, so Orca infers
native resume versus cross-provider handoff from the selected provider instead of exposing a chat-mode toggle.
The git change-summary poll shows commits as they land. Orca
then promotes the branch to a PR and drives it to merge with buttons.

(History: earlier slices deliberately did NOT run agents — the user reversed this. Slack
is an exact copyable message rather than a hidden Claude invocation, preserving provider isolation.
The principle that survives: Orca generates prompts / launches processes but hosts
no chat UI. Browser enrichment persists the small portable turn transcript and active provider/session
pointer; live worktrees, git, provider-native sessions, and GitHub remain the authoritative state.)

## Architecture

- **One Bun process** (`server/index.ts`, via `Bun.serve`) serves the built React SPA *and*
  a plain-JSON API. `Vite` is dev-only (HMR + proxy). The one streaming surface is the SSE turn
  stream (`/api/events`, ONE per tab, multiplexing every chat, the notification centre's pushes, and
  relaying the other instances' buses — a browser gets six HTTP/1.1 connections per host across all
  tabs, and a stream per chat starved the PR page's fetches) — everything else is request/response. **The API has no auth of its
  own**, so the listen socket is loopback by default (`ORCA_BIND`, comma-separated addresses). A deployed
  instance binds loopback PLUS its tailnet address (`127.0.0.1,<tailnet ip>`) and is reached from other
  machines only over Tailscale — never `0.0.0.0`. Loopback is not optional on the box: `bin/orca` and an
  Orca preview's Vite proxy (`/api` → `localhost:8787`) both find nothing without it.
  (History: a keystrokes-into-a-shell terminal WebSocket once made the loopback bind critical; the
  WebSocket is gone, the bind rule stays because the bridge runs agents with repo-granted authority.)
- **Why the process must exist:** a browser can't run `git worktree`, read a local diff, or
  start a dev server. The bridge does *only* what the browser
  physically can't, plus proxies GitHub so tokens never touch the browser. It is still not a
  "backend" in the app sense — no service layer, no ORM, no job queue. It owns exactly one piece
  of business state (the chat history, below) because that data exists nowhere else.
- **The chat history (`server/db.ts`, POSTGRES via `Bun.SQL`) IS app state — a deliberate reversal
  of the original "no DB" rule.** (History: enrichment lived wholly in `localStorage` and turns were
  recorded by the *browser*, from a poll — so a bridge restart, a closed tab, or a follow-up landing
  inside the 8s poll window destroyed the agent's response permanently. The turn is now written where
  the data already is: inserted at `launch()` with `status='running'`, completed in the exit handler.)
  Two tables: `workstream` (surrogate id; `(user, repo, branch)` is a *mutable pointer*, unique only
  while live, so renames and reused branch names don't collide) and `turn` (keyed by `run_id`, so a
  fast follow-up can't clobber its predecessor the way the worktree-path-keyed `runs` map did).
  **It is Postgres, not SQLite, because the database is becoming the shared source of truth for more
  than one Orca instance** (a cloud box and a laptop, each executing its own worktrees against one
  database) — which a file on one host cannot be. `Bun.SQL` ships with the runtime, so it costs no
  dependency. **Every table carries `user_id`** from the first migration: there is no auth yet
  (`db.currentUser()` returns a constant) and exactly one user, but retrofitting row-level scoping
  later would mean revisiting every query, so the column goes in while it is free. **A connection the
  remote Postgres dropped out from under us** (a laptop asleep long enough that it drops every pooled
  connection, not just `ERR_POSTGRES_CONNECTION_CLOSED` but a `pg_terminate_backend`-style FATAL too)
  **is reopened and the one query retried once** — every exported function routes through `withRetry`
  rather than hand-catching, so this lives in one place.
  **An UNREACHABLE database is a state, not a crash (degraded local mode).** The day the box hung, the
  laptop's bridge died at boot (`db.open()` ran migrations, the connect timed out, the process
  exited) and nothing ran for the whole outage. Now `server/index.ts` serves at once and does not await
  the database: `db.open()` is lazy with a bounded connect timeout (`ORCA_DB_CONNECT_TIMEOUT_S`, 5s);
  a refused/timed-out connect records `unavailableSince`, every later query fails FAST with
  `db.DbUnavailable`, and one background probe retries with exponential backoff (capped at
  `ORCA_DB_RETRY_MAX_MS`, 30s). Migrations, the boot-time reconcile and orchestrator recovery run on the
  first successful connect (`db.onAvailable`); a refused migration ledger still exits (`db.onFatal`).
  A dropped connection (`ERR_POSTGRES_CONNECTION_CLOSED`, SQLSTATE 57P01/57P02) is still `withRetry`'s retry, not an outage. If the reopened pool fails too, the database is marked down. SQLSTATE 57P03 (shutting down / starting up) is an outage, and `open()` NEVER keeps a pool whose connect or migrations failed (only `MigrationRefused` is final): 2026-11-26, a reopen during a Postgres restart kept its rejected `ready` and failed every query for 2 hours (docs/RECOVERY.md). The health watchdog checks `GET /api/health/db` (`SELECT 1`, 503 when down), never `/api/config`, which answers from the cached config. **Every background duty catches
  through ONE helper, `db.logUnlessDown(label)`:** a database error (`db.isDbError`) logs nothing, and
  any other error logs one `label: message` line with no stack. The `[db] connection dropped` line
  prints at most once per outage. Duties skip their work while the database is down (`primary.held()`).
  While down: the config is the last good one (`server/config.ts`: memory, else
  `~/.orca/config.cache.json` — tagged with a hash of the database URL, written only when it changed —
  else the checked-in file); reads degrade to empty plus a marker (`x-orca-database` header on every
  answer, `dbUnavailable: true` on an object body; a 503 where empty would mislead — writes, the
  orchestrator); `/api/health` and `/api/config` report `database: 'unreachable since <iso>'`.
  **Agents still run:** a turn's writes (start, steps, finish, check) and enrichment patches go through
  `server/outbox.ts`, which journals them to `~/.orca/outbox/<runId>.json` /
  `enrichment-<ts>-<n>.json` on `DbUnavailable` and replays them in order when the database is back,
  through the SAME idempotent queries (run_id / (run_id, seq) conflicts) — no schema change. A run with
  a journal keeps journaling until the replay drains it; each journal names its database (a hash), so
  nothing replays into another one. `/api/turns` merges the journal (and `/api/turns/local` serves only
  it); the chat shows "database unreachable — this conversation will sync when it is back". Placement
  falls back to this disk's worktrees when the inventory has no row, so local work is never forwarded
  to a box that is down.
  **Nothing is deleted — finished workstreams are ARCHIVED**, because the conversations most worth
  chaining from later are exactly the ones whose branches got merged and reaped. Granularity is
  prompt + final response + structured outcome (what you'd feed a model), NOT the provider's raw event
  stream — that's far larger, mostly tool output, and the provider already keeps it; `turn.raw_ref`
  points back at it. Migrations are numbered, append-only steps in a `migration` table — never edit an
  applied step, add another — and each runs in one transaction. **A step's identity is id + `name`**:
  the runner compares the recorded name with the code's before applying anything, re-runs an
  `idempotent` step recorded under a foreign name (so write steps `IF NOT EXISTS` wherever Postgres
  allows) and refuses to start on a non-idempotent one; `bun run db:check` prints the ledger,
  read-only. (History: two branches each took id 13; a branch's 13 reached the shared database
  first and main's `running_agents` column was skipped as "applied".) **Numbered steps are frozen
  at 18 (`LAST_NUMBERED_ID`); every new step is NAMED** — no `id`, `name: "YYYYMMDD-slug"` (the day
  you write it), `IF NOT EXISTS` throughout — and recorded in its own ledger, `migration_named`
  (name → applied_at). (History: parallel branches kept taking "the next integer" — 16, 17 and 18
  were reserved by hand across #152, #157 and #160.) Pending named steps apply after the numbered
  ones in NAME order, so two branches that never coordinated land in one stable order on every
  database. `checkSteps` (run at boot, and by the gate over `MIGRATIONS`) refuses a new numbered
  step, a malformed or duplicate name, a non-idempotent named step, and a named step that sorts
  before one above it in the array — code order IS apply order, so a step that depends on one it
  was rebased onto must be re-dated (today) to sort after it; an independent one may move above.
  **Compatibility:** an existing database keeps its numbered ledger (1–15 on the shared one; 17
  and 18 — #160 merged with its integer first — apply as numbered steps); the runner creates `migration_named` on first boot. A bridge still on
  older code reads only `migration`, so it never sees a row it can't parse. A database where a branch
  once recorded its step under an integer (a test DB with #152's 16) logs that id as unknown and
  re-runs the named step, harmlessly, because it is idempotent. **Rebasing an open PR that adds a
  numbered step (#152's 16 `attachment`):** drop the `id`, rename it
  `YYYYMMDD-<old name>` (e.g. `20261013-attachment`), append it after the last step in name order,
  and change any test that finds it by id to find it by name. **Workers: a migration name is reserved
  only by MERGING to main** — never point a running bridge or a test at the shared
  database from a worktree (a worktree's copied `.env` names it; `bun test` refuses any database
  that isn't a `tests/pg.ts` schema, and a worktree's bridge refuses to apply migrations unless
  `ORCA_ALLOW_WORKTREE_MIGRATIONS=1`). A history write must never break the
  run that produced it (`recordTurn` logs and swallows). The API is async throughout: `launch()`
  **awaits** the start write, because "the turn exists before the run can produce output" is the whole
  point of writing at launch; the finish write is fire-and-forget, tracked so `agent.flushHistory()`
  can drain it before shutdown closes the pool. A finished turn records **why** it ended as
  `stop_reason` (`shared/agent.ts` `StopReason`, Managed Agents' vocabulary): `end_turn`,
  `budget_reached` (the repo's `agentMaxBudgetUsd` → `--max-budget-usd`), `interrupted` (you stopped
  it; still resumable), `error`; `requires_action` is reserved for a run blocked on a tool
  confirmation. It is a column so a conversation list can filter on it, never a heuristic over the
  response text. The agent's process gets the bridge's environment **minus Orca's own secrets**
  (`agentEnv` in `server/agent.ts`) — a prompt injection that reads the environment must find no
  Slack token or database URL there.
- **Operational state dir (`~/.orca`, override `ORCA_STATE_DIR`) holds the on-disk state.** The
  database is not among it (see `ORCA_DATABASE_URL`), and neither are the per-run step transcripts
  any more (`server/transcript.ts` writes them to Postgres, so both instances can read them). The
  dir holds the *advisory*, per-host operational files: run **leases** (`server/lease.ts`: pid/runId/provider/
  branch/expiry, so a restarted bridge rejects overlapping agent runs and reclaims dead/expired
  ones), the **outbox** and **config cache** of degraded mode (above — NOT advisory: the outbox is the
  only copy of a turn until it is replayed, so a bad file is kept, never dropped) and the bounded **run ledger** (`server/ledger.ts`: counts/sizes per run for
  `/api/diagnostics` — never prompts, responses, logs, or secrets; it is NOT a transcript backup).
  The lease and ledger stay **advisory**: if a file is missing or unreadable, degrade (reclaim the
  lease, drop the record) — never refuse a legitimate run. The DB is not advisory — losing it loses
  chat history (git/gh/worktrees still hold the code, so nothing unrecoverable is at stake). The whole
  dir is kept OUT of every worktree so none of it can leak into a diff or PR body. Leases persist
  across shutdown by design (the bridge leaves agents running; the lease is how the restart sees
  them). For everything except the chat history, live system + git + gh remain the sources of truth.
- **Source of truth for lanes is the LIVE system.** Draft column is driven by
  `GET /api/agents` (git worktrees + in-memory run status); the PR lanes by `GET /api/prs`
  (`gh pr list --author @me`). **Enrichment** only decorates that live data with what
  git/gh can't recover — prompt, title, provider/session pointer, transcript, Slack timestamps — keyed
  by repo+branch. It lives in the DB (`GET/POST /api/enrichment`); `web/src/store.ts` keeps a
  synchronous in-memory **mirror** so reads stay sync during render, writes go through the server, and
  the agents poll re-hydrates. Writes still in flight are re-applied over a hydration
  (`pendingWrites`) — a poll that started before a write returns data predating it, and silently
  reverting `followSig` would re-fire a follower's action every poll. Rows are assembled from live
  PRs + worktrees, so enrichment with no branch behind it renders nothing; PRs/worktrees with no
  enrichment still render (incl. PRs not made by Orca). **There is no enrichment GC** — it existed to
  bound a 5MB localStorage bucket, and pruning is now the opposite of the goal. `localStorage` keeps
  only per-browser UI state (theme, composer drafts; the shell's repo, instance scope,
  sidebar collapse and palette recents, like the Agents list's sort and filters, go
  through `lib/persisted.ts` — `persistedAtom` / `usePersisted`, versioned `orca.ui.v1.<name>` keys
  (`persistedKey(name, repo)` for a per-repo value), a safe parse that falls back to the default, and
  a restored repo/instance the config no longer has reads as "all" (`validChoice`); reuse it for new
  UI state); a one-shot `migrateLocalEnrichment`
  hands any pre-DB blob (transcripts included) to the bridge on first load.
- **GitHub = the REST and GraphQL API over `fetch` (`server/github.ts`: a token per repo account from `gh auth
  token`, ETag reuse, rate-limit backoff, typed errors; only the auth flows, the identity lookup and `repo
  clone` still run `gh`); Slack = a direct `chat.postMessage`** from your identity using a user token
  (`SLACK_TOKEN`) — the ONE Slack path for every provider: deterministic, verbatim, instant, no model,
  no MCP (via `server/slack-api.ts`'s `postMessage`, reused by `/api/slack`). No OAuth app. A failed
  post surfaces as an error (never silently degraded), and the client copies the exact message to the
  clipboard so it can be pasted by hand. The message is the linked `#7 Title` (Slack mrkdwn for the
  post, rich HTML for the copy).
- **PR state is the database's; GitHub only feeds it** (Finn 2026-11-03: "the orca db is the source
  of truth and then we keep it up-to-date with the external integrations"). ONE sync job,
  `server/prSync.ts` (rules pure in `shared/prState.ts`, named step `20261103-pr-state`), reads
  GitHub and writes `pr_state` (one row per PR: state, draft, base/head, head sha, CI, review,
  mergeable, merged/closed at, title, url, the whole summary in `data`, `synced_at`) and `pr_sync`
  (per repo: when the open and done lists were read, the last error). Per repo: the open-PR search
  every `ORCA_PR_SYNC_MS` (60s), 3× as often with a running agent, a merge mark or a watched PR, 5×
  less with no open PR; the merged / closed lists every 5 min and at once when a PR leaves the open
  list (its end read by REST). Every reader reads the table (`prSync.openPrs`, `mergedPrs`,
  `donePrs`, `prByNumber`, `mergeGate`): `/api/prs` and the merged list, `orca board`, `orca send`,
  upkeep, cleanup, sweep, archive, auto-PR, PR screenshots, the merge queue, the `pr:` wakes. None of
  them calls GitHub. A write still goes to GitHub, and `gh.setWriteHook` syncs the repo at once;
  Merge and merge-when-green `prSync.refresh` the PR first. Events come from the diff of the old and
  new row (`prEvents`: merged, CI red per head, conflicts). Staleness is normal: a row older than two
  intervals carries `staleAt`, the card shows "Synced 12m ago", upkeep and followers skip it, the
  merge queue waits, cleanup and archive reap or delete only on a fresh open list (`openFresh`). The
  merge queue and the wakes tell the job what to keep fresh (`prSync.watch`). `ORCA_PR_SYNC_INLINE=1`
  (tests only, `tests/env.ts`) makes a reader sync first. The same pattern (integration → sync job →
  database, readers read the database) is the model for the other integrations later.
- **GitHub rate limits** (2026-11-02: the shared GraphQL budget ran out twice). A block is per token
  AND resource (`graphql` / `core` / `search`), so spent GraphQL never stops REST; a refused call
  checks a minute-old block (or a GraphQL `RATE_LIMITED` error) against the free `GET /rate_limit`.
  A rate limit only slows the sync: while GraphQL is spent, which PRs are open comes from REST (`GET
  pulls`, ETag) and each row keeps its CI, review and time. `/api/github/limits` feeds the "GitHub
  rate limited until HH:MM" banner (`GitHubLimitBanner`); `/api/diagnostics` counts calls per op
  (`gh.byOp`). A local verb (archive, hide, unhide, status, stop) never needs GitHub.

## Integrations (one path in, one path out)

`server/integrations/` is the channel layer (design: `docs/research/integrations.md`; how to write an
adapter: `docs/integrations/ADAPTERS.md`). Every event is a keyed envelope in `event` (`notify.emit`
writes one beside each NEW notification, same key). `subscription` rows plan `delivery` rows in the
same transaction; the dispatcher (primary only) claims them `FOR UPDATE SKIP LOCKED`, backs off 5 s →
1 h and marks a row dead after 6 attempts (`orca.integration.failed`, an `integration_failed`
notification). Adapters (`web`, `webhook`, `slack`, `discord`, `gmail`, `granola`, `linear`, `cloudflare`) start only on a primary bridge:
the one of `integration.instance`, or for Automatic (`*`, the default) the primary with the secret
that holds the row's lease (`status.auto`, 150 s, renewed each sync — the failover when it lapses). Secrets stay in env vars named `ORCA_SECRET_*` (stripped from agents) or in
Orca's secret store; a row holds only the name. **Any secret ref** — `secret_ref` and every config key
ending in `Ref` (Slack's `appTokenRef`) — may be
`secret:<name>`: the registry decrypts it into memory before `start` (`secretRefs.load`, one audit row
each), adapters read through `secretValue(ref)` (never `process.env`), a changed or deleted stored
secret restarts the adapter on the next sync (`stale`), and an Automatic row goes only to a primary
whose key decrypts it (`readable`). The Connect form's **Stored secret** Select writes it
(ADAPTERS.md section 14). An outside sender's message gets a grant (min of link level and person) that
rides `queued_message.grant_scope`: one grant per orchestrator wake, `orchestrator.tool` refuses
verbs outside it (`grantRefusal`), and such a wake has no shell. Levels, low to high (Settings
names in brackets, stored values unchanged): `notify` (Notify), `ask` (Viewer: read verbs, `post` on
its own link), `work` (Editor: spawn, send, address, status, pr-shots, preview, thread link, stop,
archive, hide, unhide and `merge --when-green` on the link's repos), `admin` (Admin: every verb on those repos,
plus `move`, `sweep`, `repo add`; named step `20261020-principal-link-admin-level` widened the
CHECKs), `full` (your own chat only). `status --clear-grant`, `notes set`, `preview
--push-to-template --confirm` and `handoff create` stay `full` at every level. Pairing approval
still gives at most `work`. **The admin rule** (Finn 2026-10-29: "ALL admins should have the same power"): a person whose
max level is `admin` gets `full` on any link (`effectiveGrant`): the wake is the owner's own chat (every repo
and verb, shell, `orca secret` too, no scoped mode) and keeps its reply target; `fenceExternal` says so in the
header. The dispatcher scrubs stored secret values from every channel post. A person below admin keeps the
link's level and repos; no owner flag. A workstream it spawns or steers
gets `grantScope` and runs in SCOPED mode (`agent.scopedRules`: `claude -p --permission-mode dontAsk`
plus allow and deny rules — files in the worktree, git and the toolchain, no secrets, no
`--no-verify`, no push to the base branch; never `bypassPermissions`, which approves everything).
Only a wake whose every message is yours clears it on a steer; `orca status --clear-grant` clears it.
**Account policy** (`docs/integrations/POLICY.md`, named step `20261024-integration-access-events`):
each `integration` row (one account; several per kind work) has `access` (`read` | `read-write`) and
`events` (`trigger` | `record` | `off`), defaults = the old behaviour. ONE check,
`integrationAccessRefusal`, at every door (publish, the dispatcher, a link's Test, `orca <kind>` via
`policy.useAccount`, which also takes `--account`); an undeclared verb is a write. `events` narrows
the link switches (`effectiveNotify`), never widens them. Adapters declare CLI verbs in `meta.verbs`.
**Every link notifies you AND the agent by default** (Finn's call): two Switches per link, **Notify me**
and **Notify agent** (`channel_link.notify_me` / `notify_agent`, named step `20261023-link-switches`,
true for old links too; `#420`'s `pairing` column is unused). The gate stamps them on the envelope
(`Envelope.notify`). Notify me: one `web` delivery (the bell), an Inbox row (hidden when off), and a
"notified" card in the orchestrator's chat for a message no agent took (`GET /api/inbox/notices`,
`withNotices`). Notify agent off: `planDeliveries` drops every orchestrator / workstream target
(`agentMay`), for known people too. Both off: nothing is recorded. **An unknown sender gets the
`notify` grant, which is READ-ONLY**: it wakes the orchestrator (`agentMay` lets a person under
`notify` through; a machine event under it still reaches no agent), every verb is refused (`post`
too), the wake has no `replyTo` and does not reset the wake count, and `fenceExternal` /
`GRANT_ALLOWS.notify` tell it to read, summarise and tell you, never act or reply. `ingest` returns
`"noted"` when no agent will answer (read-only or Notify agent off), so Discord opens no thread and
Slack tracks no thread. **Ingest makes no pairing code any more**: People (Settings) and Add to
person (`components/SenderPerson.tsx`, on an Inbox row or a chat card whose sender has no person)
are the manual way; an old pending code still approves. A notice's `conversation` id is stable, for a
later "tell me when they answer". A known person keeps their grant. The orchestrator
has `orca channels`, `post`, `thread link` and `ask-user`. A catch-all link (`*`) posts to any channel or thread the bot can see with `orca post --link <id> --channel <id> [--thread <id>]` (`catchAllPostRefusal`: a bare post is refused, an outside wake posts only where its message came from), so no channel link is made only to post. `orca post … --new-thread "<name>"` opens a named thread on the post even with Discord's `config.threads` off (only on request: the default is a reply in place); `--delete <message id>` deletes one message the bot posted (`Adapter.delete`, `caps.deletes`; a person's message is refused). Every `orca post` waits for its delivery (`postWait`) and prints the message and thread ids (`delivery.external_thread_id`, named step `20261023-delivery-thread-id`), else the delivery id. People are global: the Integrations page lists them first, with their identities on every adapter (`identity.name`, named step `20261020-show-identity-name`). A subscription's `digest_seconds` batches
its deliveries per fixed window (`delivery.digest_key`). `/api/slack` still posts at once as
you (`postAsUser`), not through the queue; `/api/orchestrator/event` stays for instance-to-instance
reports, scripts use a signed webhook (`/api/integrations/<id>/inbound`).
**Linear** (`adapters/linear.ts`, `docs/integrations/linear.md`) polls GraphQL with an `updatedAt`
cursor and your personal key (`ORCA_SECRET_LINEAR`), so it needs no public URL. An assignment, a
mention or another person's comment on your issue is `ext.linear.message` in the issue's thread
(`messageId` = the top-level comment); the place is `project:<id>`, then `team:<KEY>`, then `*`. It
has no `actor` (the link's level is the grant, no pairing); `Envelope.display` gives the activity row
its sender and the issue as the place. `orca post --reply` comments as you under that comment
(`parentId`); a thread-linked issue gets PR state. The card shows `last poll` (`lastPollAt`).
**Gmail** (`adapters/gmail.ts`, `adapters/gmail/{google,oauth,mime}.ts`, `docs/integrations/gmail.md`) is the
user's own mailboxes, READ ONLY, by ONE button: **Integrations > Connect > Gmail > Sign in with Google**
(OAuth code + PKCE; `meta.oauth`; no name, client or secret box — Finn's call). `start` with no id is a
NEW account: the pending state is cursor row `+new-<hex>:oauth`, and `finish` makes the row, named by
the address (id `finn-example.com`, `accountId`; `read` + `off`, `GMAIL_POLICY_DEFAULTS`; Automatic), or
reconnects the row already signed in to that address. Rename is the pencil on the card. The OAuth client is
a SERVER KEY, env only (`ORCA_GOOGLE_OAUTH_CLIENT_ID`, `ORCA_SECRET_GOOGLE_OAUTH`, optional
`ORCA_GOOGLE_OAUTH_REDIRECT_ORIGIN`; `oauth.resolveClient`). An old `googleOAuth` in the app config
or a row's own `clientId` / `secret_ref` / `redirectOrigin` is ignored with one log line.
Unset on the answering bridge, the Connect dialog shows one line + the setup doc (`meta.oauth.setup`,
filled per overview by `oauth.serverSetup`, which reads names only). The old IMAP/SMTP `email` adapter
is gone (its MIME parse moved to `gmail/mime.ts`). Scopes follow the row's
access (`gmailAccess`, the access policy's `access`; no field = read): read = `openid`, `userinfo.email`,
`gmail.readonly`; read-write adds `gmail.send`, and a switch to read-write shows "Reconnect to allow
sending", which asks Google ONLY for the missing scope (`consentScopes`, `include_granted_scopes=true`).
Never `gmail.modify`; nothing is marked read. The send verb is NOT built (`caps.outbound` false, `send`
refuses), so no reply path yet (Finn's call). `POST /api/integrations/oauth/google/start` answers the consent
URL for the page's `Origin`; Google sends the browser to `<origin>/api/integrations/oauth/google/callback`
(answered here, never forwarded, so a tailnet HTTPS name works). The origin is `redirectOrigin` (a
configured public base) else the page's Origin, and must be https on a domain name
(`connectOriginProblem`, shared with the card): never 127.0.0.1:8787, localhost, an IP or plain http,
which get "open the https address" (ORCA_SERVER_URL when set) and no sign-in button. The PKCE state is encrypted in cursor
row `<id>:oauth`; the refresh token is the stored secret `integrations/gmail.<id>.refresh_token`; access
tokens stay in memory. The client secret goes through the core's shared secret refs (`secretRefs`).
The client id is box config, never in the repo.
Events are the core's account policy (`docs/integrations/POLICY.md`; a new Gmail row is `read` + `off`
via `meta.policyDefaults`, verbs via `meta.verbs`): with events `off` the loop makes no Gmail call (it
rereads the row each tick, so the card's change applies at once); `trigger` / `record` poll the History
API from a `{ historyId, account }` cursor every `pollSeconds` (30, at least 10: `GMAIL_POLL_DEFAULT_S` /
`GMAIL_POLL_MIN_S`; a quiet tick is ONE users.history.list call; push by Gmail watch + a Pub/Sub pull
subscription is a documented later step). Gmail decides the `query` match (default `label:Orca OR to:<you>+orca@…`, plus `rfc822msgid:` of
each new mail), so other mail is read only as labels + Message-ID. Topic `ext.gmail.message`, channel =
sender address, thread = Gmail thread id. A refused refresh token is `reconnect needed` on the card and
is not tried again. `orca gmail search|read [--account <id or name>]` (`server/gmailTool.ts`; both READ
verbs, `GMAIL_VERBS`; the account by `policy.useAccount`) is your own chat only.
**Granola** (`adapters/granola.ts`, `server/granolaTool.ts`, `docs/integrations/granola.md`) is the
user's meeting notes, READ ONLY, by the REST API (`public-api.granola.ai/v1`; its MCP needs a browser
OAuth a headless box can't do) with a personal key (`Bearer grn_…`). The Connect form has ONE password
field (`meta.apiKey`): `saveIntegration` stores the value as `integrations/granola.<id>.api_key` and the
row names `secret:` it; Remove deletes it. New rows are `read` + `off`; the first Connect makes a Viewer
`*` link. With events on it polls List Notes by `updated_after` every `pollSeconds` (300, at least 60):
Granola lists a note only once its summary and transcript are done, so a note id seen for the first
time is ONE `ext.granola.note` (title, time, attendees, summary; place `folder:<fol_id>` with parents,
else `notes`). The cursor (`from`, `since`, `seen`, Granola's `page` at the 5-page cap) starts at the
first poll and survives a restart. In `TAKES_NO_POSTS`. `orca granola search ["words"] [--since 7d]
[--limit 10]` (List Notes has no text search: titles are filtered here) and `read <note id>
[--transcript]` (a 413 pages Get Transcript) are your own chat only; their output opens with an
outside-data line and a memory after them is untrusted.
**Slack** (`adapters/slack.ts`, `docs/integrations/slack.md`) is two-way AS YOU: the row's token is your
user token (`SLACK_TOKEN`, xoxp) — the ONLY token (Finn's call: no app-level token, no Socket Mode
setup). Inbound POLLS every `pollSeconds` (60): DMs and group DMs by `conversations.history` (hot ones
each poll, quiet ones in turns, `historyBudget`), mentions by `search.messages` (5 min overlap), thread
replies by `conversations.replies`; one JSON cursor in `integration_cursor`; a 429 ends the poll.
Socket Mode is optional, only with `SLACK_APP_TOKEN`. In: another person's mention of you, a DM
(place `im`), a group DM (`mpim`) or a reply in a thread Orca talks in; your own messages never. Out: only when the
orchestrator posts — a user id is a DM opened first. `postsAsUser` keeps the core from posting by
itself there (no pairing code). `orca slack conversations|read|search|post` (`server/slackTool.ts`)
is your own chat only.
**Cloudflare** (`adapters/cloudflare.ts`, `server/cloudflare.ts`, `docs/integrations/cloudflare.md`) is an
inbound-only adapter plus the `orca cloudflare` verb. No webhooks (the bridge has no public address): every
`pollSeconds` (120, at least 30; at most 10 deployment reads a tick, a 429 ends the tick and doubles the
next wait up to 15 min) it reads the audit log since a cursor, Workers and their deployments, custom domains and each
Worker's error rate, and hands in ONE envelope per topic and place (`ext.cloudflare.audit|dns|deploy|worker|
domain|errors`, place `zone:<name>` with parent `account`). Its whole state is one JSON value in
`integration_cursor`. The first Connect (`registry.onConnect`) makes a Viewer `*` link and the orchestrator's
subscriptions (deploys as an hourly digest). It leaves out Orca's own confirmed writes (stored by `orca
cloudflare … --confirm` as cursor row `cloudflare:own-writes`) and the deploy actors' audit entries (default
`github`). `caps.outbound` is false: `orca post` to it is refused (`outboundRefusal`). The token is its secret_ref
(default `ORCA_SECRET_CLOUDFLARE`, or `secret:<name>`, below). The verb reads the same token and
the accounts of `config.accountIds` / `config.accountId` (one id or a comma list), else the env
(`ORCA_CLOUDFLARE_ACCOUNT_ID`), else every account the token sees (`GET /accounts`): ONE connection
covers many accounts. `--cf-account <name or id>` picks one inside it (`--account` still picks the
connection); with several and no flag a list read shows each account, a Worker or zone verb finds its
account, and rollback / delete / domain remove refuse (`Scope` in `server/cloudflare.ts`). The cursor
is `{ v: 2, accounts }` (a v1 cursor carries over with one account) and each event names its account. Reads cover Workers, deployments, versions, routes,
domains, Pages, R2, D1, DNS, analytics and the audit log. The writes are `rollback`, `delete`, `route
add|remove`, `domain add|remove` and `dns add|remove`: a dry run without `--confirm`, a check of the target,
a `[cloudflare]` log line with it, and your own chat only. ONE table, `CLOUDFLARE_VERBS`
(`shared/integrations.ts`, the adapter's `meta.verbs`), says read or write for every verb (unknown =
write): the grant check and the account policy (`policy.useAccount`, `--account`, Access) read it. The
verb's token comes from `policy.accountEnv`, which reads a stored `secret:<name>` that `useAccount`
loaded (`secretRefs.ensureLoaded`). No Cloudflare-only access or event switch: quiet = the account's
Events "Inbox only". No command uploads Worker
code: new Workers come from the repos' deploy pipelines. A 401/403 names the token permission it needs
(`PERMISSIONS`).

## Server keys (env only)

A credential Orca itself owns — Google sign-in's OAuth client, Discord's bot token, the webhook
signing secret, Slack's `appTokenRef`, the voice key — comes ONLY from the bridge's environment,
never Settings, the app config or the secret store (Finn 2026-10-27). ONE table, `shared/serverKeys.ts`
(`SERVER_KEYS`). A missing variable disables that feature only: `/api/config` answers `serverKeys`
(`{ configured, needs }` per feature), Settings > Server keys is read only and greys it out, and
the overview's `meta.serverKey` greys out the kind in Connect. An old stored value is ignored with
one log line (`retiredGoogleOAuthNote`, `serverKeyRow` in the store's row mapper); a save of a
`secret:` ref for one is refused (`serverKeyRefusal`). User-side keys (Granola, Cloudflare, Linear,
the Slack user token, Gmail refresh tokens) are NOT server keys. Docs: docs/SETUP.md "Server keys".

## Forms in the chat and the secret store

`orca ask-form --title … [--intro …] [--scope s] --fields <json|@file>` (`server/forms.ts`, rules
pure in `shared/forms.ts`, table `form`, named step `20261023-forms-and-secrets`) asks the user for
structured data. The tool prints `orca-form://<id>`; `/api/turns` links it like a handoff pack
(`forms.linkTurns`, `turn.forms`) and the chat draws `FormCard` under that turn. A channel gets only
the title and a link to the Orca chat (`formChannelText`, an `orca.question` event), never a field.
The submit (`POST /api/orchestrator/forms/<id>/submit`) stores each `secret` field and wakes the
orchestrator with the rest as JSON, a secret as `{ name, stored: true }` (`splitAnswers`).
The secret store (`server/secrets.ts`, tables `secret` + `secret_use`) holds AES-256-GCM ciphertext;
the key is `ORCA_SECRETS_KEY` (in `ORCA_SECRETS`, so no agent has it) else `~/.orca/secrets.key`,
made on first use. `orca secret list|pipe|env|delete` (owner only) gives a value to ONE command run by
the bridge; one audit row per use. `orca spawn|send --secret <name>[=VAR]` puts a value in ONE worker
run's env (`LaunchOptions.secrets`, names only, also in a queued row's `reply_to.secrets`). The user
sees a value only through `POST /api/secrets/reveal` (`server/secretRoutes.ts`: Origin + `Sec-Fetch-Site:
same-origin` + the terminal's owner check, never forwarded): Settings > Secrets' Reveal, and the card
of `orca secret show`, whose tool result holds only a signed token (`shared/secretShow.ts`). A
`public` secret (named step `20261110-secret-public`; `orca secret mark`, the Settings switch, a form
field's `"public": true`) is skipped by `scrub`; channel posts use `scrubAll`, which masks it too. `secrets.scrub` replaces every stored value in tool output,
transcript steps, turns (also the outbox) and outbound channel posts. The composer's paste guard
(`shared/secretGuard.ts` `secretFindings`) holds a key-like value with "Save as secret" / "Send
anyway". An integration's secret ref may name a stored secret (`secret:<name>`, Integrations above);
`ORCA_SECRET_*` variables still work. Details and limits: `docs/secrets.md`.

## Multi-repo (aggregated)

**Two GitHub accounts on one board** (a work account and a personal one for weekend repos): no
second instance, no switcher. `gh` holds several signed-in accounts per host (`gh auth login`
twice) with one active; a repo pinned to the other by `githubUser` in its RepoConfig gets that
account's token as `GH_TOKEN` in every process Orca runs under its paths — `gh`, `git -C`, agents,
previews (`server/env.ts` `githubEnv`, laid in by `runCmd`, `agent.launch` and `preview.start`;
the map is refreshed whenever a config becomes current). `GH_TOKEN` overrides the active account
for `gh` and for git's `gh auth git-credential` helper, so `@me`, PR creation, merges and pushes
land on the right account. Commit identity rides along as `GIT_AUTHOR_*` / `GIT_COMMITTER_*`: the app config's
`githubAccounts[login]` `{ name, email }`, each missing field from the account's GitHub profile
(`gh api user`: its name; its public email, else GitHub's noreply address) — no per-clone
`git config`.
Unset, nothing changes. The repo switcher shows `owner/name` once the repos span more than one
GitHub owner (`repoLabel`; `owner` on `/api/config` from origin). **The orchestrator can set a
repo up itself** (`orca repo list` — every repo each signed-in account can see; `orca repo add
<owner/name> [--on <instance>]`, `server/repos.ts`, the `/api/repos/add` route on the target
instance): clone under `ORCA_DEV_ROOT` with the account whose login is the owner (else the active
one), append a RepoConfig (default branch, `.worktrees`, `runsOn` that instance, `githubUser` when
the owner is a non-active account, no previews), save. Previews and `checkCommand` remain a hand
edit in Settings.

**The GitHub section of Settings** (`/settings#github`, the old `/github` redirects; `GitHubSection` in
`views/Pages.tsx`) shows one row per `gh` account signed in on THIS host (`GET /api/github/accounts`,
`repos.accountsHere` — per host, like `/api/usage`): the login, an `active` pill, the identity its
commits carry (`commits as Name <email>`) and the repos that use it (`repos.accountRows`: a repo
with no `githubUser` uses the active login). Name and email are editable per row; Save writes
`githubAccounts[login]` to the shared config (`POST`, `repos.setAccount` over the pure
`repos.withAccount`: trimmed, `""` clears a field, an empty entry is dropped), so an empty field
falls back to the GitHub profile. The only setup is `gh auth login` in a terminal — a device-code
flow Orca does not wrap.

`orca.config.ts` holds `repos: RepoConfig[]` (each with repoPath/worktreeRoot/baseBranch/
previewServices/slackChannel) + global portRange/staleHours. Every repo-scoped API call names
its repo (`?repo=` on GET, `repo` in POST body; server resolves via `repoOf`). The board shows
**all repos aggregated** — the store polls each repo and `useWorkstreams()` builds unified
rows tagged by repo (each row carries `repo`; actions use `row.repo`). Enrichment is keyed
`repo::branch`. The New-draft box has a repo **dropdown**; cards show a repo tag.

## No live terminal

There is deliberately no tmux/xterm lane. One existed per card (deleted as unused) and came back
once for the orchestrator's window (#96: Claude Code's TUI in tmux, streamed over a WebSocket) —
the user found it didn't work for them and had it reverted the next day. The orchestrator's panel
is the chat panel over its recorded turns; a wake is `claude -p --resume` on its session.

**One exception: the instance web terminal** (`server/terminal.ts`, `components/InstanceTerminal.tsx`).
It is a shell on a MACHINE, not a lane for a card: xterm.js over one WebSocket (`/api/terminal`) to a
real PTY (`Bun.spawn({ terminal })`, no library). The shell runs as the service user, in its home,
with `agentEnv()`. Its first use was `gh auth login` for a second account from the phone. The UX (v2;
Finn did not like #265's bare panel off an instance card):
- Entry: Settings → Instances. Each machine's row has the on/off Switch and Open terminal. A disabled
  Open says why on the row (`terminalBlocked`): off, no address, or a page on loopback.
- It opens like the orchestrator: the shared `SidePanel` (`components/SidePanel.tsx`, the same
  header, width rules and left-edge resize; width `orca.ui.v1.terminalWidth`). On a phone it is a
  full page with Back, swiped right to close. One right-edge panel at a time: each hides the other.
- It is mounted at the app's root and stays mounted while closed, so sessions survive navigation.
  Tabs: one per session, labelled with the machine (`terminalTabLabels`), + opens a new one on a
  chosen machine. Only a tab's ✕ ends a shell. The state is pure (`terminal*` in `workstream.ts`).
- The app theme and mono font (13px, 14px on a phone), the chat's padding, a status dot (connecting,
  connected, reconnecting, closed) and Reconnect. A dropped open session retries 3 times
  (`terminalRetry`); a server refusal is final. A phone gets the extra-keys row as shadcn buttons.
- Keys in the screen belong to the shell: the global shortcut listener skips `terminal-screen`.
Rules:
- It is OFF unless `terminal[<instance>]` is `true` in the app config. Only the Settings row sets it
  (`POST /api/config/terminal`). A pasted config document keeps the stored value.
- Each machine serves only its own shell. The browser connects to that machine's bridge directly
  (`terminalTarget`, addresses from `/api/config`'s `instanceUrls`, or the switcher's base). A bridge
  NEVER relays a terminal to another box (box-to-box traffic is blocked on purpose): a request that
  names another instance closes with `CLOSE.elsewhere`.
- Owner only: loopback, or an UNTAGGED tailnet user device (`tailscale whois`) of the owner. On an
  untagged machine that is the same Tailscale user. On a tagged box (`tag:orca`, whose own user is
  `tagged-devices`) it is a login in `serverSwitcher.allowedLogins`; with none named, nobody.
- The Origin must be a known Orca page: the host itself, an `instances` address, or a server the
  switcher lists (`trustedOrigins`). A local proxy's `x-forwarded-for` is the caller that is checked.
- At most 2 shells per instance. No input for 30 minutes closes the shell. The PTY closes with its socket.
- Start and end are logged (who, instance, time). Keystrokes and output are never logged.

## Handoff packs (one Orca server to another, by the browser)

The boxes cannot reach each other (the ACL blocks box-to-box traffic). The user's browser talks to
both, so it carries the pack (`server/handoff.ts`, `views/Handoffs.tsx`, table `handoff`, named step
`20261017-handoff`).
- A pack is a title, a message for the target's orchestrator and files. The file bytes are rows of
  `attachment`. Chats become markdown transcripts.
- Make one with `orca handoff create --to <server> --title … [--message …] [--file <path|id>]…
  [--chat <id>]…`. `orca handoff list`. The card menu has no Hand off… item any more (removed in the menu redesign).
- The Handoffs page (`/handoffs`, nav item after Integrations, `G K`) shows each pack in full: the exact message and every file.
- The orchestrator's chat shows the same row (`HandoffWidget`) under the reply of the turn that made the pack, with Send, Delete and Open on the Handoffs page. The link is the id: `orca handoff create` prints `orca-handoff://<id>`, and `/api/turns` reads it from the turn's tool results (`handoff.linkTurns`, `turn.handoffs`). Never match by time.
- Send is the ONLY way out: a click, a confirm with the file list, GET `/api/handoffs/<id>/export`
  here, POST `/api/handoff/import` on the target, POST `/api/handoffs/<id>/sent` here.
- The import stores the files as attachments and queues ONE message to the target's orchestrator:
  `[handoff from <source>] <title>`, the message, the file list. A pack id seen before is a no-op.
- The Handoffs nav item has a count badge (`HandoffsBadge`, `lib/handoffBadge.ts`, `GET /api/handoffs/badge`):
  outgoing packs made here and not sent — the only ones waiting on the user's own approval. A
  received pack needs no approval, so it never counts. The phone shows it in Settings → Navigate.
  Send or delete clears an outgoing pack. (History: it briefly also counted a received pack not yet
  seen; Finn asked for outgoing-only.) `handoff.seen_at` (named step `20261020-handoff-seen`) and
  `POST /api/handoffs/seen` stay: opening the page still marks every received pack seen, for its own
  "new" tag on that pack's row — unrelated to the badge now.
- Safety: 10 MB a file, 25 MB a pack. The secret scan (`scanSecrets`: Slack, Anthropic, GitHub, AWS
  keys, private key blocks, `PASSWORD=`) blocks the export AND the import, and names the line only.
- The import route needs an Origin header, and loopback or a Tailscale user device (the switcher's
  whois, `importCallerVerdict`). It runs that whois even for a same-origin call.
- The word "handoff" also names the cross-provider seed file (`writeHandoffFile`). They are different things.

## The one board & model

**The console is Vercel's, copied outright** (Finn's re-brief after the first, swimlane-ish
overview: "copy the design theme of Vercel completely and reuse all of their design decisions").
Theme: Geist Sans/Mono (a Google Fonts `<link>`, no dependency), softened Notion-style, pulled back
to a middle ground between Geist's flat grays and a first, too-soft pass after review (#134) —
`#f9f9f8`/`#fff` light and `#111111`/`#161616` dark, translucent hairline borders rather than flat
gray, the Geist grays elsewhere, 1px hairlines, no card shadows, `#0070f3` as the one accent,
status dots and pills as `--geist-*` tokens — all CSS variables in `styles.css`, so every component
inherits it. **Surface rules — read `docs/design/surfaces.md` before you touch a fill, border or
shadow** (four levels: frame, page, raised, overlay; a header shares its body's surface; the composer
is raised; `tests/surfaces.test.tsx` guards it). In short (Finn found the first pass heavy-handed;
`tests/console.test.tsx` asserts them on every page): 1px hairlines only, never 2px; rows use dividers, never a box inside a
card's border; 8px cards (`rounded-lg`), 6px controls (`rounded-md`); 13px body / 12px meta; icons at
1.5 stroke (a global `svg.lucide` rule); NO shadows except Geist's menu / modal tokens
(`shadow-menu`, `shadow-modal`) and the orchestrator's side panel (`shadow-modal`); badges are tinted fills
with no border; buttons are Geist's three — primary (inverted; Merge too), secondary (hairline),
tertiary (ghost: every icon-only row / toolbar button). Single-line truncation is always Tailwind's
`truncate`, never a wrapper: `OverflowText` (mounted once in `App`, `lib/marquee.ts`) scrolls any
overflowing `truncate` on a mouse hover, start to end and back; reduced motion gets a `Tip` with the
full text; a phone taps to expand (`expandTruncatedOnTap`). The agent page's conversation runs
full-bleed in its card and follows the page's theme (`.log-themed` remaps the terminal palette in
light mode). Every conversation — the agent page's Chat tab, a card's modal, the orchestrator's panel
and page — is ONE `ChatPanel` in ONE styling (bubbles; replies under the agent's name, `author`
"Orchestrator" for it); only `size` (page | panel) and the composer's wiring differ. Shell (`components/Shell.tsx`): a collapsible left sidebar (instance switcher
all/local/cloud scoping the pages, Find — the `F` key — which filters Agents, the nav Tasks (`/`, the home page) / Overview /
Agents / Previews / Integrations (`G I`) / Handoffs / Settings, then **Add New** as the last action, above the divider — a modal `<dialog>` holding the New-draft box
(`C` opens it; it is the portal container for the composer's selects, since a modal leaves the rest
of the page inert; sending closes it and leaves "Sent to … · Undo" for 6s; the typed draft persists) — and
below it the profile button on one thin line — the Tailscale login `tailscale serve` names the
caller (its `Tailscale-User-Login`/`-Name`/`-Profile-Pic` headers, read only when the request
reached this bridge over loopback — a tailnet peer hitting the tailnet-bound socket directly could
set them itself), with the picture as the avatar and initials as its fallback; else "You" with a
generic icon (local dev, a tagged device, an older server) — with the collapse toggle;
collapsed it is one icon column, expand toggle above you; off-canvas when narrow; `⌘B` / Ctrl+B
toggles it, remembered) and a top bar (repo switcher, breadcrumb, and **Ask the orchestrator** at its
right on every page — Vercel's "Ask AI", as a BUTTON: it opens the orchestrator's side panel with its
composer focused. It was a text box whose keystrokes carried into the composer; the quick-ask pill
below now covers "fire off a line"). **The quick-ask pill** (`components/QuickAsk.tsx`, the `A` key):
a small "Ask · A" pill at the bottom centre of the page card (its strip is absolute in
`shell-card`, so it moves with the card edge in every frame of a dock slide, a nav change or a resize) on every page (desktop; below md the phone's bottom
bar has the orchestrator instead) MORPHS (one surface: width, height, radius; instant under reduced
motion) into a box for messages to the orchestrator with no history — "Ask the orchestrator...", a
textarea three lines tall that grows to a cap (a JS fallback where `field-sizing` is unsupported), no ✕. Its input
IS the shared `ChatComposer` (`variant="quick"`, never a fork), so the `@` PR picker, attachments,
paste, Enter or ⌘/Ctrl+Enter sends / Shift+Enter breaks the line and focus are the chat composer's; the
picker is portaled out of the surface's `overflow-hidden`. A pointerdown outside the box closes it like
Esc (the draft is kept) — not one in the box, in the `@` picker or a Radix popover, nor while "Sent"
shows. The agent icon sits top left with the text
the whole width beside it; the row below is every composer's toolbar — the orchestrator's model picker
and context ring (`ChatControls`, fed by `useOrchestratorState`, the side panel's own status poll, so a
model change there is the panel's), the "Sent · Open chat" receipt, attach, and a Send button
carrying the `send` keycap. Only its look differs from the panel's composer. Collapsing keeps the box's contents mounted through the morph —
faded, inert, pinned at their width — and the pill fades in after (`MORPH_MS`); swapping them at once
made the exit janky. A send is optimistic: the box clears and stays open, a brief "Sent · Open chat" fades, and
the POSTs are chained so quick sends arrive in order (a busy orchestrator queues them); a failed send
gives the text back. Every orchestrator sender (quick-ask, the panel's and the phone page's composer, the New-draft
box) goes through ONE outbox (`lib/orchestratorOutbox.ts`), which the panel draws as `sending…` at once
and drops only after re-reading its newest page and queue — a message queued behind a busy wake
publishes no event, so the panel (mounted while closed) once showed it only when the wake ended. The top-bar button and the phone's bottom bar (never the pill) carry the orchestrator's
**activity dot** (`ActivityDot`: pulsing while a wake runs, lit once one finished while the panel was
closed, cleared when it opens), fed by ONE subscriber (`useOrchestratorActivity` in the Shell: a
status read on mount, then one per `turn` event on the tab's shared stream — no poll of its own).
**Keyboard** (`lib/shortcuts.ts`: ONE table + a pure matcher; ONE listener, `Shortcuts` in
`components/CommandPalette.tsx`): `⌘K` / Ctrl+K the command palette, `C` New agent, `O` the
orchestrator, `A` quick ask, `F` Find, `⌘B` the sidebar, `?` the shortcuts sheet, Esc closes the
overlay (the quick-ask box first, then the panel) — with none open it blurs the focused text field
(`escapeBlurTarget`), after anything that took Esc first (the `@` picker, a menu, a native dialog). Letters
and ⌘B never fire in a field or inside a modal dialog (they'd eat a keystroke of the message); ⌘K and
Esc fire everywhere. **Every open path goes through `openOrchestrator`** (`lib/orchestratorOpen.ts`): the composer focuses
in a layout effect in the commit that opens it, and keys typed before that are held by a short
typeahead and forwarded in order (typing "Sometimes" straight after O once gave "ometimesS").
**O, not ⌘J**, for the orchestrator: ⌘J / Ctrl+J is the browser's Downloads
(Chrome on Windows/Linux, Firefox), and a bare letter can't clash with a browser or a composer; from a
field, ⌘K → "Open orchestrator" is one key more. The table also feeds the tooltips, the palette's
hints and the `?` sheet, so a key can't be documented in one place and bound in another. **Every
visible hint is the ONE keycap** (`components/ui/kbd.tsx`: `Kbd`, `KbdGroup`, `<Shortcut id>` from the
table with ⌘ on a Mac / Ctrl elsewhere, `MenuShortcut` for a menu's or palette row's right-aligned
slot) — a fixed-height, `self-center` chip, never an ad hoc `<kbd>`; the profile menu lists Command
palette and Keyboard shortcuts with theirs. **The
palette** (⌘K, a native modal `<dialog>` with `shadow-modal`, like Add New): fuzzy search over
workstreams, PRs, pages and actions (New agent, Open orchestrator, Toggle sidebar, switch repo /
instance, Start preview for the workstream whose page you're on); ↑/↓ wrap, Enter runs; empty, the
recently run items lead (persisted); a query with no good match can always go to the
orchestrator as a prefilled message (offered last, never above a match). Ranking is pure
(`lib/palette.ts`). The overlays' open state is jotai atoms (`lib/atoms.ts`), so a key, a button and
the palette open the same one. **Previews** is a page (running previews with Open / Stop, and Test
master per repo); its nav item carries the badges the old header buttons had — the running count
and a spinner / dot for a base-branch preview — from one shared `/api/previews` poll
(`usePreviewList`). The
orchestrator's side panel is rendered outside the shell (`App`'s `OrchestratorPanel`). Building blocks (card, ring,
status dot, pill, details grid, line chart) are `components/console.tsx`.
- **Overview** (`/overview`, `views/Overview.tsx`; `/` is the Tasks page since task-first phase 2): a Usage card — Claude per window as ring + value / limit
  rows (the fleet, every hydra login on expand) and Codex; it REPLACED the header usage meter — one
  card per machine (`views/Vitals.tsx`: a details grid plus CPU % / memory GB line graphs over
  6h/24h/7d from `/api/health/history`; it replaced the header's cloud chip), ONE Agents card with
  the four numbers (running, needs attention with its reasons, open PRs by state, merged today —
  each opens the Agents list filtered to exactly that), and Recent activity. **Needs attention**
  (`attentionReasons`): check failed, conflicts, CI red, changes requested, a run error or stop, or a
  message held behind a run that isn't coming (`/api/agents` attaches each branch's undispatched
  count, `db.queuedCounts`). The Usage card's per-login breakdown is a remembered toggle (the
  chevron at its foot or its header row, `orca.ui.v1.usageExpanded`); each machine card's range is remembered per machine (`orca.ui.v1.instanceRange:<instance>`). The first cut's
  separate Awaiting-you tiles were dropped as redundant. **Loading states are skeletons, not text**:
  the Agents card's four stat tiles (`StatSkeleton`), the Usage card's rows (`RowSkeleton`) and each
  machine's CPU/memory graphs (`ChartSkeleton`, `components/console.tsx`) render placeholders sized
  like the real content — nothing shifts once the first poll lands. "Not loaded yet" is tracked
  SEPARATELY from "loaded, genuinely nothing" (`useWorkstreamsLoaded` in `store.ts`,
  `useUsageLoaded` in `lib/vitals.ts`): both `useWorkstreams()` and `useUsage()` read `null`/`[]` for
  either case on the wire, which the skeleton can't tell apart from the real value alone.
  **A failed poll keeps the last good value** (the store's `keepGood` for the agents / PRs / merged
  streams, the machine card's history and ring in `lib/vitals.ts`): storing the empty fallback made
  rows, counts and graphs vanish for one cycle and come back — the Overview's flicker.
- **Agents** (`/agents`, `views/Agents.tsx`): Vercel's Deployments list — one **filter dropdown**
  per family (a shadcn Popover of Checkbox rows; the trigger shows the family and how many choices
  are on, the popover a Clear for that family; on a phone the Filters sheet lists them inline)
  (State: Open PRs, Verified, Mergeable, Merged today, Merged this week — a rolling 7 days, so the
  board fetches a week of merged PRs and `mergedToday` keeps the today-only views today's — Not
  merged; Activity: Running, Needs attention; Repo: one per repo; AND across groups, OR
  within one, each with its count) held in the URL query (`?status=attention&pr=open`,
  `parseQuickFilter` / `quickFilterQuery`), so a filtered view is a link and the Overview's numbers
  open exactly their chips. The Mine/Orchestrated and per-instance pills were dropped as redundant
  with the row's own orchestrated badge and instance column — their `by`/`on` URL params and pure
  filtering logic still work for a link someone already has, just with no pill to toggle them.
  search, sort; one ~56px row per workstream (repo
  icon + title, latest instruction, status dot + duration, state pill, CI/conflict badges + the
  review cluster, PR, branch, instance, updated, the model as avatar); every action in the trailing
  ⋯ (`WorkstreamActions menuOnly`). There is no List | Board toggle any more: the list only. The
  Workstream column takes the rest (`minmax(0,1fr)`); every other column is as wide as its widest
  cell (`data-col-part` pieces, measured in a layout effect before paint, `useListLayout`), packed on
  the right. There are NO fixed breakpoints: as the LIST narrows (its own width, so the docked panel
  counts), `listLayout` folds Status into the subline, then Checks & review into the PR cell, then
  the PR, each only when the title would drop under `LIST_TITLE_MIN_PX` (280); past that rows stack as
  on a phone (re-measured via `afterDockMotion`). Subline items
  that do not fit leave it behind a `+N` chip (`sublineOverflow`); its popover lists them (hover on
  a mouse, tap on touch, never opens the row). A stacked row has no instruction line.
- **Agent page** (the existing `/{repo}/prs/:n` and `/{repo}/local/:branch` routes,
  `views/AgentPage.tsx`): ONE compact sticky header row (`AgentHeader`: repo / title, status, branch
  or PR link, the actions) with the tabs Overview | Chat | Files | Preview directly under it, flush
  under the top bar (which is opaque), so the Chat tab's conversation gets the rest of the viewport
  (`CHAT_FILL_HEIGHT`); a Details card with
  the failure box where Vercel shows "Build Failed" (`agentFailure`: the run's error, else the
  failed check), Created / Status / Duration / State / Model / Instance / PR / Preview and the
  Source (branch → base, latest commit); then the conversation where Build Logs sit (`ChatPanel
  logBar`: timestamped, tinted turns and the composer, full-bleed to the viewport's foot — no toolbar;
  the error / warning counters and Find in chat were removed as unclear).
  A PR's Overview then has Review, **Checks** (no tab of its own any more: failing, then running,
  passing + skipped folded into one expandable line — `checkGroups`), Description and the
  **Conversation** (`prConversation`: chronological like GitHub, a counts line + Jump to unresolved,
  resolved / outdated threads on one line, long bodies behind Show more, bots in ONE folded row).
- **Settings** (theme, the read-only config, then the **Repos** and **GitHub** sections,
  `#repos` / `#github`) and **Integrations** (its own nav item). There is no Usage page: the
  Overview's `UsageCard` has every hydra login behind the one remembered chevron
  (`orca.ui.v1.usageExpanded`). Old URLs redirect (`REDIRECTS` in `lib/route.ts`): `/repos`,
  `/github` → Settings' sections, `/usage` → Overview, `/settings/integrations` → `/integrations`.
Every number is a pure derivation over the assembled rows (`workstream.ts`: `overviewStats`,
`attentionReasons`, `filterRows`, `sortRows`, `recentActivity`, `usageGroups`, `rowDuration`,
`repoSummaries`, `agentFailure`) — no endpoint of its own, so the views can't
disagree. Usage, health and health history are one shared poll each (`lib/vitals.ts`
`sharedSource`; history only while a card shows it). Each PR row also carries a **review cluster**
(approvers, `N unresolved`, a severity dot) and the PR page a **Review panel** — `reviewDigest`
over `GET /api/prs/:n/review-signal`, fetched lazily per rendered PR (`store.useReviewDigest`).
**The phone** (below md, 768px — `lib/viewport.ts` `useNarrow` / Tailwind `max-md:`, so nothing changes
at desktop widths): a bottom bar (Menu · Agents · New agent · Orchestrator) replaces the top bar's Ask
box; Agents rows stack with every action in the one ⋯ and the chips + sort in a Filters bottom sheet;
the orchestrator, the terminal and Add New are full-screen `sheet`s sized to the visual viewport
(`--vvh`, so the composer clears the keyboard; no resize / PiP; the quick-ask pill is hidden — the
bottom bar's Orchestrator carries its dot); small menus and selects (the repo switcher, the server
menu, the profile menu, the model picker…) anchor under their trigger as on desktop, and the top bar
stays put while one is open (Finn found a bottom sheet for them jarring; `styles.css` keeps Radix's
scroll lock from making the body a scroll container, which scrolled the sticky bar away). Only the
large menus are a `BottomSheet`: the Agents Filters sheet, and a workstream's ⋯ (Agents row, agent page header) opens a real `BottomSheet` of large icon rows,
the SAME items fragment as the desktop dropdown (`WorkstreamActions`' `Item`/`Sub` switch on a
context), and only on a tap: a long-press / contextmenu never opens it (it popped while scrolling),
nor a touch's contextmenu on desktop rows; inputs are 16px, touch targets 44px, Enter on a touch screen
is a newline. A `BottomSheet` slides up on the sheet spring and down before it closes (reduced motion:
instant), with a haptic tick. **Every drawer and sheet dismisses by a swipe toward the edge it comes
from** — ONE hook, `useSwipeToDismiss(edge, …)` (`lib/gestures.ts`; decisions pure in `workstream.ts`
`swipeOffset` / `swipeArm` / `swipeDecision`): its header follows the finger, and its scrolling body
joins in only when the move is mostly along that axis and the content is at its start. Bottom sheets,
Add New and the image lightbox (header + body), the terminal (header only: its chat scrolls) swipe down;
the orchestrator's right-hand panel swipes right on a touch screen only. Pull the Agents list down to
refresh. It installs as a PWA
(`web/public/manifest.webmanifest`: round icons plus a full-bleed maskable one, New agent /
Orchestrator shortcuts as `/?open=…`). `vite build` writes `version.json` and `sw.js` (from
`web/sw.template.js`: this build's shell + hashed assets precached, `offline.html` with neither, and
**never** `/api` or `version.json`); a new build's worker waits until the "new version · Refresh"
banner tells it to skip waiting. A service worker needs a secure context, so over the plain-http
tailnet it stays inert (and Android won't offer an install) until that has HTTPS. Standalone CSS: no
overscroll, no tap delay or flash, chrome not selectable. A hidden tab polls nothing; the top bar says
when the board is stale ("Updated 3m ago" — a button: **Refresh everything**, `lib/refresh.ts`: every GET in
`api.ts` is tracked and one in flight >3s is aborted, every `poll()` and `onRefresh` source — the board's
streams, usage, notifications, an open chat, cached review signals — re-runs at once, the icon spins until
all settle, and past 15s it hard-reloads); an unreachable bridge shows the offline screen.

**The Board** (`/board`, `views/Board.tsx`, the nav entry after Agents): the six lanes of cards,
with the New-draft box pinned at the top of Local and a density toggle (`densityAtom`). #333 removed
it; it is back as it was, with the shared `BulkActions`, `NewDraft`, `ConditionBadges` and
`lib/workstreamHooks`. Settings' **Show Board view** sets `ui.showBoard` in the config document
(`POST /api/config/ui`, on unless false) for every browser. Off, the nav entry is hidden and
`/board` is replaced by `/agents`. The Agents list stays the main view. A workstream still has a lane — **Local → Draft → In Review → Verified → Mergeable → Done·today** —
which the Agents chips, `detailPath` and the bulk verbs (`views/BulkActions.tsx`) read. A workstream
is a branch; its lane (`store.laneFor`):
- **open PR, draft** → Draft. **open PR, approved** → Mergeable. **open PR, else** → In Review.
- **no PR** → Local, until Promote (local repo: sets `promoted`; then Mergeable if `git merge-tree`
  is clean, else In Review). **merged today** (server-local calendar day) → Done (`gh pr list --state merged`).
- **Verified** (between In Review and Mergeable): the user sets it by hand after a test of the PR.
  It is a marker only — no merge, nothing to GitHub. It is enrichment `verified` `{ by, at, sha, pr }`
  (no table). Set and clear it with the PR card's Verify button, the ⋯ menu and the PR page header
  (`VerifiedButton`), or `orca status --verified | --unverified` on the user's word. A fresh mark on
  an open, unapproved PR moves it to Verified (`verifiedLane`). A new head commit (`sha` ≠ the PR's
  head) puts it back in In Review with an amber "Changed since verified" pill (`verifiedState`,
  `prPill`). Approval still wins: Mergeable. The Agents list has a Verified chip (`?pr=verified`).
- **Hidden / Archived** (Finn 2026-10-28; docs/WORKFLOW.md "Hide and archive"): a card out of the
  main view, the work untouched. ONE nullable column, `workstream.hidden_until` (ms; named step
  `20261028-workstream-hidden-until`), read into enrichment as `hiddenUntil`; `HIDDEN_FOREVER`
  (9999-12-31) = archived. Pure rules in `workstream.ts` (`hiddenState`, `parseHideFor`). Card menu
  Hide ▸ 1 day / 1 week / Until a date…, Archive, Unhide; `POST /api/workstreams/hide`;
  `orca hide --for 1d|1w|<date>|forever` / `orca unhide` (work verbs). The Agents list and Board
  leave them out; `?hidden=1` ("Hidden / Archived") lists only them. A new problem notification
  (`HIDE_REVIVE_KINDS`, in `notify.emit`) or new review feedback (`notify.hiddenFeedback`) clears a
  TIMED hide, never an archive. `orca board` still lists them, marked. The final archive
  (`archiveWorkstream`, `orca archive`) is **Close** in the UI.

Actions (all via `ActionButton`, spinner → ✓/✗, no double-fire):
- **A failed action is a notification, never text in the row** — kind `action_failed`, in the ONE
  notification toast stack and the bell's centre (see Notification centre; there is no second,
  bottom-right stack any more — Finn found two inconsistent). It is LOCAL (`notificationStore`
  `actionFailed` / `notifyLocal`: a negative id, never stored nor sent to the bridge — your click failing
  is news to this browser only), persistent until dismissed, and the same failure while unread is
  re-popped, not stacked twice. Card = repo · workstream, labelled with the verb (`Merge failed`),
  body = the message; quick actions **Ask the orchestrator** (the #128 `ask`, prefilled `Action …
  failed: … Please investigate and fix.`) and **Copy** (message + repo/branch/PR/action), then Open.
  The button keeps only its ✗, first line as tooltip. Covers `WorkstreamActions` (Merge, Slack, Move,
  …), `ActionButton` with `failure`, a preview's start / stop / add-label request, and the Usage
  card's login switch. NOT a preview crash: the bridge's watcher already reports it as
  `preview_failed`, so one crash is one notification.
- **Enable auto-merge on a repo that disallows it** (`Auto merge is not allowed for this repository`):
  `enableAutoMerge` squash-merges directly if `mergeSafe`, else rethrows with "enable auto-merge in the
  repo settings, or merge when green". The stacked fallback still comes first.
- **Promote** (Local, remote repo) = a dropdown: Create PR ready / draft, ± add preview label.
  Local repo → plain Promote (sets `promoted`).
- **Address PR / Follow up** = launch the selected provider headlessly in the branch's
  worktree. **Address PR is the one agent verb for a PR** (`store.addressPr`, `addressPrPrompt`): a
  single run that resolves merge conflicts, fixes failing CI and addresses the review — whichever
  apply, in that order — instead of three buttons the user had to triage between. Resolve conflicts
  remains on its own only for a LOCAL branch with no PR. **A changelog-only conflict never reaches
  the agent** (branch-demo #6189 spent five runs re-merging one CHANGELOG hunk where both sides added
  an entry under the same heading): before either verb, Orca merges the base into the worktree itself
  (`POST /api/conflicts/settle` → `verbs.settleConflict` → `git.mergeBaseUnioningChangelogs`, on the
  worktree's instance). If every conflicted path matches the repo's `changelogFiles` globs (default
  `**/CHANGELOG.md`, `[]` turns it off), each is resolved by `git merge-file --union` — both sides'
  lines, ours first — then committed and pushed; a clean merge is pushed too. If that leaves nothing
  else (no failing CI, threads, comments or change request), NO agent starts (`status: "resolved"`,
  a self-hiding local notification); otherwise the agent runs without the conflict section. Any other conflict, a dirty
  tree, a running agent or a rejected push leaves the worktree exactly as it was, and the agent
  gets the conflict as before. A manual Address PR with no conflict still always runs. They
  worktree. They **`ensureWorktree` first** (`store.ts`): use the existing worktree, else adopt one
  via `git worktree add` from the branch (incl. PRs with no Orca history) — so no action ever
  requires a manual "check out" step or a copied prompt. Follow up continues the conversation by
  the **handover ladder** below.
  `ensureWorktree` also copies `copyToWorktree` config into the fresh worktree.

**Handover ladder** — how the next turn gets the previous turns' context. Lossless rungs first;
the lossy one only when nothing above it applies. This is the whole contract; nothing else carries
context between turns.

1. **Native resume, same login** (lossless). `--resume <session>` on the provider's own session:
   every message, tool call and result the provider recorded. The default for every follow-up.
   Changing the *model* keeps this rung — a resumed Claude session accepts a different `--model`.
2. **Native resume, other Claude login** (lossless) — **hydra's job, not Orca's.** The `claude` on
   the bridge's PATH is [claude-hydra](https://github.com/finnformica/claude-hydra)'s shim: every
   launch, interactive or `claude -p`, goes to the login with the most headroom (5-hour, weekly and
   Fable windows, model-aware). Sessions are shared between logins through hydra's symlinked
   `projects/`, so a `--resume` works on ANY account with no copy — verified cross-account. Orca
   therefore has no profile routing of its own (it once did: a `claudeProfiles` picker plus a
   session-file copy; both deleted when hydra took over). An explicit `CLAUDE_CONFIG_DIR` bypasses
   hydra. If the shim is missing (Claude Code's updater rewrites `~/.local/bin/claude`), every run
   silently lands on the default login — `/api/usage` reports `routing.shim` and the meter warns.
   The Usage card's per-login row has a hover switch (`POST /api/usage/profile`, per host) to take a
   login out of hydra's rotation — still signed in, just skipped by this ladder — or put it back. A login
   whose access token lapsed reads "token stale" (hydra only reads usage; Claude Code renews tokens
   when it launches), so Refresh on a Stale row and a 30-minute pass on each primary bridge
   (`usage.renewStaleLogins`, enabled logins only) renew it with ONE minimal launch under that login
   (`renewToken`: `hydra exec <name> -p` on haiku, no tools, empty temp cwd, output discarded); still
   stale after that means the refresh token is gone — `hydra login` — and a 429 is reported as
   rate-limited, not stale. **That finding is a `box_alert` notification** (`usage.loginAlert`, one
  per login per day): the log line alone went unread for a day (2026-11-10) while every wake hydra
  routed to that login died with "OAuth session expired and could not be refreshed".
   **A turn that hits a usage limit runs again on this rung** (2026-10-29: Finn's session limit
   ended a turn although a second login was enabled; hydra chooses a login only at launch). The CLI
   (2.1.302, read from its bundle) ends such a run with `{"type":"result","subtype":"success",
   "is_error":true,"api_error_status":429,"result":"You've hit your session limit · resets …"}`
   (labels: session, weekly, Opus, Sonnet, Fable, usage limit), after a `rate_limit_event` whose
   `rate_limit_info.status` is `rejected` with `resetsAt` (epoch s). `usageLimitHit`
   (`shared/agent.ts`) reads both; a transient 429 ("not your usage limit") is not a hit. Orca sets
   `HYDRA_QUIET=0`, so hydra names the login on stderr (`hydra → <login>`, `hydraLogin`; the line
   is cut from the error). In the exit handler (`agent.continueAfterLimit`), Orca asks hydra READ
   ONLY (`usage.limitReading`: `hydra refresh --force <login>`, `status --json`, `pick --json
   --model M`), and `limitPlan` decides:
   - hydra picks a login this turn has not hit the limit on: start the SAME turn again at once,
     `--resume <session>` with the CLI's own continue prompt (`LIMIT_CONTINUE_PROMPT`).
   - hydra picks a tried login (all at their limit): HOLD the turn until the earliest reset of an
     enabled login (a tried login at the later of its CLI and hydra reset; at least
     `limitWait.minMs`), then start it again. At most `LIMIT_MAX_HOLDS` holds, then it fails.
   It is the same turn: the same run id and turn row (`LaunchOptions.limit`, a `LimitChain`), no
   finish write, no queue drain and no run-finished hook for the attempt that hit the limit. So
   the queued message, the worker report and the orchestrator's wake happen once, for the final
   attempt, and the Model ladder never counts a limit (`exit.usageLimit`). The chat shows a step
   (`> Orca: All Claude logins at their limit; resumes at 17:40 UTC.` or `Usage limit on a; Orca
   starts this turn again on b.`). The card and the Agents row show the held line (`agentNote`); the
   orchestrator's header shows it (`held`) and reads not running, so autodeploy does not wait
   hours. A held turn stays running for sends (they queue). Stop ends it as a stopped turn. The
   hold is in memory: a restart ends a held worker turn as interrupted (boot reconcile), and
   `orchestrator.recover` queues a held wake's messages again. Orca never picks the login.
3. **Portable transcript** (lossy, bounded). Used for a provider switch, a Claude session at ≥80%
   context, a Codex/Cursor session past 12 turns or three straight failures, a session the provider
   can't find, or a login switch whose session file is missing. `handoffPrompt` (`shared/agent.ts`)
   sends the newest ~12k tokens of turns, oldest dropped first: each turn's *instruction* (not the
   scaffolding), an **Activity** list of the tools it ran and what on (when the turn's steps are
   available — the server-side fallback loads them), and its structured outcome (Remaining,
   Decisions, Outcome, Verification, Commits) or, failing that, its final response. The worktree —
   files, git status, commits — is declared the source of truth over the transcript.

What is *not* carried on rung 3: the provider's reasoning, tool outputs, and anything older than the
bound. If a handover feels amnesiac, check which rung it took (the run's `mode` in the ledger:
`resume` / `reset` / `handoff`) before blaming the model.
**Verification gate** (`server/check.ts`) — after any run that *committed* (HEAD moved), Orca runs
the repo's `checkCommand` in the worktree itself and records the result on the turn (`turn.check`:
command, exit code, output tail). The card says **Verified** or **Check failed**; the chat shows the
verdict with the output folded under it. This is Orca's evidence, deliberately separate from the
agent's self-reported Verification section: "looks done" is the only signal a model has without
it. With `followAutomation` on, a failure queues ONE fix follow-up whose instruction starts with
`AUTOFIX_MARKER` and carries the output; a fix attempt that fails again stops there (`isAutofix`),
so the gate can never loop. **GitHub CI as the gate** (Finn 2026-11-03: the box ran each change's
full check up to three times and builds queued behind each other): a repo with `check: "github"`
(Settings > Repos, Box | GitHub CI; default `local`) runs no `checkCommand` after a run. The run ends
with `ciPending`; `server/ciGate.ts` pushes, the orchestrator opens an orchestrated worker's PR
(`autoPr`, a pull_request workflow needs one), and the gate (enrichment `ciGate`) reads the head's
`commits/<sha>/check-runs` from the minute tick: ONE call a look, 1 min then ×1.5 up to 5 min, a
rate limit waits for its reset. The verdict (`shared/ciGate.ts` `ciVerdict`: required checks only,
a failure decides at once) is a `TurnCheck` with `via: "github"` and command `GitHub CI`, the failing
check's name and job log tail as output; the worker report is held and sent with the same check line.
No check in 15 min, or none finished in 2 h, sends it with a "gave no verdict" line. Workers of such a
repo get `CI_GATE_GUIDANCE` (only the touched tests, then push). The look is REST, not `gh.listPrs`
(GraphQL, per PR, may be stale): it needs this commit's check runs and their ids. The conversational prompts also open with a session-start ritual
(`SESSION_START` in `workstream.ts`: git log, git status, the prior Remaining/Decisions, one thing).

- **Mark ready** (draft PR) = `gh pr ready`. **Merge**: PR → `gh pr merge`; local → guarded `git merge`.
- **Discard** never deletes a branch that has an open PR (only pre-PR locals).
- **Cleanup after finished work** (`verbs.cleanupRepo`, run by each instance's agents poll / publish
  tick for ITS OWN worktrees): a merged or closed PR's worktree is reaped after `CLEANUP_GRACE_MS`
  (10 min, from `mergedAt`/`closedAt`) and never while an agent runs on it — preview stopped, placement
  cleared, a merged branch deleted (a closed one kept), the card archived. **Nothing that would lose
  work is removed** (`cleanupDecision`): uncommitted changes, or commits on no remote, not in base and
  not the PR's last head (`git.worktreeSafety`), flag the card (`cleanupBlocked`) instead. A pass
  with the open PRs unknown reaps nothing. A run that started after the merge is new work: its start
  comes from the newest turn in the database, so a restart does not forget it. Each worktree removal
  logs one `orca: removing worktree <path> (<cause>)` line. The `node_modules` copy
  (`git.linkToWorktree`) runs in a child process at `ionice -c3` / `nice -n 19` and never blocks the
  bridge. `orca
  archive` goes to the worktree's home instance (`/api/workstreams/archive`). **`orca sweep
  [--confirm]`** (`/api/cleanup/sweep`, fanned out to every instance) is the one-off: finished
  worktrees, previews with nothing behind them and Orca's own branches left with no worktree or open
  PR — a dry-run report unless confirmed, same safety, no grace period.

Agent runs are killed on discard and on server shutdown (SIGINT/SIGTERM) so restarts don't orphan
them. Routing: `/` = the Tasks page, `/tasks/:id` = a task, `/overview` = the Overview, `/{repo}/prs/:n[/chat|/files|/preview]` = PR detail (an old `/checks` lands on Overview),
`/{repo}/local/:branch[/files|/preview]` = local-session detail.

**Terminal (the conversation)** — `web/src/components/Terminal.tsx`'s `TerminalDialog` is a modal
opened from the card's terminal button, rendering `ChatPanel` (`web/src/views/Chat.tsx`): the branch's
whole conversation from `GET /api/turns` in the orchestrator's chat styling (your messages as bubbles,
the agent's reply under its provider's name), plus the follow-up `ChatComposer` to send the next
message. Every `ChatComposer` has the **`@` PR picker** (`prTrigger`: `@` at the start or after a
space/bracket lists the board's polled PRs; a pick inserts `#123`, or `repo#123`). **Enter
keys are Slack's** (`enterAction` in `lib/viewport.ts`, Finn 2026-12-23): Enter and ⌘/Ctrl+Enter
send; Shift+Enter breaks the line, and on a markdown list line (`- `, `* `, `1. `, `- [ ] `) it
starts the next item with the same marker and indent, and on an empty item removes the marker
(`listContinuation`). Alt+Enter and IME composition are the textarea's. A touch screen keeps Enter
as a newline (a list line continues) and the Send button sends. It opened on `#`
until Finn asked for `@`; `#` now opens nothing. A `/` at a line start or after whitespace, anywhere in the text,
opens the **`/` command menu** (`slashTrigger`; never inside a word, path or URL; a pick takes out
only the `/query` token): the registry is `SLASH_COMMANDS` in `workstream.ts`
(name, description, where it applies) plus `components/SlashCommands.tsx` (icon, action) — compact,
stop, clear-queue, model, attach, secret, and for a worker chat preview, merge (confirmed) and
rename. Every command of the chat's kind shows (the worker-only preview, merge and rename never
in the orchestrator's chat); one that does not apply now is greyed out with its reason
(`unavailable`), and ↑/↓ and Enter skip it (`slashActive` / `slashStep`). None sends a message. `/secret` is a compact
card INSIDE the box, above the text (ChatComposer `top`, its `SecretInput`): the text, the toolbar and
Send stay usable below it, and Enter there sends the draft only. It opens and closes with a height +
fade (`Collapse`, 200ms, none under reduced motion). Its value stays in the card and the request body. It is NOT a live shell — it renders the turns Orca already records, so nothing tmux is
involved. Orca still hosts no chat *runtime* — the composer fires the same headless one-shot every
board action uses. A turn written at launch but not yet finished renders as `▋ working…` (that's how
an interrupted run stays visible); a turn with a parsed outcome renders its sections. A Claude run's
reply types out live: `--include-partial-messages` text deltas are pushed as `delta` events (never
stored; the whole message's step replaces the draft). A finished reply must render from the stream
alone: the chat applies only its NEWEST page request (a slower, older answer once reverted a finished
turn to `working…` until the next send), every `ready` re-reads the newest page, and an EventSource an
HTTP error closed for good is reopened (`lib/events.ts`). **The composer
is never busy:** a send clears the box at once and the next message can go while the launch is still
in flight (seconds, longer over the tailnet) — the log's `▋ sending…` line, until the bridge has it as
a running turn or a queued entry, is the receipt. (It used to go busy until the launch returned, and
Enter did nothing meanwhile.) A failed send comes back into the box if it is still empty, else into
the error line (`<error> — not sent: “<text>”`), so neither message is lost. (History: this
was briefly a detail-page "Chat" tab; the user asked for it as a terminal-style modal instead, and the
tab was removed. The Vercel re-brief brought it back on the agent page — as its Chat tab and in
Build Logs' place — alongside the modal, which an Agents row and New chat still open.)

`web/src/workstream.ts` is the pure state machine (no React/IO — imported by store + tests):

```
DRAFTING → READY → (promote) → IN_REVIEW → (approved) → MERGEABLE → MERGED
```

Lanes are review-driven only (`deriveKanbanState`): approved→MERGEABLE, else IN_REVIEW.
Conflict / CI / mergeability / "ready for review" are **badges, not lanes**. Agent actions use
the workstream's selected provider; Slack posting uses a lightweight model of that provider (or copy). Previews start N services
(frontend+backend) on assigned ports via
`server/preview.ts`.

## The orchestrator (one conversation that delegates)

**Ask the orchestrator** in the top bar (every page), the `O` key, the palette, a failed action's
toast and the quick-ask box's "Open chat" open a **right-hand side panel**, DOCKED on a desktop
(`OrchestratorPanel`, `components/Terminal.tsx`; Finn found the overlay annoying): the panel
publishes its width (`lib/dock.ts`) and the shell reserves it as a `data-slot="dock"` column, so the
page reflows beside it; no shadow, a hairline edge; the top-bar button and `O` toggle it. When the
dock leaves the page under `DOCK_PAGE_MIN_W` (640) the nav renders as its icon rail (`navRail`,
your saved collapse untouched; expanding it then is a session override), and `clampPanelWidth`
keeps the page at that floor beside the rail. On a desktop the page column (`page-scroll`) scrolls on
its own and is the `@container/page` a page's layout should query (the Overview grid does), not the
window; a phone keeps the window's scroll. The edge resizes by drag or by arrow keys. **Open / close
is branch-demo's right panel**: the panel renders INTO the dock (a portal) at its full width, shows at
dock width 0 in the commit that opens it, and the dock's width opens on the next frame (a real 150ms
`width` + `min-width` transition, ease-out, min-width 0 when closed, none while dragging; the nav uses the same ease-out); closing moves the width in the click's OWN commit (the dock
width is published from a layout effect keyed on `open && expanded`). A closed panel stays mounted —
draft and scroll kept — clipped by the 0-wide dock, `aria-hidden`, and a focus guard once idle.
**Measured rules (CDP traces of the production build, 4× CPU, a long orchestrator thread; method and
numbers in PR #305):** never change a `class` on an ancestor of the chat during open / close —
Tailwind Typography's `:not(:where([class~="not-prose"] *))` makes that restyle the whole prose
subtree (~4000 elements, 100–150ms each) — so the dock's margin and the panel's z-index are inline
styles and the card's surface rides `data-painted`; never flip `visibility`, `content-visibility` or
`inert` on the panel (each restyles the subtree too); keep the chat out of the panel's renders
(`OrchestratorChat`, `ChatTurn`, the markdown renderers are memoized with stable props); `App` must
not subscribe to the orchestrator's open atom (it re-rendered the page). Measure in a production
build: dev-mode React is 3–5× slower, and an Orca preview runs dev mode.
The page and the dock are TWO raised cards with the shell's 6px gutter between them
(a closed dock's negative start margin cancels it); only `width` and `margin-inline-start` animate. While the dock
or the nav animates, the page frame (`page-frame`, the `@container/page`) follows the card edge in
EVERY frame (Finn: the content must move with the edge; PR 328's hold at the END width was wrong).
It stays cheap with CSS only: `contain: layout paint` on the column and the frame, and
`content-visibility: auto` on the Agents rows. `?probe=motion` (`lib/motionProbe.ts`) logs each
slide's frames and the page / pill distance from the card edge. Nothing in the page
may set React state per frame meanwhile: measure through `afterDockMotion` (`lib/dock.ts`); the page
column has `contain: layout paint`, so a `fixed` element in a page must portal to `<body>`. `role=dialog`
`aria-modal=false` — no backdrop, the board it is moving stays visible and usable; Esc or ✕ closes
and focus returns to the opener; resized from its LEFT edge, width remembered as
`orca.ui.v1.orchestratorWidth` and clamped to the viewport by `clampPanelWidth`). Once opened it
stays MOUNTED while closed (slid out, `aria-hidden`), so reopening is instant with the transcript,
scroll position and draft where you left them. Its chat is `ChatPanel variant="chat"`: an
assistant-chat styling in the page's theme (`.log-themed`) — your messages as `bg-accent` bubbles on
the right, replies under "Orchestrator" with a bot avatar, folded steps and `⚙` worker reports,
day dividers (`dayLabel`), timestamps on hover, and a long message of yours cut to its first lines
behind Show more (`longMessage`). **One stream, worker traffic split out**: your
messages and its replies to them read as the conversation; each run of agent turns (the wakes worker
reports caused and its replies) is ONE collapsed, blue-tinted `⚙ 3 worker reports · 2 replies` block
that opens in place, and a wake that carried your message AND reports puts your words in the bubble
with the reports as their own collapsed block above it (`WorkerBlock`; `chatItems` / `agentsMarker` in
`workstream.ts`). Held reports and your queued messages both show. (History: a Chat | Agents toggle
split these into two channels; a wake carrying your message and reports counted as yours, so most
worker traffic never reached Agents, and the user asked for this instead.) The split rides
`turn.source` (`human` | `agents`, `shared/agent.ts` `TurnSource`; migration 18 — 16 and 17 were held
by open branches — backfilled from the stored text): `human` is anything you said (typed, quick-ask,
the palette, a toast's Ask, the New-draft box, Compact), `agents` a wake whose every message is a
`[worker finished]` report (`turnSource`, decided in `orchestrator.wake`). A row without it is read
off its instruction the same way (`sourceOf`). (History: a modal, then a draggable/resizable corner
window with the dark terminal styling — one more thing to place and keep out of the way.) Its composer
carries a model
picker (Claude models only; changing it keeps the session) and an icon button whose ring shows how
full its context is (the percentage is in its hover popover) — the same `ChatControls` every card's
terminal composer has, fed the orchestrator's values instead of the card's. The popover's **Compact**
button (`POST /api/compact`, `verbs.compact` / `orchestrator.compact`) launches `/compact` as the
whole prompt on a native resume of that conversation's own Claude session — the same command typed
in the session, through the same `agent.launch`, never the handover ladder (which would swap a
filling session for a fresh one). It shows once a Claude run has reported context; it is pending
until its turn finishes, then the ring re-reads from the CLI's post-compaction count
(`compact_boundary`). Mid-turn it is disabled with a tooltip and the bridge answers 409 — not
queued, because a queued message reaches the model as prose and `/compact` only works as its own
run. A compact is housekeeping: it neither counts as an orchestrator wake nor reports a worker
event.
**Pop out** (kept: it costs one button on the portal) moves it into an always-on-top Document
Picture-in-Picture window
(Chrome/Edge 116+) via a React **portal**: the same tree, so draft, SSE, popovers and keys carry
over. The page's stylesheets are copied into it and `<html>`'s class/style mirrored (theme). Radix
popovers/selects portal into it through `PortalContainer` (`lib/utils.ts`). Return to tab or its own
close brings it back (an ask while popped out lands in the PiP composer), and its size is remembered.
(History: a floating round launcher in the corner opened it; the top-bar entry replaced it — two
ways to do one thing, and the launcher covered the corner the window sat in. The quick-ask pill is
not that launcher: it sends a line without opening the conversation.) Without the API (Firefox,
Safari, or a page that is not a secure context: plain http on the tailnet) Pop out opens a normal
popup window (`openOrchestratorWindow`: `/orchestrator?window`, named so a second click focuses it,
PiP-sized), where App renders only the header and chat (`OrchestratorWindow`). It is not on top.
It is one conversation you talk to; it starts and steers
workstreams itself. Anthropic's orchestrator-workers pattern, kept to **two layers** — it, and the
workstreams the board already shows (each worker is a Claude Code session that can spawn its own
subagents; Orca does not model that). `server/orchestrator.ts` is all of it.

- **Named agents** (`server/agents.ts`, `shared/agents.ts`, docs/design/named-agents-and-memory.md
  §7, named step `20261025-team-agents`). The orchestrator is the **Chief of Staff** (`chief`): the
  same workstream, session, queue and directory as before. The **Assistant** (`assistant`, branch
  `assistant`, `~/.orca/agents/assistant`, Sonnet, no shell) takes inbound channel messages by
  default (`channel_link.agent`, the link's Agent Select; `@chief` on a work grant goes to the Chief
  of Staff; a thread an agent opened returns to it). It has no spawn, send, address, merge, move,
  sweep, archive or Slack post (`agentVerbRefusal`), and escalates with `orca ask chief`. That
  message is `[from assistant] …`: not the user's, and it keeps an outside grant. Clean worker
  reports go to `agents.cleanReportsTo` (default `chief`, Finn's call); problems always to `chief`.
  **Every agent is its `agent` row and nothing else** (named step `20261027-agent-definitions`
  seeded the Chief of Staff, the Assistant and Research, `server/agentSeed.ts`, frozen): role text,
  model, tools (shell + verbs or `all`), max grant. **Every seeded agent has the Chief of Staff's
  power** (shell, `all`, `full`: Finn's call; he narrows one in Settings). No agent is special in
  code: any row archives but the last one. What names no agent (the panel's main chat, a route or
  `orca` call with no agent, problem reports, New draft, a link with no agent, an `orchestrator`
  subscription, a delivery to an archived agent) goes to the **default agent**: `agents.default` in
  the app config, else the first active row (`defaultAgentName`, `agents.defaultAgent`). The DB-down
  fallback is `FALLBACK_CHIEF` (identity, no verbs). Settings > Agents (`views/AgentSettings.tsx`,
  `/api/orchestrator/agent-defs`, `/api/orchestrator/default-agent`) is the ONLY editor: no `orca`
  verb edits or archives an agent; `orca agent add` runs only on the user's own word, in any agent's wake.
  The runtime is one module over an `AgentRef` (`orchestrator.ts`): each agent its own blob, chain and
  lease; no name = `chief`, so every old caller and route works. `/api/orchestrator*?agent=`,
  `/api/orchestrator/agents`. The side panel's header (and the phone's Orca page) holds a shadcn DropdownMenu of
  the agents, each an Agent pill (`components/AgentPill.tsx`: identicon + name, the ONE look of an
  agent everywhere); every open path opens the Chief of Staff. `orca agent list|state`; `orca agent add` is the user's alone.
- **It is not a new runtime.** A wake is the same headless one-shot as every board action, recorded
  as turns under a reserved pointer (`ORCHESTRATOR_REPO` `@orca` / branch `orchestrator` — no git
  repo behind it), so the chat panel, the SSE stream, the queue and Stop all work on it unchanged.
  Its cwd is `~/.orca/orchestrator`, never a worktree.
- **It has Claude Code's full terminal toolset by default** (`bypassPermissions`): shell, files,
  web, subagents, MCP — a manager who can find things out, digest, run and fix the machine, and
  send messages, as the user asked. `orchestratorShell: false` (app config) keeps it to the `orca`
  command, reading, the web and read-only subagents via `--allowedTools` — for a shared box, since
  it reads every worker's output. Its prompt states which mode it is in on EVERY wake (`## Access`).
  Either way it **cannot promote or Slack through Orca, and merges only through the merge queue**
  (`orca merge --when-green`, below — never `gh pr merge`); the rest stay your buttons. Code
  changes to a repo go to a workstream — a worker owns its branch. Claude only (workers keep their
  per-card model). What it gets from its cwd (`~/.orca/orchestrator`): a `CLAUDE.md` there (yours to
  write) is read as standing orders alongside the role in the prompt, a `.mcp.json` there is its
  project-scope MCP servers, and Claude Code's own auto-memory accrues under that cwd; user-level
  `~/.claude` config loads as in any session.
- **`orca`** (`bin/orca` → `POST /api/orchestrator/tool` → `orchestrator.tool`): `board`, `spawn`,
  `send` (a queued send prints its id), `queue` (`--repo r --branch b` lists the undispatched messages;
  `cancel <id>` deletes one the caller queued; an agent with every verb (`tools.verbs` "all", the
  row's rule, never a name) may also cancel another agent's or Orca's own (autofix, address, upkeep)
  — never a dispatched one or a user's (`queueCancelRefusal`, which names the sender); the
  sender rides `reply_to.sender`, else `queuedSender` reads it off the row). **One queued message
  per non-user sender** (Finn 2026-10-29): `db.queueMessage(…, { replace: true })` — `verbs.followUp`
  (`orca send`, `orca address`, upkeep), autofix and the background resume — replaces that sender's
  undispatched message in ONE transaction under a per-branch advisory lock (`claimQueuedMessage`
  takes it too). The old row is kept, marked dispatched with `reply_to.replacedBy`; the new one
  keeps its place (`reply_to.slot`, the queue orders by `COALESCE(slot, id)`) and shows "replaced
  #<old>". A person's message never replaces nor is replaced; the browser routes do not opt in.
  `send --replace` is the same, said explicitly. `address`, `archive`, `sweep [--confirm]`, `preview` (`--status`; and `--push-to-template [--confirm]`,
  `server/pushTemplate.ts`, which makes a preview's whole database the repo's `PREVIEW_TEMPLATE_DB`
  — old one kept as `<template>_bak_<ts>` — and writes its integration env vars back to the main
  checkout's copied `.env`; dry run without `--confirm`, values masked — README), `merge`
  (`--repo r (--pr N | --branch b) --when-green [--small]` or `--cancel`: the merge queue), `chats`,
  `read`, `notes`, and **`machine [--on <instance>] [--json]`** — what the machine card shows, as plain
  text (below, "Machine metrics history").
- **Merge queue — merge on green with nobody watching CI** (`server/mergeQueue.ts`, decisions in
  `workstream.ts` `mergeVerdict` / `mergeRefusal`). A PR — or a branch with no PR yet — is MARKED
  (`mergeWhenGreen` on its enrichment, so shared and restart-proof) by `orca merge --when-green`, the
  PR menu's **Merge when green**, or `POST /api/prs/merge-when-green`. Each minute the instance the
  repo runs on reads every marked PR with one `gh pr view` and squash-merges it only when every check
  passed (no checks yet is NOT green — a fresh push has none) and GitHub says `MERGEABLE`. Red CI or a
  conflict keeps the mark (fixed and green, it merges) and is reported once per head commit: the
  `pr_ci_failed` / `pr_conflicts` notification (same key as `/api/prs`'s, so one row) and, for the
  orchestrator's PRs, a `— merge blocked:` worker-problem report that wakes it. A merge is a `merged`
  notification and a clean `— merged` report (batched like a finish). **The policy is per-repo
  config, not prose in its notes:** `mergePolicy: { whenGreen: "never" | "small" | "any", denyPaths:
  [globs], autoPr }` — absent means never; `small` takes only PRs marked `--small`; a PR touching a
  `denyPaths` glob (e.g. `server/db.ts` for migrations, `server/cgroup.ts`, `deploy/`) is refused
  when marked AND re-checked at merge time (a later push can add one), unmarked, and notified
  (`merge_refused`). `autoPr: true` has an orchestrated worker's clean finish (done, check not
  failed, commits ahead of base, no PR yet) open its PR itself (`verbs.openWorkerPr`: title from the
  card, body from the outcome + commits, ready not draft), and the worker report says `Orca opened
  PR #N` — so the orchestrator never opens one by hand, and a branch it marked earlier joins the
  queue.
- **Automatic PR upkeep — Address PR with nobody pressing it** (`server/upkeep.ts`, decision pure in
  `workstream.ts` `upkeepDecision`). The orchestrator used to `orca address` a PR only when something
  happened to wake it, so PRs sat conflicting or red between wakes. Now a minute tick (beside the
  merge queue's, never on a preview bridge) looks at every open, non-draft PR of an ORCHESTRATED
  workstream whose worktree is on THIS instance (`verbs.addressPr` is local, and the cap is about this
  box's memory) and runs `verbs.addressPr` — the button's and `orca address`'s path, not a second
  implementation — on conflicts, a failed REQUIRED check (`listPrs`'s `ciStatus`) or actionable
  unresolved threads not yet handed (`unhandedActionable` vs `handedReviewThreadIds`, so a thread the
  agent answered but nobody resolved doesn't re-fire every push). Guards: not while the agent runs or
  has queued messages; not when `orchStatus.waitingOn` names the user (`waitingOnUser`); one address
  per (head, reason); two per head, or one whose reason stands with nothing new, then GIVE UP; four in
  a row across heads without a settled healthy look (`UPKEEP_MAX_STREAK` — a pending CI is not
  healthy, or a fix that's red on every push would loop); `autoUpkeepConcurrency` (app config,
  default 2, 0 = off) runs at once. Opt out per repo `autoUpkeep: false` (default on) or per branch
  `upkeepOff: true`. The record is enrichment `upkeep` (no table), written BEFORE the launch so a
  restart can't re-fire; the card shows `upkeepLabel` (`auto-addressing: conflicts` / `auto-upkeep
  gave up: …`). Notifications `auto_address` (start) and `upkeep_gave_up` (persistent, Address PR).
  The merge queue's decisions are untouched.
- **Its role text is judgement-first.** It is told it is a senior engineer running a team, given
  the trade-offs (send to an existing workstream vs spawn; one branch per mergeable unit) and left
  to decide. An earlier, rule-shaped version ("do not spawn for something a workstream owns") made it
  spawn a second workstream rather than ask the first to adapt — the user wants it free to decide.
- **Stability.** Two things once made runs look like they died. (1) The dev launcher restarts the
  bridge on a change to THIS checkout (it used `bun --watch`; now `scripts/supervise.ts` — see
  Deploying), so a change restarts it under in-flight runs. The agent
  processes survive that; what died was the bridge's view of them — the stdout reader and the exit
  handler that records the result, runs the check, wakes the orchestrator and sends the queue — so
  finished runs sat "running" (zombie children kept their leases live until expiry) and a wake
  killed mid-turn (exit 143) looked like the orchestrator leaving. Now `agent.adoptLeases` runs at
  startup: every live lease is shown running and, when its process exits, its turn is finished from
  the provider's session file and the normal after-run path fires (minus the check gate). The
  orchestrator's own wake is `orchestrator.recover`'s. `lease.pidAlive` treats a zombie as dead.
  (1b) **Reaping a merged PR's worktree SIGTERMed the orchestrator** (the 143s of 2026-10-13, each
  seconds after it merged a PR): the reaper's `killByBranch` killed every headless agent whose ARGV
  contained the branch name, and the orchestrator's prompt — the board, listing every branch — is
  in its argv. `agent.killInWorktree` matches by the process's cwd (`/proc/<pid>/cwd`, else `lsof`)
  instead, and leaves a process whose cwd it can't read alone. Never match agents by argv text.
  (2) There was a per-wake `--max-budget-usd` (5, then 25) and a long resumed session hit it
  mid-reply several times a day; **there is no cap unless `orchestratorWakeBudgetUsd` is set**.
  Also: a lease records its `sessionId` and `launch` refuses a resume while another live run is on
  that session (`lease.sessionBusy`) — two runs on one session both end with the same reply, which
  was the "one message behind" bug.
  (3) **A run ended mid background task** (2026-10-23, six runs: a push behind the pre-push gate,
  `npm install`). `claude -p` does not exit while its `run_in_background` task runs: it waits, and
  the task's notification starts its next turn. Orca's `agentTimeoutMinutes` counted that wait and
  killed the CLI, and the task died with it. Now `agent.trackBackground` reads the CLI's task events;
  while the turn has ended and a task runs, the timeout is paused (the next turn gets at least
  `backgroundWait.floorMs`) and `backgroundWait.ms` (30 min) caps the wait. At the cap Orca stops the
  run and queues ONE resume of the same session (`BACKGROUND_MARKER`, each task's command and output
  tail); a resumed run that ends the same way is an error. The worker report says `N commits not
  pushed` (`git.unpushedHere`).
  (4) **A run stops on no progress, not on wall-clock time** (2026-10-24, Finn: runs died in the
  heavy queue or a long pre-push gate). `agentIdleMinutes` (20): no stream event and no heavy-queue
  job of the run (queued or running) for that long stops it (`idleExpired`, `agent.idleWatch`).
  `agentMaxRunMinutes` (240) is the hard ceiling; `agentTimeoutMinutes` is its deprecated alias
  (`config.runLimits`). Both stops are labelled (`runStopLabel`: `stopped: no progress for 20 min`,
  never a bare exit 143) on the turn and the worker report, and the model ladder does not count them.
- **One primary bridge per instance** (`server/primary.ts`; incident 2026-10-14: four hand-started
  bridges from reaped worktrees kept running stale code on the shared database, and one woke the
  orchestrator with a deleted `bin/` on PATH). Background duties — orchestrator wakes/recovery, the
  run-finished hook, merge queue, upkeep, cleanup + reaper, autofix, inventory/preview/metrics
  publishing, lease adoption, preview reattach — run only in the bridge holding the instance's
  `pg_try_advisory_lock` (its own one-connection client; secondaries retry every 5s, so a restart's
  new process takes over). A secondary serves HTTP only and answers 503 to an orchestrator wake. A
  bridge whose code is under `.worktrees/` never contends unless `ORCA_PRIMARY=1` (test bridges set
  it); one whose source directory vanishes exits. The orchestrator's PATH is the main install's
  `bin/` (`mainBin`, via `git --git-common-dir`) and its `ORCA_URL` loopback + this primary's port.
  With the database unreachable at boot nobody holds the lock, so duties wait for it. `/api/config`'s
  `bridge` reports `primary` / `reason`. Workers run Orca only via `scripts/preview-orca.sh`.
  **Stray preview bridges** (incident 2026-10-15: a preview bridge on pre-#215 code ran 19h after its
  worktree was deleted, running the merge queue and launching the orchestrator's wakes): `held()` is
  false in a preview bridge even unelected, `agent.launch` refuses there, and each duty checks
  `held()` itself. A bridge exits when its checkout goes (`primary.checkoutGone`: source, git
  registration or cwd) and `preview-orca.sh` then exits rather than forwarding; it won't start a
  branch bridge older than #215. Removing/reaping a worktree stops Orca bridges whose cwd is in it
  (`proc.stopBridgesIn`); `orca sweep` lists bun processes on a deleted cwd and `--confirm` stops
  them. For bridges too old for any of that, the primary checks each minute that the orchestrator's
  live wake descends from ITSELF (`orchestrator.evictForeignWake`); another bridge's, seen on two
  checks in a row (a restarting primary drains for seconds), is stopped with its wake, which
  `recover` re-queues.
- **Working on Orca itself: worktree + PR, never this checkout.** The bridge serves the main
  checkout and restarts when it changes, so edits and `git pull` there are restarts under live
  runs. Make changes in a worktree (`git worktree add .worktrees/<name>`, symlink `node_modules`,
  copy `.env` for the test database), open a PR, and pull `main` into the checkout deliberately —
  a restart is survivable now, but it is still a restart. This supersedes "commit straight to main"
  below for this repo.
- **Bridge memory is bounded** (2026-10-18: 3 GB plus 2.7 GB swap in 9 hours on a small box). A
  run's stdout keeps only the lines the exit parse reads (`agent.keepForOutcome`), never the whole
  stream; stderr is a tail. An SSE stream whose unread backlog passes `MAX_BACKLOG_CHARS` is errored
  (its queue dropped) and the client reopens it. The ETag cache has a size bound. `agent.pruneRuns`
  drops finished runs of worktrees that are gone. `scripts/memory-harness.ts` measures it
  (`tests/bridgeMemory.test.ts`).
- **A user message to a busy agent: steer, not stop** (`shared/yield.ts`, `bin/orca-yield-hook`,
  `POST /api/agent/yield`; chorca's tool-boundary guard; Finn 2026-12-13: a stop felt like an
  interruption). Every Claude launch gets a PreToolUse + PostToolUse hook. `userMessageMode`
  (app config) is `steer` by default: at a PostToolUse, when a message from the USER
  (`isHumanQueued`: no agent/Orca sender, no origin, no autofix marker, no outside grant) waits and
  the turn can take it (`steerableIndex`: no files, secrets or `replyTo`), the bridge claims that
  row (`agent.claimAt`, so no later run takes it), writes it as a `message` step of the turn and
  answers `hookSpecificOutput.additionalContext` (`steerContext`: answer briefly and go on, or
  switch to it). Verified on claude 2.1.296: the model read it after the tool result and answered
  in the same turn (`end_turn`). The chat splits the turn's steps at each `message` step
  (`steerSegments`): your bubble, the agent's next text as its short answer, then the rest. A
  message the hook cannot give (bridge down, Codex/Cursor, the run ends first) stays queued and
  runs next. `userMessageMode: "stop"` is the old behaviour: `continue: false` (+ a PreToolUse
  deny), the run ends `stopped` with `RunFinished.yielded` (no notification, no worker report), and
  the next run resumes with the message. User messages go first: a worker's dispatch claims past
  automated rows and puts them back (`agent.claimNext`, no db.ts change); the orchestrator's drain
  wakes the user's grant group first. `yieldOnHumanMessage: false` turns both off. Claude only.
  `transcript.append` is one write at a time per run (the hook and the stream reader both write).
- **A queued message is never lost and never skipped.** The queued launch (`verbs.launchQueued`)
  takes the handover ladder like a typed follow-up (it once started a NEW session each time). A
  failed launch puts its message back (`db.releaseQueuedMessage`). A send on an idle worktree with
  older queued messages queues behind them and drains the queue (`agent.drainQueue`). Stop waits up
  to `agent.stopGrace` for the stopped process before the queue resumes its session.
- **Server-side verbs** (`server/verbs.ts`): create / follow up / Address PR existed only in the
  browser store, which a server-side caller can't reach. They are built from the same pure pieces —
  the prompts and `continuation()` (the handover-ladder decision, now in `workstream.ts` and used by
  the store too) — so the two callers can't disagree on a prompt or a rung. The browser still runs
  its own I/O glue (optimistic cards, Undo, Follow); only the decisions are shared.
- **It chooses the worker's model.** `MODEL_LADDER` (`workstream.ts`): Haiku for mechanical
  edits, Sonnet for small clear tasks, **Opus 5.5 as the default for most tasks**, Fable ONLY for
  what has already defeated Opus or is genuinely novel — Fable is the scarce resource. The ladder
  rides EVERY wake (`## Models`), not just the role text, because a resumed session sees the role
  once; and `spawn` REQUIRES `--model` — when it was optional, every worker silently got the config
  default, which was Fable. `spawn --model` sets it; `send --model` moves a workstream along the
  ladder, by re-pinning the card's `preferredModel` before the follow-up. The orchestrator itself
  runs on **Opus 5.5** unless its picker says otherwise (`ORCHESTRATOR_DEFAULT_MODEL`); Sonnet was
  tried first and the user moved it up. The catalog has Opus **5.5** (`claude-opus-5-5`), not Opus 5,
  which this account can't use.
- **New draft goes through it by default.** The New-draft box's picker starts at `AUTO_MODEL`
  ("Auto"): the prompt is sent as a `[new draft] repo: <name>` message
  (`newDraftMessage`), which the role text says to answer with exactly ONE spawn, briefed and
  modelled by it. The optimistic card is still painted at once and hands over to the first branch
  the repo didn't have before (`createViaOrchestrator`; Undo tears that spawn down). Picking a real
  model in the box bypasses the orchestrator and launches directly, as before. "New chat" never goes
  through it — a chat is a conversation with a model you chose.
- **The ladder moves on evidence, not only its judgement.** An orchestrated worker that fails twice
  in a row on one model (the run errors, or its commit fails Orca's check — a stop is neither) gets
  a `Model ladder:` line in its report (`ladderStep`, the streak as `failStreak` on its enrichment,
  counted even when an autofix takes over): the next model up to retry on, or — with the repo's
  `modelEscalation: "apply"` — the workstream already re-pinned to it, so the orchestrator's next
  `send` runs there. At the top (Fable) the line says to stop and tell the user. A clean run ends
  the streak; a model off the ladder (Codex, Cursor) gets no line.
- **A brief has three required parts** — objective, expected output, boundaries (`briefProblems`);
  `spawn` refuses one without them, because a worker knows only its brief.
- **Wake loop — management by exception.** A workstream it spawned or sent to is marked
  `orchestrated` in enrichment (the bot icon on the card). `agent.onRunFinished` fires when such a
  run ends *and nothing queued took over* (an autofix is not "idle"), producing a `workerEvent`:
  the condensed outcome, Orca's check verdict, and the run id as a reference — never the transcript.
  A **problem** (the run failed, was stopped, or its commit failed the check) wakes the orchestrator
  at once. A **clean finish** is queued and delivered when the last of its running workers finishes
  or when the user next speaks, whichever is first — one wake carrying every report since. The same
  rule applies when its OWN run ends (`drain`): clean reports that queued while it worked wait too,
  or its exit re-delivered them one wake at a time. "Problem" is read off the report text
  (`isWorkerProblem`), so a queued report can be judged later; a held report shows in the chat as a
  muted `⚙ … held for the batch` line. Between wakes it checks in itself with `orca board` /
  `orca read`. (It used to be woken per completion;
  the user found that noisy and wanted it to operate like a manager.) In the chat, a wake whose
  message was only worker reports is an Agents-channel turn (above): muted `⚙` system lines with the
  report folded, not a `❯` prompt. It is asynchronous by design: it spawns, ends its turn, and is woken; it never polls.
- **One wake per batch.** Its runs launch with `queue: false`; everything that arrived while it
  worked (worker events, your messages) is drained into ONE resumed run — but each message stays its
  own: they are joined with `MESSAGE_BREAK` (`joinMessages` / `splitMessages`), not a blank line, so
  three sends are three bubbles in the chat and "N separate messages" to the model (a blank line
  merged them into one in both; rows from before keep their old reading), and deliveries are
  serialised so two workers finishing together can't race a launch. In that run's prompt what you
  said and what the workers reported are separate labelled sections, yours first — `## From the
  user`, then `## Worker reports` (each report verbatim), then `## Orca events` (an `orca.*` event:
  a PR's CI or conflicts, a preview, a merge) — so the model never reads a report or an event as an
  instruction from you, or the reverse (`orchestratorPrompt`). An event is never the user's input
  (`isUserMessage`): it does not reset the wake count, and a wake that carries one is not
  `wakeFromUser`, so it never clears an outside grant.
- **Loop guards.** `MAX_WAKES` (12) self-wakes in a row with no message from you → it pauses and
  holds further events in the queue until you reply (the window's title says so). Each wake has a
  `--max-budget-usd`: `orchestratorWakeBudgetUsd` in the app config, 5 unless set. There is
  deliberately NO cap on concurrent workers (there was one, of 4; the user removed it).
- **A wake that dies says why, and its message is retried once.** `wakeExit` reads the exit the
  agent's handler reports (`RunFinished.exit`): the CLI's budget result subtype, Orca's own timeout
  timer, any other nonzero exit (with the stderr tail), or the CLI's "No response requested."
  placeholder (a heuristic — exit 0, but no reply). The turn's response becomes a `Wake stopped: …`
  line (`db.failTurn`), the messages it claimed (`handling` in its blob — the blob, so a death with
  the bridge is covered) go back on the queue, and the next wake's prompt carries `## Previous wake
  was cut off` plus `## What the cut-off wake did` (`wakeProgress` over the steps it recorded as it
  went — they are in Postgres, so this covers a death with the bridge too): each acting command it
  ran (`orca spawn/send/address/archive/move/merge/preview/notes set`, `gh pr merge/create/…`) with
  the first line of its result or "no result recorded", then the reply it had started — so it
  neither repeats an action nor leaves you without the answer. A message whose wake dies twice (`died`) is NOT queued a third time; the line says
  to send it again. A restart is detected at startup (`orchestrator.recover`): a claim with no live
  lease whose turn did not end on text was cut off; one that outlived the bridge and finished is
  just drained. Stop is not a death. The header (panel and page alike) carries a live status line
  (`orchestratorStatus`): Idle, or Working · elapsed, then `N queued` and `N workers running`
  (orchestrated rows running, from the board's own poll); the last wake's spend and, once a wake
  costs half the cap or the context is half full, the hint that a fresh session would be cheaper
  (`sessionHint`) are its TOOLTIP, the hint shown only as an amber dot — a hint only, nothing is reset. The ledger records `costUsd` per run and
  `errorKind` `budget` / `timeout` instead of one `nonzero-exit`.
- **The session is disposable.** Its notes (`orca notes set`, stored in its workstream blob) and a
  fresh board go into EVERY wake prompt; the role text only when a session starts. So the ladder
  applies as for any conversation — resume while healthy, reset onto the portable transcript at 80%
  context — and a reset loses nothing it was told to keep. If it seems amnesiac, read its notes
  before blaming the model.
- **Per-workstream state is structured, not notes** (`orca status --repo r --branch b [--plan …]
  [--waiting …] [--merge small|needs-finn] [--clear]`): a short orchestrator-owned record on the
  workstream's enrichment (`orchStatus`, 300 chars a field — `orchStatusUpdate` / `orchStatusText`),
  on its board line every wake and on the user's card / Agents row (`OrchStatusNote`). The notes keep
  only the user's preferences and standing facts. The merge class is a label for the user; the
  merge queue still reads only `--small` and the repo's `mergePolicy`.
- **Request origin on a worker's turn** (`turn.origin`): `spawn`, `send` and `address` inside a wake
  store REFERENCES, never a text copy (Finn's call): `{ wakeRunId, messageIds, otherCount }` in
  `turn.structured.origin` (`turnOrigin`). Every message a wake handles is a `queued_message` row (a
  fresh one is inserted and claimed in the same wake; `handling.ids`), so `messageIds` are the rows a
  person wrote; worker reports and Orca events are counted. `/api/turns` and `orca read` join the rows
  (`server/origin.ts` → `turn.originMessages`); a gone row reads "message no longer stored". So
  DISPATCHED queue rows are kept: a future prune must skip referenced rows. A queued send carries its
  origin in the row's `reply_to` JSONB. The chat shows it above the brief, collapsed ("Asked by Finn ·
  25 Oct 15:20"); `orca read` prints a quote block. The worker's prompt never contains it; a spawn's brief
  carries only the user's own chat words, as the task source (`## The user's words`, Tasks).
- **Memory of past work** is the turn table: `orca chats "<terms>"` is Postgres full-text over every
  instruction and response, archived workstreams included; `orca read` loads one on demand
  (just-in-time retrieval, no embeddings, no index yet).
- **Limits to know:** it acts only on repos its own instance runs (no forwarding); two instances
  must not both drive it at once (the run lease is per host); a worker's outcome text is model
  output fed to something that can spawn and send, which is why its authority stops there.

## Tasks (`orca task`, phase 1 of task-first)

Design and the phase plan: `docs/design/task-first.md`. A **task** is the unit of work; agents are
secondary. Tables (named step `20261213-task`): `task` (status `pending` | `in_progress` | `done`,
kind `code` | `research` | `review` | `deploy` | `ops`, `owner_agent`, `note`, `report`),
`task_agent` (task ↔ agent session = a `workstream` row, a worker's branch or a named agent's
`@orca` row), `task_pr` (task ↔ PR) and `agent_pr` (agent ↔ PR other than its own branch's). All
many-to-many. The step backfilled one task per workstream outside `@orca`, linked to it and its
branch's PRs. Store `server/tasks.ts`, rules `shared/tasks.ts`, verb `server/taskTool.ts`, API
`server/taskRoutes.ts` (`/api/tasks`, Postgres only, never forwarded). The **shown state**
(`taskShownState`) comes from `pr_state`: a report, or a merged PR with none open, is done; a done
task with an open PR is "awaiting delivery". `orca task done` needs a delivery record (a PR, a
`--report` or `--no-pr`). `orca spawn` with no `--task` makes a task; `spawn` / `send --task <id>`
link the worker. A task's PRs include the PRs of its live agents' branches (open, or settled after
the task was made). `task list|show` read (ask); other subcommands need work. **One PR per task**
(rules in code, no migration; task-first.md §3): a second PR on a worker's branch (autoPr, prSync,
the startup sweep: `tasks.placePr`) gets a NEW task (PR title; kind, source, owner of the first; text
links back); `orca task link --pr` refuses a second PR unless `--force`; old multi-PR tasks still show
all. A second live agent on a task links, and the verb answer adds a note.
**The Tasks page is the home page** (`/`, `views/Tasks.tsx`, rules pure in `lib/taskView.ts`; the
Overview moved to `/overview`, `G O`; Tasks is `G T`). One short row per task (Finn found it cluttered):
the title, ONE status (`taskStatus`: the shown state, or the live worker's state while in progress), the
PRs (number to GitHub, state, the board's CI chip, +/-) and the workers' last reports. Agents, kind, owner
and the source message are on the task's page: each agent opens its chat (a worker's agent page Chat tab,
a named agent's tab in the orchestrator's panel, and a session with no board row — an errand, a closed
worker — its turns in the conversation modal, whose composer refuses and points to the orchestrator), and
each PR's diff is the agent page's `FilesChanged` (the first PR open, the rest behind Show diff). Filters (status = shown state, kind,
repo, owner) and Show done live in the URL; finished = shown `done` or `closed without delivery`, so a
done task that awaits its PR still shows. It reads open tasks AND `status=done` (two reads, so old
done tasks never push an open one past the server's limit), every 10 s and whenever the board's rows
change. `/tasks/<id>`: text, note, report, agents, PRs, status, Mark done (the delivery rule), Reopen,
link and unlink. New task opens the Ask box, the ONE task entry (task-first §15): the chat composer and attachments only; a send is a `[new task]` message (`newTaskMessage`) and the agent picks repo, kind and owner, or asks.
**Tasks from user messages** (§13): `orca spawn` / `orca task add` in a wake the user's message
started link the task to that message (`source`: `queued_message` ids + wake run id, a hidden marker
line in `task.text`, no schema change; `shared/taskSource.ts`, `server/taskSource.ts`), and a spawn's
brief gets `## The user's words`. `--source <id>|none` overrides. Only the user's own chat counts.
**Errands** (phase 3, `shared/errands.ts`, `server/errands.ts`): a session for ONE non-code task with
no repo, branch or PR. A `workstream` row under the reserved repo `@errand`, branch `t<id>` (no
schema change), cwd `<state dir>/errands/t<id>`. `orca spawn` with no `--repo` and a `--task` (or a
`--kind research|review|deploy|ops`, which makes the task) starts one; `orca send --task <id>`
resumes it or queues; `orca queue --task <id>`; `orca task assign <id> --new` briefs one from the
task. It launches through `agent.runAgent` (same MCP lockdown, yield hook, cgroup, secret masking),
permission = `orchestratorShell` (scoped under an outside grant), no check gate. It reports to the
chief like a worker; autoPr, the push read, the merge queue, upkeep and cleanup skip it. index.ts's
queued launcher sends `@errand` messages to `errands.launchQueued`. The task API's agent links carry
`chat` (`/api/turns?repo=…&branch=…`); `orca board` lists errands.

## Agent memory (`orca memory`, `orca wake`, the Memory page)

Design and the PR series: `docs/design/named-agents-and-memory.md`. Tables (named steps
`20261025-memory`, `20261025-scheduled-wake`): `memory` (the current state; `owner` = an agent name,
today only `chief`, or `shared`), `memory_revision` (APPEND-ONLY: no code updates or deletes it, a
test greps), `memory_link`, `scheduled_wake` (not `wake`: that word is one run). Store
`server/memory.ts`, pure rules `shared/memory.ts`, wakes `server/scheduledWake.ts` +
`shared/scheduledWake.ts`, page API `server/memoryRoutes.ts`, page `views/Memory.tsx` (`/memory`, `G Y`).
- **The server sets trust, never the agent** (`provenance`): an outside grant, an
  `[external message]`, a report from a `grantScope` worker or an outside read (`orca slack|gmail
  read`, WebFetch) makes a write `untrusted` with `source = outside:…`. A change keeps the lower
  trust; only the user's Mark trusted lifts it. Untrusted memories render fenced in their own section.
- **Only the user pins** (the page; no `orca` verb). Pinned = read-only to agents. Every change needs
  `--base <revision>` and `--reason`. Limits: 20 changes a wake, 200 a day, 2000 active per owner.
- **Every wake prompt** gets `## Memory` after the board: the core (pinned first, then own + shared by
  importance/recency/recalls, 4000 tokens), up to 8 full-text hits for the messages (1500 tokens),
  fired scheduled wakes, untrusted ones fenced. Only hits count as a recall, never the core.
- **The notes move is manual** (`bun run memory:move-notes [--confirm]`, never at boot). Until it
  runs the notes stay in the prompt and `notes set` works; after it they are read-only.
- **`orca wake --at|--on`** fires once (claimed by UPDATE … WHERE state = 'pending'): a time from the
  primary's minute tick, an event from `router.onNewEvent` (`pr:`, `worker:` = `orca.run.*`, `topic:`).
  A `pr:` event is ONE keyed row from any path (`mergedNotification`, key `merged:<repo>#<n>`): the
  merge queue, the cleanup pass's done list (`notify.mergedSeen`, merges of the last day) and the
  minute tick's read of each pending `pr:` wake's own PR (`scheduledWake.watchPrs`: any author, any age;
  CI and conflicts too). Before this, only the queue's own merge fired `:merged`.
  A fired wake is `[scheduled wake] …`, delivered as a report (MAX_WAKES and a pause apply), never the
  user's word (`isUserMessage`), a system line in the chat.
- **Reflection = "dreaming"** (`orchestrator.maybeReflect`, minute tick; writes memory only, no
  model weights): ONLY in idle time — no wake, nothing queued, no worker of it running, not paused,
  1 h since the last pass — then on `orca memory reflect`, a core over budget, or 6 h after the last
  pass, with something new to read (`reflectionTrigger`). It reads its turns since the last pass
  (`transcriptSince`, no reflection turns), worker reports, Orca checks (`checksSince`), signals
  (`transcriptSignals`: corrections, failed runs/checks, repeated questions), contradiction
  candidates, cut per part (`REFLECTION.budget`); it writes lessons and resolves contradictions
  (`--reason "contradicts m<id>: …"`). A wake MODE (`wakeMode: "reflect"`), not a grant:
  `REFLECT_VERBS` only, no shell, 40 changes. Each pass is a `reflection_pass` row (named step
  `20261025-reflection-pass`): `startPass` at launch (what it read), `finishPass` in the run-finished
  hook, Stop or a death (what its run's revisions changed); the page's Reflection tab shows them.
  `orca memory merge` keeps the lowest trust of its sources.

## Notification centre (toasts + the bell)

Flat notifications — one row per event, no threads — in a `notification` table (migration 15 — 13 and 14 were taken by branches open at the same time; `migrate()` tolerates the gap) shared
by both instances, so either machine shows the same centre. **One emitter, `server/notify.ts`**: the
row is written once (`db.addNotification`, idempotent on the event's `key` — `run:<runId>:<kind>`,
`check:<runId>`, `preview:<key>:<startedAt>:ready|failed`, `pr-ci:<repo>#<n>@<head sha>` — the commit, not the failing-check set, which flaps,
`pr-conflict:<repo>#<n>` — so a run finished twice by a restart's lease adoption, or a repo answered
by two instances, is one row), then pushed on the bus as a `notification` event that rides the
per-tab `/api/events` stream and is relayed between instances like steps and turns. Sources: the
run-finished hook (`finished`, `needs_input`, `failed`; `check_failed` beside the run's own event,
even when an autofix continues the branch; a `compact` is silent; the orchestrator's own wake is
reported only when it died or asked you something, and its Open opens the window), the Stop route
(`stopped` — a stopped run is superseded in `agent.ts` and never reaches the hook, and a discard is
not news), a watcher after `preview.start` (`preview_ready` with the URL you'd open, else
`preview_failed`; a preview you stop mid-boot is forgotten), and the `/api/prs` answer
(`pr_ci_failed`, `pr_conflicts`), and the merge queue (`merged`, `merge_refused`; its red CI reuses
`pr_ci_failed`), and automatic PR upkeep (`auto_address`, `upkeep_gave_up`). **Needs input is a heuristic** (`asksForInput`): a reply whose last
line is a question, or `requires_action` — nobody has a cleaner signal (CLAUDE: a question is still
`end_turn`). Titles are the card's title, else the branch. Rows are pruned past 30 days by the writer.
The decisions are pure in `shared/notifications.ts` (what an event is, what pops, how the stack is
cut, grouping by day); the browser mirror is `web/src/lib/notificationStore.ts` (loads once, holds
the tab's stream, catches up by `since` on reconnect; toasts pop only for rows newer than the first
load and younger than ten minutes); the surfaces are `components/Notifications.tsx`: the toast stack
bottom-LEFT, growing up from just above the bell (`stackAnchor`, measured from the bell; full width
above the bottom bar on a phone), so the orchestrator's window keeps the
bottom-right. It copies branch-demo's inbox toasts — sonner's stack — in CSS, no dependency
(`stackLayout` / `toastMotion` / `swipeOut` / the `HideClock`, all pure): newest in front, three
showing; past one they collapse behind it (14px lift, 5% smaller each) over a count bar with Mark
all as read; hover spreads them by their real heights; slide in from below, drop out over 200ms; swipe
left or down is the ×; auto-hide pauses while hovered, touched or the tab is hidden. A toast for a
finished run or a ready preview hides itself after 6s (still unread), a problem or a question stays
until dismissed — `KIND_META.persistent`. **Notifications always persist, and have ONE state —
unread or read.** There is no Clear and no delete route (only the 30-day prune removes a row; the old
`dismissed_at` column is ignored, its rows read as read): the × on a toast or a centre row, a swipe,
opening it, any quick action and Mark all as read all just `markRead`, which also takes its toast
off the stack. A toast's title opens its workstream's Chat tab (the agent page, a PR's included), composer focused.
**Quick actions** on every toast and centre row, shown on hover / focus (always on a touch screen),
as size-7 ghost **icon buttons** (lucide icon, aria-label, a `Tip` tooltip — `components/ui/tip.tsx`
— with the `Kbd` keycap where a shortcut exists; a failed action's Ask / Copy are two of them):
the kind's one or two verbs, the first primary (no Read button — acting marks it read), then **Open,
always, always last**, labelled just Open (its workstream's Chat tab with the composer focused; the
orchestrator's panel, composer focused, for its own wake) and, on an
unread centre row, the × — chosen by the pure `notificationActions` (`workstream.ts`), which drops
one whose prerequisite is missing (no live row, PR URL, failed check). CI failing / conflicts →
Address PR (`store.addressPr`) + View PR (GitHub); check failed → Fix (`autofixInstruction` as a
follow-up) + View output; finished / needs input → Reply (the Chat tab, `?reply` focuses the
composer); failed / stopped → Retry (`RETRY_INSTRUCTION` on the same session) + Open chat; preview
ready → Open preview + Stop; preview failed → Retry test + View log; a failed action (local) → Ask the orchestrator + Copy; the orchestrator's own wake →
Open only. Verbs run in `ActionButton`, so a
failure is the action-error toast with Ask the orchestrator), and
the bell at the sidebar's foot with the unread count, opening the centre: one compact header —
the title, an Unread (its count) / All `Segmented`, a Mark all as read icon — over the rows grouped
by day. It opens on **Unread**, so a read row is out of view yet one click away under All; the
choice is remembered (`orca.ui.v1.notificationFilter`). The per-kind chips and the header's
do-not-disturb toggle were dropped as noise (DND lives in Settings; the bell shows it). Settings: do not disturb, per-kind toasts, and browser
notifications (urgent kinds only, while the tab is hidden; the permission is asked for when switched
on). Preferences are per browser (`orca.notifications.*` in localStorage); the rows are not.
**The Inbox is the one place for what needs you** (`/inbox`, `views/Inbox.tsx`): the bell's rows are
Inbox rows too (source Orca, `shared/inbox.ts` `notificationRows`; a bell row that copies an inbox
event by key is left out), with ONE read state (a notification row reads the notification; an event
and the bell's copy of it read together, by key) and ONE unread count for the bell and the Inbox nav
item (`lib/inboxUnread.ts`). Mute on a notification row mutes its kind. The bell is the quick view,
with See all.

## Deploying (a cloud box + the laptop, one database)

The two instances are named **`local`** (the laptop, `ORCA_INSTANCE=local`, bound to
`127.0.0.1,<its tailnet ip>` so the box can reach it) and **`cloud`** (the EC2 box, `orca-flow-box`).

**Reaching the cloud box (`orca-flow-box`).** EC2 `i-07de815c13bc95313`, m7i.xlarge, `eu-west-2`,
on the tailnet `pony-hawksbill.ts.net` as `100.115.134.63` (`tag:orca`). It has NO SSH and no
public address: a shell is AWS Systems Manager — interactive
`aws ssm start-session --region eu-west-2 --target i-07de815c13bc95313`, or non-interactive
`aws ssm send-command --region eu-west-2 --instance-ids i-07de815c13bc95313 --document-name
AWS-RunShellScript --parameters 'commands=["…"]'` then `aws ssm get-command-invocation --command-id
<id> --instance-id i-07de815c13bc95313`. `Token has expired and refresh failed` means the laptop's
`aws sso login` is due; a worker cannot run it. On the box: the checkout is `/opt/orca` (user
`orca`, env `/opt/orca/.env`), the service is systemd `orca` (`journalctl -u orca`), auto-deploy logs to
`~orca/.orca/autodeploy.log`, Postgres is on `localhost:5432`. Orca itself:
`https://orca-flow-box.pony-hawksbill.ts.net` (`tailscale serve` 443 → 8787, `ORCA_SERVER_URL`) or
`http://orca-flow-box:8787` from any tailnet device; the API has no auth. The orchestrator and the
workers it places on `cloud` already run ON the box — for them it is `localhost:8787`, the
checkout and the logs are local files, and no SSM is needed. From a phone, Settings → Instances →
Open terminal is a shell on it.
`instances` in the app config holds both addresses, so a workstream can be placed on either from
either, and the orchestrator (`orchestratorOn: cloud`) can `spawn --on local`.

Two instances share the Postgres database; each names itself (`ORCA_INSTANCE`, default hostname).
**The laptop does not depend on the box being up.** Its `ORCA_DATABASE_URL` names the box's Postgres,
so a box outage is a database outage: the laptop's bridge runs in degraded local mode (Architecture)
— it boots, serves the board from the cached config and its own worktrees, runs agents and journals
their turns, and replays them when the box is back. What it cannot do meanwhile: show the box's
workstreams, chat history from before the outage, the orchestrator (if it lives on the box), queued
messages and notifications. **The dev launcher supervises the bridge** (`scripts/dev.ts` →
`scripts/supervise.ts`): a plain `bun run server/index.ts` restarted when it exits (1s backoff,
doubling to 15s, reset after a minute up) and restarted at once on an edit to `server/`, `shared/`,
`web/src/workstream.ts`, `orca.config.ts` or `.env` (its own debounced `fs.watch`). It used
`bun --watch`, which does NOT re-run a script that died of an uncaught error — it waits for an edit
— so after the crash the board stayed down until someone restarted `bun run dev`. The box's systemd
unit restarts on its own.
A repo may be checked out on SEVERAL instances; **a workstream lives on the instance holding its
worktree.** `verbs.placement` decides where a request goes: an explicit `instance` (the New-draft
box's "run on" picker, the orchestrator's `spawn --on`) → the worktree's home, read from
`worktree_inventory` by branch or path → the repo's `runsOn` (its DEFAULT placement) → here.
`forwardToOwner` forwards to that instance's URL from `instances` (after `server/peer.ts`'s TCP-connect probe:
an offline laptop black-holes its tailnet address, so an unprobed forward or `/api/usage` merge hung >60s and
held a browser connection; the probe answers in ≤2s and caches down 30s / up 15s), except the `DATABASE_ONLY`
routes, which any instance answers — `/api/agents` among them: every instance lists its own
worktrees (when the repo is on disk here, `verbs.repoHere`) plus what the others published. The
board tags each card with its instance once there is more than one (`instanceChoices`). The
orchestrator's `board` spans instances (`on:<instance>`), and `send`/`address` call the workstream's
home over HTTP (`viaInstance`, the `/api/workstreams/{spawn,followup,address}` routes). **The
orchestrator itself lives on ONE instance — `orchestratorOn`:** its routes are forwarded there and
other instances post worker reports to `/api/orchestrator/event`, so one process wakes it (two
resuming one session at once was the "one message behind" bug). Unset, it wakes wherever it is
spoken to — fine for one machine, wrong for two. **Moving a workstream** (`verbs.moveWorkstream`, the card menu's
"Move to <instance>", `orca move --to`): the branch is pushed to origin, the worktree here is
removed, the target adopts the branch over HTTP (with an explicit `instance`, since the inventory
still lists it here until the next publish), and the session pointer is cleared — the provider's
session file is on the old host's disk, so the next run there takes the portable-transcript rung.
Turns and enrichment are in the shared database and need no moving. Not while its agent runs.
**Preview state lives on the server; a browser is a view of it.** The bridge that starts a
preview records where in the branch's enrichment (`previewInstance: {instance, key, startedAt}`,
`verbs.startPreview`); the stop route clears it (`db.clearPreviewPlacement`, by key). The card keys
its preview by that record (`store.previewKeyOf` — the key is a path on the OWNER, e.g. the box's
own checkout after "Test on cloud") and sends status/stop there, so a refreshed page or another
device shows Starting/Open/Stop with no click. Each instance publishes its running previews to
`preview_inventory` (migration 12; the 10s publish tick, and right after a start/stop), and
`/api/previews` (database-only) answers its own live plus the others' published, hiding a machine
silent for `PREVIEW_STALE_MS`. **URLs are per viewer:** a service carries `url`, the owner's address
(`ORCA_PREVIEW_HOST`, else its `instances` host), and `localUrl` when the ANSWERING bridge has it on
loopback — its own preview bound to 127.0.0.1, or a forward (`server/forward.ts`). **The tailnet
`url` is the default everywhere; the forward is the exception**, only for a repo with
`previewSecureContext: true` (branch-demo: `crypto.randomUUID` is undefined on a plain-http tailnet
name, the page was blank). **Such a repo is also served over HTTPS on the box** (`server/tsserve.ts`):
`preview.start` runs `sudo -n tailscale serve --bg --https=<H> http://127.0.0.1:<port>` per service
(`<H>` from `portRange`, which the tailnet ACL admits; `httpsNextPort` adds H+1 → port+1 for a
collab socket), `url` becomes `https://<ts.net name>:<H>`, commands read it as `{url:<svc>}` and
`{hosts}` (`preview.expandCommand`), and stop removes exactly those entries. On when
`ORCA_PREVIEW_BIND` is not loopback and the tailnet grants a cert (`ORCA_PREVIEW_HTTPS` 1/0
overrides); a failed serve falls back to plain http. For such a repo, when a preview status
is relayed from its owner (or listed for a page served from localhost — the owner tags each published
row `secureContext`, since the viewer can't map the owner's path to a repo), the opened service's
port is forwarded on loopback here. Without the flag no forward is opened and every device gets the
owner's `url` (opening Orca's own preview from the laptop sent Finn to localhost when he wanted the
tailnet). **A preview command binds `{bind}`** (`ORCA_PREVIEW_BIND`: loopback on a laptop, the
tailnet address on a box) and embeds `{host}` (`ORCA_PREVIEW_HOST`) in any URL the app hands the
browser; a Vite app also needs to allow the tailnet Host header or it 403s with "Blocked request."
Vite 5 (`web`'s is 5.4.21) checks `server.allowedHosts` itself — `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`
is not a Vite env var, so exporting it in the preview command does nothing by itself; `web/vite.config.ts`
reads `ORCA_PREVIEW_HOST` and `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` (comma-separated) into
`server.allowedHosts` (never `true`, which would accept any host) — Orca's own preview command:
`cd web && export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS={host}
&& bunx --bun vite --host {bind} --port {port}`. branch-demo's `frontend/vite.config.ts` has no such
read yet, so its own preview would 403 the same way for a viewer not on localhost (see README).
Plain TCP, so
Vite's HMR websocket rides it; dropped on stop; a port a local preview holds gets no `localUrl`. The
browser opens `localUrl` only from a page on localhost (`previewHref`), else `url` — a phone opens the
owner's `url` — the HTTPS ts.net one for a `previewSecureContext` repo on the box.
**Attachments are in the database, not on a host** (`server/attachments.ts`, migration 16): the
upload stores the bytes (20 MB per file, pruned past 30 days) and answers `orca-attachment://<id>/<name>`
references in its `paths` field; `agent.launch` — the one place every launch passes, whether queued,
proxied to `orchestratorOn` or forwarded to a workstream's home — swaps each for a file under ITS
state dir (`attachments/<id>/`, cached by id). A legacy plain path is kept if it exists there, else
reduced to its name and marked unavailable — another machine's temp path never reaches an agent.
The chat shows a message's files (`/api/turns` decorates each turn with `attachments`, read off its
stored prompt; `Attachments` in `views/Chat.tsx`: a thumbnail for an image, a named chip otherwise),
each opening `GET /api/attachments/<id>` — served from Postgres by any instance, sandboxed and
`nosniff`. **The reverse:** an agent reply that names a file under the attachments dir (a `shot: <path>` line,
a bare path, a markdown image of one; never in code) carries it as `turn.replyAttachments`
(`replyAttachments` in `workstream.ts`, linked by id, never copied; a shot keeps `/api/screenshots/<id>`), drawn
under the reply by the same `Attachments` chips. **The orchestrator forwards them:** its wake prompt lists the ids under `## Attachments`,
and `orca spawn` / `orca send` take `--attach <id|path>` (repeatable; `bin/orca` collects a repeated
flag) — an id, or a file on its own machine, which is stored like an upload (`attachments.forward`) —
appended to the brief / message as references, so the worker's instance materialises them at launch.
`tests/attachmentsRelay.test.ts` drives two real bridges (upload on one, run, the orchestratorOn
proxy and spawn/send `--attach` on the other). (History: a laptop's `/var/folders` path reached the box's
agents, which couldn't open it.)
**Slack posts from the instance you click on** (`/api/slack` is in the answer-here set): it needs no
worktree, only `SLACK_TOKEN`, which lives on the laptop — forwarded to the box it failed with no token.
**Machine metrics history:** each instance samples ITSELF once a minute (`startMetricsSampler` in
`server/health.ts`, started from `server/index.ts`, reusing `health()`) into `instance_metric`
(migration 11: instance, `at`, cpu %, load1, memory used/total, disk used; migration 13 added
`running_agents` — the count of leases `lease.live()` finds live at sample time, not agent.ts's
in-memory `runs` map, so a sample taken right after a restart still counts what's genuinely live;
nullable, so a pre-migration row reads back as 0 rather than null; indexed on `(instance, at)`).
Every insert also deletes that instance's own rows older than 32 days (a whole month for the Cost
cell), so retention
needs no second timer; a failed write is logged and swallowed. `GET /api/health/history?instance=&hours=`
(24 by default, at most 720) is database-only and its `instance` is a filter, never a forward, so
either machine graphs the other even while it is down. Each machine's card (Overview, Usage) draws
CPU and memory over 1h / 6h / 24h / 7d as inline SVG (no charting dependency). Over 6 hours they are
one line each from this history, downsampled to ~300 points. **Up to 6 hours they come from the
bridge's own 15 s ring** (`server/liveMetrics.ts`, in memory, no table, emptied by a restart;
`GET /api/health/live?hours=`, forwarded by `?instance=` like `/api/health`): the WHOLE box, never
split by workstream (Finn's call) — CPU as stacked work + hatched iowait (0–100 % of all cores; load
is a number in the caption and tooltip, never a second axis), Memory as stacked used + cache under a
dashed agents-slice MemoryMax, and **Swap** (swap in use, GB, axis = the swap file's size,
`swapTotalGb` on the answer; iowait in its tooltip). Swap replaced a Disk IO chart (read + write
MB/s under the gp3 cap, `ORCA_DISK_CAP_MBS`) at Finn's request on 2026-10-22: the MB/s said nothing
he could act on, while the gaps in every chart that day were the box paging a preview's 3 GB out to
disk. The ring still samples the MB/s (`orca machine` reports them). On macOS (no `/proc`) the ring reads CPU from `os.cpus()` (iowait 0), and memory
(`vm_stat`) and disk (`ioreg` byte counters) take turns, one small spawn a tick (`createDarwinSampler`).
The card's Status reads Online from a fresh sample too (`instanceStatus`). `StackedChart` (`components/console.tsx`) is their chart; hover or tap opens the shadcn
tooltip with the values at that time. An older bridge without the route keeps the lines. Beside them,
in the `LineChart` design, an **Agents** chart (`running_agents` over time). There is no Disk used
chart any more (removed at Finn's request, #359): the disk figure stays in the details grid's **Disk**
cell (worktrees, preview databases and test containers are what fill the box), and Disk IO (above)
covers throughput for the ranges it's available for. **`orca machine`**
(`GET /api/machine`, `liveMetrics.machineReport`; a read verb) gives the orchestrator the SAME numbers
as the card, from the same ring through the same `liveAnswer` and the card's own `liveCharts`
(`workstream.ts` `machineSummary` / `machineText`), so the two never disagree and lag at most one
15 s sample: now (the newest sample), 5 min and 1 h for CPU work %, iowait %, load per core, disk
read / write MB/s, memory used / cache / available GB, swap used GB and OOM kills, plus the heavy
queue's running and queued counts. `--on` reads another instance's `/api/machine`; `--json` prints
the report with the last hour's raw samples. There is
no Bridge memory chart any more (removed at Finn's request); `bridgeRssMb` is still on `/api/health`
and recorded in `instance_metric.bridge_rss_mb` (named step `20261019-instance-metric-bridge-rss`).
**OOM kills** are red marks on the Memory chart, counted in its caption: a run the cgroup ceiling
killed (`server/cgroup.ts`) bumps `health.noteOomKill`, and the next sample writes the count to
`instance_metric.oom_kills` (named step `20261013-instance-metric-oom-kills`; a failed write carries
it to the next). **Cost** is NOT a chart (a constant rate made a straight ramp that said nothing the
rate didn't; before that, the first cut summed the runs' `total_cost_usd` — model spend, wrong in
intent, the Usage card's business). It is the details grid's **Cost · this month** cell: the
instance's hourly rate × the hours its samples show it UP since the 1st (UTC) — consecutive samples
more than 5 minutes apart (`UPTIME_GAP_MS`, the sparkline's gap) mean it was down and add nothing
(`db.uptimeMs`, one SQL window query; `health.monthCost`, on `/api/health` as `month`), the rate ×
hours in its tooltip (`monthCostLabel`). Cost Explorer was considered: the instance role is SSM-only,
and its data is daily with a ~24h lag, so at best it could add a "billed" figure, never a live one.
**The rate**
(`health.instanceRate`, on `/api/health` as `rate`): the app config's `instanceHourlyUsd[<instance>]`
(editable in Settings' Machine cost card → `POST /api/config/instance-rate`, which sets one entry
and leaves the rest of the document alone), else on EC2 the type + region from IMDSv2 priced from
the small built-in on-demand table `EC2_ON_DEMAND_USD` (source `estimate`; the box, m7i.xlarge in
eu-west-2, is $0.2331/h), else 0 — the laptop — whose Cost cell is "—". The rate is today's, applied
over the whole month (no rate history). `ORCA_HOURLY_USD` / `ORCA_BILLING_SINCE` are gone.
`instance_metric.cost_usd` (migration 17) is left in place but UNUSED by current code — an
instance still on a build before #165 keeps backfilling model spend into it (a laptop on old code
once showed $1770 on its "Cost accrued" for the same reason); dropping it would be a migration of
its own for no gain. All four come from the
one `/api/health/history` poll. Every chart and the card's header stats come from ONE series
(`instanceSeries`): the live `/api/health` reading, when newer, is the newest sample and every line's
raw last point, so a header stat can never disagree with where its line ends. The Instances heading's
refresh (`RefreshVitals`) refetches every shown health + history at once.
**On darwin, memory used comes from `vm_stat`** (active + wired + occupied-by-compressor pages,
Activity Monitor's own formula), not `totalmem() − freemem()` — macOS's `freemem()` is only the
truly-free page count and reads near-100% on every healthy Mac; `sysctl -n kern.memorystatus_level`
rides along as `memPressurePct`/`memPressure` (linux keeps `totalmem() − freemem()`, which already
tracks `/proc/meminfo`'s `MemAvailable`).
**Conversation loading with a remote database:** the chat is **paged**. `GET /api/turns?limit=50`
returns `{ turns, older }` — the newest page (oldest first) and an opaque cursor
(`<started_at>~<turn.id>`, exact across equal timestamps; `db.turnPage`) for the page before, which
`?before=<cursor>` fetches (null once the first turn is in hand). Paging bounds what is fetched; a **mounted
window** (`CHAT_WINDOW`, two pages; `capWindow` / `revealAbove` / `revealBelow` in `workstream.ts`)
bounds the DOM: scrolling toward an edge remounts loaded turns and unmounts the far side, one edge
per commit so the scroll anchor stays exact. In the orchestrator's chat styling, turns older than the
newest `RECENT_FULL` show their answer's first lines + Show more, and in its Chat channel each run of
agent turns folds into one marker line (`channelItems`; the channel filter runs over the loaded page). Without `limit` the whole array
comes back as it always did, so an older client keeps working. `ChatPanel` opens on the newest page
(`TURN_PAGE_SIZE`), fetches the next older page as you near the top (or on the "↑ earlier turns"
click, for a page too short to scroll) and restores `scrollTop` by the height added above
(`anchoredScrollTop`) so the turn under the eye stays put; a refresh (a `turn` event, a send)
re-reads the newest page and merges it over what is loaded (`mergeLatestPage` /
`prependOlderPage`). It follows the tail only while at it; scrolled up, new output lights a "New
messages" jump button instead of yanking the reader down. Turns whose `instruction` is stored ship
`prompt: ""` — the chat never shows the prompt, and the orchestrator's 375 prompts (its board
snapshot and notes, every wake) were 3.6 MB of its 5.3 MB conversation. Steps ride along for the
newest `STEPS_FOR_PAGE` (10) turns of a paged request, `STEPS_FOR_TURNS` (40) of an unpaged one,
in ONE query (`db.stepsForRuns`); other turns fetch theirs on unfold
(`/api/turns/steps` from seq 0). One query per turn over a 6ms link made a 300-turn conversation
take seconds to open; the whole 5 MB over the tailnet did too, and 375 markdown turns took ~0.8s to
render where 50 take ~0.1s. Leases, the ledger, handoff
files, `~/.claude/projects` backfill, preview ports, and `/api/usage` are **per host** — they
describe the instance that answered, which is right for leases and wrong-but-tolerable for the
usage meter. `deploy/orca.service` is the systemd unit; `bun run build` then `bun run server` is
the whole deploy. **Provisioning a box:** `deploy/provision.sh` launches an EC2 instance (default
VPC, a security group with NO ingress, the SSM instance profile) with `deploy/cloud-init.yaml`,
which installs Postgres, Tailscale (auth key read from SSM Parameter Store
`/orca/tailscale-authkey`), Bun, the Claude CLI, hydra + shim and `gh`; sign-ins can't be
unattended, so after first boot `gh auth login`, clone to `/opt/orca`, `hydra add …`, then
`deploy/bootstrap.sh` builds, writes `.env` bound to loopback plus the tailnet address and starts the unit. The
laptop points `ORCA_DATABASE_URL` at the box's Postgres over the tailnet. Modelled on a teammate's
"chorus-server" (m7i.2xlarge, Ubuntu 24.04, SSM-only). The unit's `PATH` must hold `~/.local/bin` (hydra + the `claude` shim) and
`jq`/`curl` (hydra's dependencies), and the box runs `hydra add … ; install.sh --shim` once. `.github/workflows/check.yml` runs the gate on Linux, which is where a
macOS-only path (Keychain, `clonefile`) or a tool-flag difference would show first. **Pin the
Claude Code version on the server:** `--bare` is slated to become the default for `-p`, and bare
mode never reads OAuth credentials, which would silently break every subscription-login launch.
**Auto-deploy:** `orca-autodeploy.timer` runs `deploy/autodeploy.sh` every minute so the box picks
up `main` without a manual deploy. Each tick: fetch `origin/main`; if HEAD already matches, no-op.
Otherwise, refuse while busy — the orchestrator is mid-wake (`GET /api/orchestrator` →
`running:true`), and just log `deferred: busy` to try again next tick; a live agent-run lease
(`~/.orca/leases`) does NOT count as busy, because a worker survives a bridge restart
(`agent.adoptLeases` re-adopts it), unlike an orchestrator wake, which is the whole reason for the
busy rule. Otherwise `git pull --ff-only`, then `bun install --frozen-lockfile` if `package.json` or
`bun.lock` changed between the old and new HEAD (a PR that adds a dependency, like #192's
@radix-ui/react-hover-card, would otherwise build against stale `node_modules` and fail with a
Rollup unresolved-import error while the box silently kept serving the old build), then `bun run
build`, then `hydra update` (hydra is its own checkout and nothing else updates it on a headless
box; a failure logs one line and never blocks the deploy; no restart needed, hydra is read at each
launch), and only on a successful build the restart, then poll `/api/config` until it's back.
**The restart has no gap (2026-10-23):** the unit is a template with two slots (`deploy/orca@.service`,
`orca@a` / `orca@b`, one enabled at a time) and the bridge listens with `SO_REUSEPORT`
(`ORCA_REUSE_PORT=1` in the box's `.env`; `reusePort` on `Bun.serve`, off by default so a laptop's
second bridge still fails loudly). The script starts the idle slot BESIDE the running one, waits until a
request reaches the new process (`bridge.pid` on `/api/config`), then stops the old slot — so nothing
ever finds 8787 closed; the old process releases the instance lock as it drains and the new one takes the
duties within seconds, as any restart did. A new slot that never answers is stopped and the old keeps
serving. Without `ORCA_REUSE_PORT` in `.env` the script falls back to `systemctl restart`. (History: each
deploy was ~2 s with nothing listening; with PRs landing in bursts the board sat on a 502 several times
an hour.) A failed install or build never restarts the service — the old build keeps serving — and its
log tail goes to `~/.orca/autodeploy.log` (one line per tick). Pause it with
`systemctl stop orca-autodeploy.timer`; `deploy/bootstrap.sh` installs and enables it, scoped by
`deploy/orca-autodeploy.sudoers` to exactly `systemctl restart orca` for the `orca` user.
**A Mac updates itself the same way** (`deploy/install-local-autodeploy.sh`, docs/SETUP.md "Local
machine"): a `dev.orca.bridge` LaunchAgent runs the BUILT bridge (not `bun run dev`, whose watch
restarts the bridge on the pull, before install and build pass) and `dev.orca.autodeploy` runs the
same `autodeploy.sh` each minute with `ORCA_AUTODEPLOY_MODE=launchd`: it skips a checkout off `main`
or with uncommitted tracked changes, and restarts with `launchctl kickstart -k`.
**Orphan reaper:** a preview that dies with a bridge crash, a reaped worktree, or a worker's own
test run leaves its `orca_*` database behind — nothing else drops it, and the box had 8 of them
(~6.6 GB) accumulate before `server/preview.ts`'s `reap()` existed. It runs at startup and hourly
(`server/index.ts`): lists `orca_%` databases on each repo's preview Postgres (`server/previewdb.ts`,
connected the same way `scripts/preview-db.sh` is, from the repo's own `.env`), computes orphans
against every repo's live worktrees plus every tracked preview key (`orphanPreviewDbs`), skips
anything younger than 2 hours (a preview mid-clone), and drops the rest via `preview-db.sh drop`.
The same pass removes a repo's `testContainerPrefix` Docker containers (branch-demo's test harness
leaves `branch_demo_test_postgres_<port>` running) older than 3 hours, via `server/docker.ts` —
silently skipped when `docker` isn't on the box. `/api/diagnostics` reports the last pass (`reap`).
**Per-worker memory ceiling** (`server/cgroup.ts`): the incident this exists for — an m7i.xlarge
(16GB) ran 4-5 concurrent builds, the kernel OOM killer fired on the whole system, load average hit
49, and Postgres/Tailscale/SSM were unreachable for 12 minutes. Every agent run now gets its own
`systemd-run --user --scope -p MemoryMax=<repo's agentMemoryMaxGb, default 4>G -p
MemorySwapMax=0 -p CPUWeight=<agentCpuWeight, default 50>` — a worker's runaway build or headless
browser is OOM-killed inside its OWN cgroup, never the box's. There is deliberately no cap on
concurrent workers (Finn removed the orchestrator's once, for the same reason): the fix is bounding
the blast radius of ONE, not limiting how many run. `--user` (not the system manager): a non-root
`systemd-run --scope` against the system manager needs polkit authorization a headless box can't
grant interactively, but `--user` has no such check — it only needs a reachable user bus, which
`orca` (a service account, never logged in) doesn't have by default. `loginctl enable-linger orca`
(`deploy/bootstrap.sh`, once) starts a user manager at boot regardless; `cgroup.available()` checks
the bus socket itself (`/run/user/<uid>/bus`), not just the `systemd-run` binary, so a CI runner or
an unprovisioned box — which has the binary but no lingering — degrades to unwrapped, unchanged
behaviour rather than failing every run. `prlimit --as` was considered and rejected: it bounds one
process's own address space, not the tree a build or a browser spawns, so it would not have capped
the incident at all. A run killed this way is detected from BOTH signals — exit 137 (plain SIGKILL)
AND `systemctl --user show <scope> -p Result` reporting `oom-kill` (briefly, before the scope is
GC'd) — so a run you stopped yourself, which also exits non-zero, is never mislabelled; its turn
gets stop reason `error` and a response of `out of memory (<N> GB ceiling)`, and the ledger records
`errorKind: "oom"`. `deploy/orca.service` separately reserves `MemoryMax=` ~85% of the box's RAM for
the bridge's own tree (previews, git/gh, anything it runs directly — NOT agent runs, which have
already left this cgroup for their own scope by the time they'd count against it) and sets
`OOMScoreAdjust=-500` so the bridge is the last thing a true system-wide OOM kill would pick.
Postgres and Tailscale are untouched: they are separate systemd units, never children of
`orca.service`, so they were never inside either limit — the two settings just make sure nothing
Orca does crowds them out of the 15% left over.

**Agent OOM score and slice** (`server/cgroup.ts`; the 2026-10-18 OOM): agents inherited the
bridge's `oom_score_adj` -500, so a memcg OOM killed the user manager instead. Every agent now
starts at +500 through a `sh` wrapper (`withOomScore` — never `-p OOMScoreAdjust=` on a scope: systemd
255 refuses it and every run fails) and runs in `orca-agents.slice`, whose `MemoryMax` the bridge sets
before each launch. A user manager that does not answer (lingering on) starts the run unscoped. When
a run ends (an adopted one too), `agent.stopRunScope` stops its `orca-run-<runId>.scope`, after the
OOM read: a dev server or build the worker left behind dies with it (2026-10-19: 1.7 GB for 14 min).
**Screenshots** (`server/screenshot.ts`): workers can't run a browser (the OOM above), so the bridge
runs ONE — `POST /api/screenshot` (url, viewport, dark, wait-for, click/scroll/wait steps) queues on a
box-wide queue (one capture at a time), launches a fresh `chrome-headless-shell` over CDP inside its
own `systemd-run --user --scope` (`cgroup.scopedCommand`, `MemoryMax=1.5G`, no swap), times out at
45s, and kills the browser after EVERY job — nothing idles. The PNG goes to an `AttachmentStore`
(disk, `~/.orca/attachments/shots`, until attachments move to Postgres); `GET /api/screenshots/:id`
serves it. Workers get `bin/worker/` on PATH (`agentEnv` — not `bin/`, whose `orca` is the
orchestrator's) and `orca-shot <url> [--viewport 390x844] [--dark] …`, which prints `shot: <path>`;
every worker prompt says it is the ONLY way to take a screenshot (`SCREENSHOTS`), and shot paths in a
reply ride the worker report (`reportedShots` in `workerEvent`). `--type <text>` types into the
focused field. **Remote PR previews** (`server/remotePreview.ts`, rules in `shared/remotePreview.ts`,
`docs/remote-previews.md`): a repo's `remotePreview` (`github-deployment` | `github-check-or-comment`
| `template`, optional `login` by secret NAME) lets `orca-shot --preview [/path] [--pr N]` shoot the
preview of the PR's HEAD commit (never an older commit's URL; the worktree must be pushed), after a
wait and a login, through the same queue. A form login's cookies stay in memory per run + origin.
**Heavy commands** (`server/heavy.ts`): agents ran Playwright, Jest, eslint and builds at once and
OOM-killed each other in `orca-agents.slice`. Finn removed the slice's CPUQuota: this queue is the
ONLY CPU control, so it must see every heavy task. A box-wide slot queue, like `orca-shot`'s but with
N slots. Kinds: e2e, test, lint, build, migrate, serve (a local server for a test). Limits per kind
and in total, plus a CPU cost per kind against `cpuBudget` (defaults: e2e 1.5, build 1.5, test 1,
lint 1, migrate 0.5, serve 0.5; budget 3 on the 4 vCPU box), and a memory cap per kind
(`memoryMaxGb`: e2e, lint, build 6 GB, test 4, others 2) whose running sum stays under the agents'
slice MemoryMax minus 3 GB (only with a user bus; a 3 GB cap made a 3.5 GB `tsc` thrash
node_modules off EBS, 2026-10-19) — all `heavyQueue` in the app config.
FIFO across the budget and the total (a small job never passes a large one); only a full kind is
skipped. A max wait, and a max run time per kind (serve 60 min, the rest 30). Workers run `orca-run
[--kind …] -- <cmd>` (`bin/worker/orca-run`, `POST /api/heavy`, NDJSON like `/api/screenshot`): the
slot lives as long as the held request, so a killed CLI frees it; `agent.launch` puts `ORCA_RUN_ID`
in the run's env and its exit calls `releaseRun`; a sweep frees a dead pid or a slot past its max
run time and stops its command. Each granted command runs in its own capped scope in
`orca-agents.slice` when the box has a user bus. Orca's own post-run check takes a `build` slot too
(`runCheck`, released on every exit path, `ORCA_RUN_SLOT` set so its shims pass through), and
`server/heavyLeaks.ts` records, every 15 s, heavy processes in the slice with no slot: the card's
and `orca machine`'s `unqueued heavy: N (names)`. `bin/worker/.heavy-shim` is linked as every heavy
tool, as npx/bunx, as npm/pnpm/yarn/bun (by the package script's NAME — npm puts node_modules/.bin
first, so a script's own tools never reach a shim; `npm ci` / `npm install` are builds) and as bash (`bash <file>` by the file's name);
jest and `playwright test` get one worker unless the call sets one. `ORCA_RUN_SLOT` stops a nested
call from queueing again, and `ORCA_RUN_BYPASS=1` is the escape hatch. Every worker prompt carries
`HEAVY_COMMANDS`. With no bridge, `orca-run` runs the command anyway. The machine card lists running
and queued commands and the CPU in use (`heavy` on `/api/health`, `heavyQueueRows`).
**No worker browsers** (2026-10-19: branch-demo's committed `.mcp.json` started playwright and
chrome-devtools MCP servers in every worker; seven of each, with Chrome, pushed load to 29 on 4 cores).
Two guards. (1) `server/mcp.ts`: every claude launch gets `--strict-mcp-config` and Orca's own
`--mcp-config` — only the repo's `mcpAllow` servers from its `.mcp.json` (default none; the
orchestrator: all of its cwd's), never a browser server — plus `--disallowedTools
mcp__playwright,mcp__chrome-devtools`. (2) `server/browserWatch.ts`: every 30 s the primary kills a
browser or browser MCP server in `orca-agents.slice` outside orca-shot's scope and the test queue's
`orca-heavy-*` slots, and records it on the card (`browserKilled`, a "Browser killed" pill) and as
a step in the run's transcript. The same pass kills an ORPHAN run scope: an `orca-run-<owner>-<runId>.scope`
of its own owner (`cgroup.scopeOwner`: a hash of the bridge's state dir; an untagged scope is
`~/.orca`'s) that no lease file in that state dir names, seen on two passes in a row. A scope of
another owner is never touched (2026-10-23: a test bridge with its own state dir killed every live worker). The `.heavy-shim` skips every directory with a `.heavy-shim` (two shim copies on PATH once
exec'd each other forever) and exits 127 when only shims are left. Until `bin/worker/orca-run` exists, a browser under `playwright
test` is kept as a test.
**Screenshots in PRs and on the agent page** (`server/prShots.ts`): shots are not stored per turn —
`workstreamShots` reads them off the branch's turns (reply + Verification). The newest
`PR_SHOTS_MAX` (6) go into the PR body's `## Screenshots` section (`withScreenshotsSection`: replaced
in place, the rest untouched; its `<!-- orca:screenshots ids -->` marker means an unchanged set is
never re-uploaded), hosted as ONE orphan commit on `refs/heads/pr-assets/<pr>-<slug>` via the git
data API (`gh api` blobs → tree → commit → ref) and linked `blob/<sha>/<file>?raw=true`. Only PNGs
from the shot store are uploaded. Triggers: Promote, `openWorkerPr` (autoPr), any run reporting
shots on a branch with an open PR (the run-finished hook), and **`orca pr-shots --repo r --branch b
[--pr N]`** (`POST /api/prs/shots`, on the worktree's instance — the files are on its disk) for a PR
opened with `gh pr create`. The reaper deletes a merged/closed PR's `pr-assets/<pr>[-…]` refs. The
agent page's Overview has a Screenshots card (`GET /api/shots`, by turn, newest first) and a worker
report in the chat draws its shot lines as thumbnails (`reportShots`); `/api/screenshots/<id>` asks
the other instances when the file isn't on this one.
**An Orca preview's `/api` is the branch's own bridge**, not main's :8787 (which made a branch's
Cost chart read main's numbers): `scripts/preview-orca.sh` runs the branch's `server/index.ts` with
`ORCA_PREVIEW_BRIDGE=1` (`db.previewBridge`) — shared database, never migrates, never publishes
inventory/previews/metrics, none of the startup side effects, every non-GET refused — and `web`
proxies to it (`ORCA_API_PORT={svc:bridge}`). A branch that predates the mode, or whose migrations
the database lacks, forwards to main instead; the top bar's `BridgeLabel` names whichever answered.

## Writing (STE, always)

Write all human-facing prose in **ASD-STE100 Simplified Technical English (STE)**. This includes
replies, reports, outcome sections, PR titles and descriptions, commit messages, review replies,
notes and the docs (`README.md`, `docs/`). Finn asked for this ALWAYS.

- Use simple words with one meaning each. Technical names and verbs are allowed (PR, commit, merge, CI).
- Use one name for each thing. Do not change the name later.
- Write at most 20 words in a procedure sentence and at most 25 words in a description sentence.
- Write one instruction in each sentence. Write instructions as commands.
- Use the active voice and simple tenses. Do not use -ing words as nouns or adjectives. Do not hedge
  with "would" or "could".
- Keep paragraphs short. Use lists for sequences.
- Do not apply STE to code, identifiers, file paths, commands, hashes, quoted error text or quoted
  user words.

The rules live in ONE place, `shared/writingStyle.ts` (`WRITING_STYLE`). Every prompt Orca sends
includes it: worker prompts through `withOutcomeContract` and `chatPrompt`, the PR description
prompt, and every orchestrator wake. Change the rules there, never in a copy.
`tests/writingStyle.test.ts` checks that each prompt builder includes it once.

## Conventions (follow these)

- **Adapter boundary:** all shell/network I/O lives in `server/{git,gh,slack}.ts` behind
  thin functions that take explicit args (no global config reads). Tests point GitHub
  calls at a fake GitHub server (`tests/helpers.ts` `installFakeGh`), swap the `gh` binary
  via a PATH shim for what still runs it, and run `git` against a scratch repo — so keep the
  git adapter shelling out to the real binary, not reimplementing it.
- **Pure logic in `workstream.ts`**, so it's testable without booting anything.
- **Browser polls use `poll()` (`web/src/lib/poll.ts`), never `setInterval(fetch…)`** — the bridge is
  HTTP/1.1, six connections per host across all tabs; clock-driven polls queued hundreds deep behind a
  busy pool and the PR page never loaded. Live push goes through the ONE stream (`lib/events.ts`).
- **Ponytail:** reuse `git`/`gh`, no bespoke machinery. Shortest working change wins.
- **Node is blocked behind an unset asdf** — always run Node-based tools through Bun:
  `bunx --bun tsc`, `bunx --bun vite`. Plain `bunx`/`npm` will fail.

## Committing (do this without being asked)

**Commit and push after every request, no matter how small — don't wait to be told.** The loop
for each task: make the change → **add/update the e2e test that proves it** → `bun run check`
(must be green) → `git commit` → `git push`. One focused commit per request, each with a clear
message. Never leave the working tree dirty at the end of a turn. If on the default branch and the
change warrants a PR, branch first; otherwise commit straight to `main` and push. End commit
messages with the `Co-Authored-By` trailer.

## Run & test

```
bun install
bun run dev      # bridge + Vite (edit orca.config.ts / env first — see README)
bun run check    # tsc --noEmit + bun test — the gate; keep it green on every change
```

`tests/workflow.test.ts` encodes the core problem as W1–W7. **It is the north star: if a
change breaks a W-test, the change is wrong, not the test** (unless the problem itself
changed). See `QA.md` for the manual equivalent against real GitHub/Slack.

**Every new feature or behaviour change ships with a test that exercises it end-to-end** —
a new numbered case in `tests/workflow.test.ts` (or a focused sibling), in the same style: drive
the real adapters (`git` against a scratch repo, `gh` via the PATH shim — see `tests/helpers.ts`),
no network, no mocks of our own code. When you *change* existing behaviour, **update the test that
covered it** so it asserts the new contract, don't just make the old one pass. Push pure decision
logic into `workstream.ts` so most of it is testable without booting anything. A change with a
runtime surface but no test is incomplete; the exceptions are pure docs/comment/style edits.
