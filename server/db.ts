// The durable chat history. Unlike the leases and the ledger (advisory operational state), this IS
// app state — a deliberate reversal of the original "no DB" rule, made once the conversation became
// something worth keeping rather than a cache of the last run.
//
// Why it exists: an agent's response lived only in `runs` (an in-memory Map in server/agent.ts) until
// a browser poll happened to collect it. A bridge restart, a closed tab, or simply a fast follow-up
// overwriting the map entry before the next 8s poll all destroyed the turn permanently. The fix is to
// write the turn where the data already is — at launch, and again at exit.
//
// POSTGRES, not SQLite: the database is becoming the shared source of truth for more than one Orca
// instance (a cloud box and a laptop, each executing its own worktrees against one database), which a
// file on one host cannot be. `Bun.SQL` ships with the runtime, so this costs no dependency. The API
// is async throughout — see `recordTurn` in agent.ts for how the one fire-and-forget caller keeps its
// synchronous signature.
//
// EVERY table carries `user_id` from the first migration. There is no auth yet (see `currentUser`)
// and exactly one user, but retrofitting row-level scoping later would mean revisiting every query in
// the codebase — so the column goes in now, while it is free.
//
// Retention is the point. Nothing is deleted: a finished workstream is ARCHIVED, so the conversations
// most worth chaining from (the ones whose branches got merged and reaped) survive. Turn granularity
// is prompt + final response + structured outcome — what you'd feed a model — not the provider's raw
// event stream, which is far larger, mostly tool output, and already kept by the provider itself.
// `raw_ref` points back at that deep transcript for anything that needs it later.
//
// Contains prompts and responses in plaintext: keep the database off the public internet (it is
// reached over the tailnet) and never inside a worktree, so it can't leak into a diff or PR.
import { grantKey, type Grant, type ReplyTo } from "../shared/integrations";
import { statSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import type { AgentOutcome, AgentProvider, AgentTurn, StopReason, TurnCheck, TurnOrigin, TurnSource } from "../shared/agent";
import * as bus from "./bus";
import { seedAgentsSql } from "./agentSeed";
import { chatOwner, queuedSender, sameSide, turnRoute, type Side, type TurnRoute } from "../shared/rooms";
import type { Notification, NotificationInput } from "../shared/notifications";
import { stripNul, stripNulDeep } from "../shared/sanitize";
import { HIDDEN_FOREVER } from "../web/src/workstream";

export type TurnStatus = "running" | "done" | "error" | "stopped";

/** Whose data this request touches. A constant until auth exists: the MVP has exactly one user, but
 *  every query is already scoped by it, so adding real identity later replaces THIS function and
 *  nothing else. (Tailscale can supply the identity when that time comes.) */
export function currentUser(): string {
  return process.env.ORCA_USER || "me";
}

/** Where the database lives. Local dev and the deployed instance differ only by this string. */
const databaseUrl = (): string => process.env.ORCA_DATABASE_URL || "postgres://localhost:5432/orca";

let handle: Bun.SQL | null = null;
let handleUrl: string | null = null;
let ready: Promise<void> | null = null;

/** How long one connect attempt may take (seconds). Bounded, because a hung remote (the box wedged,
 *  not refusing) otherwise holds every caller for the full TCP timeout. */
const CONNECT_TIMEOUT_S = Number(process.env.ORCA_DB_CONNECT_TIMEOUT_S) || 5;

/** The connection pool, migrated on first use. Lazy so ORCA_DATABASE_URL can be set after import —
 *  and so a test that repoints it gets a fresh pool rather than the previous one's.
 *
 *  `idleTimeout`/`maxLifetime`/`connectionTimeout` (seconds) recycle pooled connections on OUR
 *  schedule rather than finding out the hard way: a laptop that sleeps for a while comes back to a
 *  remote Postgres that already dropped every connection it was holding, and the pool otherwise only
 *  discovers that on the next query (see `run`, below). */
export function db(): Bun.SQL {
  const url = databaseUrl();
  if (handle && handleUrl === url) return handle;
  void handle?.end();
  handle = new Bun.SQL(url, { idleTimeout: 30, maxLifetime: 3600, connectionTimeout: CONNECT_TIMEOUT_S });
  handleUrl = url;
  ready = migrate(handle);
  return handle;
}

// ---- degraded mode: the database is unreachable ----
//
// The laptop must keep working when the shared Postgres (on the cloud box) is down: the bridge boots
// without it, agents run, and their turns are journaled to the state dir (server/outbox.ts) until it
// comes back. So an unreachable database is a STATE, not a crash: the first failed connect records
// when it went away, every later query fails fast with `DbUnavailable` (no 5s connect timeout per
// request), and ONE background loop probes with exponential backoff (capped at 30s). The first
// successful probe runs the migrations and tells the `onAvailable` listeners — the outbox replay,
// the deferred boot steps.

/** Thrown instead of a connect error while the database is unreachable. Callers that can degrade
 *  (reads → empty, history writes → the outbox) catch exactly this; anything else still throws. */
export class DbUnavailable extends Error {
  constructor(readonly since: number) { super(`database unreachable since ${new Date(since).toISOString()}`); }
}

/** Whether `err` is the DATABASE failing — unreachable, refused, timed out, a connection dropped
 *  under a query — rather than a query it rejected or a bug of ours. Only Bun SQL's own errors (or
 *  `DbUnavailable`) qualify, so a `fetch`'s ECONNRESET is never mistaken for one. */
export function isDbError(err: unknown): boolean {
  if (err instanceof DbUnavailable) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code ?? "";
  if (/FailedToOpenSocket/.test(`${code} ${err.name} ${err.message}`)) return true;
  if (err.name !== "PostgresError" && !code.startsWith("ERR_POSTGRES_")) return false;
  return isConnectFailure(err) || isDroppedConnection(err);
}

/** An error as one short line: its message, never the stack (Bun prints an Error object with its
 *  source frame, which is what filled the console). */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** THE catch handler for a background duty (a publish, the merge queue, upkeep, a heartbeat…). A
 *  database error logs nothing — the outage is announced once in `markDown` and once when it returns
 *  (a line per duty per tick, each with a stack, filled the console when the tailnet moved). Anything
 *  else logs `label: message`, one line. Duties also skip their work while the database is down
 *  (`primary.held()`, or `unavailableSince()` directly) and run on their next tick once it is back. */
export const logUnlessDown = (label: string) => (e: unknown): void => {
  if (!isDbError(e)) console.error(`${label}: ${errorText(e)}`);
};

let downSince: number | null = null;
let downUrl: string | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 0;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = Number(process.env.ORCA_DB_RETRY_MAX_MS) || 30_000;
const availableListeners = new Set<() => unknown>();
const unavailableListeners = new Set<() => unknown>();
let fatal: (e: Error) => void = (e) => console.error(e.message);

/** Whether `err` means "could not reach the database at all" (refused, timed out, DNS) — as opposed
 *  to a query the database rejected, or a connection that WAS open and got dropped (CONNECTION_CLOSED:
 *  that is `withRetry`'s reopen-and-retry case, not an outage — until the reopen itself fails). */
export function isConnectFailure(err: unknown): boolean {
  if (err instanceof DbUnavailable) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code ?? "";
  // CONNECTION_FAILED: the socket closed before the connection was established (a tailnet route that
  // went away mid-handshake). FailedToOpenSocket: Bun could not even open one (no route to the host).
  // SQLSTATE 57P03 cannot_connect_now: the server answered the connect but refuses sessions — it is
  // shutting down, starting up or in recovery (2026-11-26: needrestart restarted Postgres, and the
  // reopen landed in its 2 s of shutdown). An outage that ends by itself: degraded mode and the
  // background probe, never a plain error (docs/RECOVERY.md).
  if ((err as { errno?: string }).errno === "57P03" || CANNOT_CONNECT_NOW.test(err.message)) return true;
  return /^ERR_POSTGRES_CONNECTION_(REFUSED|TIMEOUT|FAILED)$/.test(code) || /FailedToOpenSocket/.test(`${code} ${err.name}`)
    || /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|Failed to connect|FailedToOpenSocket/.test(err.message);
}

const CANNOT_CONNECT_NOW = /the database system is (shutting down|starting up|not yet accepting connections|in recovery mode)/;

/** When the database went away, or null while it is reachable. */
export const unavailableSince = (): number | null => (downSince !== null && downUrl === databaseUrl() ? downSince : null);
let probing = false;

/** `ok`, or `unreachable since <iso>` — what /api/health and /api/config report. */
export const databaseStatus = (): string => {
  const since = unavailableSince();
  return since === null ? "ok" : `unreachable since ${new Date(since).toISOString()}`;
};

/** Run `fn` every time the database becomes reachable — the first successful connect included. A
 *  listener's failure is logged, never thrown into the connect. Returns an unsubscribe. */
export function onAvailable(fn: () => unknown): () => void {
  availableListeners.add(fn);
  return () => availableListeners.delete(fn);
}

/** Run `fn` each time the database goes from reachable to unreachable (primary.ts gives up its
 *  duties at once, not at its next lock heartbeat). Returns an unsubscribe. */
export function onUnavailable(fn: () => unknown): () => void {
  unavailableListeners.add(fn);
  return () => unavailableListeners.delete(fn);
}

/** What to do when a background reconnect finds a migration ledger this code refuses (the boot
 *  path exits; tests leave the default, which logs). */
export function onFatal(fn: (e: Error) => void): void { fatal = fn; }

async function announceAvailable(): Promise<void> {
  for (const fn of [...availableListeners]) {
    try { await fn(); } catch (e) { console.error("orca: database-available listener failed", e); }
  }
}

function markDown(err: unknown): DbUnavailable {
  const url = databaseUrl();
  if (downSince === null || downUrl !== url) {
    downSince = Date.now();
    downUrl = url;
    console.error(`orca: database unreachable (${errorText(err)}) — running degraded; retrying in the background`);
    for (const fn of [...unavailableListeners]) void Promise.resolve().then(fn).catch(() => {});
  }
  // Drop the pool: its migrate promise is rejected for good, and the next probe needs a fresh one.
  dropPool(handle);
  scheduleRetry();
  return new DbUnavailable(downSince);
}

/** Forget `sql` as the pool, if it still is the pool, and close it. */
function dropPool(sql: Bun.SQL | null): void {
  if (!sql || handle !== sql) return;
  handle = null; handleUrl = null; ready = null;
  void sql.end().catch(() => {});
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryDelay = retryDelay ? Math.min(retryDelay * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
  retryTimer = setTimeout(() => { retryTimer = null; void probe(); }, retryDelay);
  retryTimer.unref?.();
}

/** Try the database now (the background loop's tick; tests call it to "bring it back"). True when it
 *  is reachable and migrated — and then every `onAvailable` listener has run, the outbox replay
 *  included. False reschedules the loop. */
export async function probe(): Promise<boolean> {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  probing = true; // let open() actually try, rather than fail fast
  try {
    await open();
    await announcing;
    return true;
  } catch (e) {
    if (e instanceof MigrationRefused) fatal(e);
    else if (downSince !== null) scheduleRetry(); // still down (a connect failure already rescheduled; this covers the rest)
    return false;
  } finally {
    probing = false;
  }
}

/** The pool, with migrations applied. Every query goes through this. While the database is known to
 *  be down this fails fast with `DbUnavailable` (the background loop does the probing). */
export async function open(): Promise<Bun.SQL> {
  const since = unavailableSince();
  if (since !== null && !probing) throw new DbUnavailable(since);
  const sql = db();
  try {
    await ready;
  } catch (e) {
    if (isConnectFailure(e)) throw markDown(e);
    // Never keep a pool whose connect or migrations failed. `ready` stays rejected, and every later
    // open() awaited that same rejection: on 2026-11-26 one 57P03 from a reopen in Postgres's 2 s of
    // shutdown failed every query for 2 hours. Drop it, so the next query connects again. A refused
    // migration ledger is the exception: that answer is final (the boot path exits on it).
    if (!(e instanceof MigrationRefused)) dropPool(sql);
    throw e;
  }
  if (downSince !== null || !announced) {
    // Reachable — for the first time, or again. Clear the state first, so a listener's own queries
    // (the replay) go straight through; the listeners run beside this query, never in front of it.
    if (downSince !== null) {
      console.log(`orca: database reachable again (down since ${new Date(downSince).toISOString()}, for ${downFor(Date.now() - downSince)})`);
      dropLoggedAt = 0; // a new outage may say "connection dropped" again
    }
    downSince = null; downUrl = null; retryDelay = 0; announced = true;
    announcing = announceAvailable();
  }
  return sql;
}
let announced = false;
let announcing: Promise<void> = Promise.resolve();

/** How long an outage lasted, for the recovery line: `45s`, `3m 12s`, `2h 5m`. */
export function downFor(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** A short identity for the database this process is pointed at — no credentials, so it can be
 *  written next to journaled history (server/outbox.ts replays only into the database it was for). */
export const databaseKey = (): string => new Bun.CryptoHasher("sha256").update(databaseUrl()).digest("hex").slice(0, 16);

/** Close the pool (tests, so a repointed database opens cleanly), and forget the outage and the
 *  "connection dropped" line. */
export async function close(): Promise<void> {
  dropLoggedAt = 0;
  await resetPool();
}

/** Drop the pool and the outage state — what `withRetry` does on a dropped connection. */
async function resetPool(): Promise<void> {
  const closing = handle;
  handle = null;
  handleUrl = null;
  ready = null;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  downSince = null; downUrl = null; retryDelay = 0;
  await closing?.end().catch(() => {});
}

/** Whether `err` is the pool finding out, mid-query, that the remote end is gone — the laptop-sleep
 *  case: Bun.SQL's own pooled connections survive the sleep in JS-land but the remote Postgres (or
 *  something in between) has long since dropped them, so the first query after waking fails with
 *  `ERR_POSTGRES_CONNECTION_CLOSED` (and, depending on how the drop was noticed, sometimes surfaces
 *  as a plain ECONNRESET/EPIPE instead). A connection the SERVER killed outright — `pg_terminate_
 *  backend`, a restart — means the same thing but arrives as the generic `ERR_POSTGRES_SERVER_ERROR`
 *  with "terminating connection" in the message, so it's matched by text rather than code; a bad
 *  query (a constraint violation, say) is also `ERR_POSTGRES_SERVER_ERROR` but never says that, so
 *  this stays narrow. A `pg_terminate_backend` landing while the socket is mid read/write (rather
 *  than idle) instead surfaces as Bun's own `ERR_POSTGRES_EXPECTED_REQUEST` ("Failed to read data",
 *  from its internal `handleClose`) — same dropped connection, a driver-level code instead of a
 *  server message, caught on `code` alone since that shape never carries a legitimate query error.
 *  Not every Postgres error — a bad query must still throw. */
export function isDroppedConnection(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code;
  if (code === "ERR_POSTGRES_CONNECTION_CLOSED" || code === "ERR_POSTGRES_EXPECTED_REQUEST") return true;
  // The pool's OWN recycling (idleTimeout / maxLifetime above) closes a connection, and Bun reports
  // that close to whichever query next touches it — the 10s inventory/preview publish saw
  // "Idle timeout reached after 30s" as a failure. Same remedy: a fresh connection.
  if (code === "ERR_POSTGRES_IDLE_TIMEOUT" || code === "ERR_POSTGRES_LIFETIME_TIMEOUT") return true;
  // Connecting timed out (the database host dropped off the tailnet for a moment): the next attempt
  // gets a fresh pool rather than one whose connections are all mid-timeout.
  // (withRetry classes a connect timeout as an OUTAGE first — `isConnectFailure` — so the bridge goes
  // degraded and probes in the background rather than paying the timeout again on a retry.)
  if (code === "ERR_POSTGRES_CONNECTION_TIMEOUT") return true;
  // SQLSTATE 0A000 "cached plan must not change result type": this connection prepared a statement
  // BEFORE another session altered the table (the other instance ran a migration, or a hand ALTER),
  // so its cached plan is stale. Postgres re-plans only on a fresh prepare; reopening the pool is
  // how Bun.SQL gets one. Reached the chat composer as "not sent" on 2026-10-13.
  if ((err as { errno?: string }).errno === "0A000" || /cached plan must not change result type/.test(err.message)) return true;
  if (/Connection closed|ECONNRESET|EPIPE/.test(err.message)) return true;
  // SQLSTATE 57P01 admin_shutdown (a fast shutdown, pg_terminate_backend) and 57P02 crash_shutdown:
  // the server ended this session. The reopen gets a fresh connection, or 57P03 while the server is
  // still going down, which `isConnectFailure` classes as an outage.
  const errno = (err as { errno?: string }).errno;
  if (errno === "57P01" || errno === "57P02") return true;
  return code === "ERR_POSTGRES_SERVER_ERROR" && /terminating connection|administrator command/i.test(err.message);
}

/** Every exported query goes through here rather than calling `open()` itself, so the one retry
 *  policy lives in one place instead of a catch block hand-copied into every function. On a dropped
 *  connection, the pool is discarded and reopened and `fn` is retried exactly once against the fresh
 *  pool — including a `sql.begin(...)` inside `fn`, which re-runs the WHOLE transaction rather than
 *  resuming it, since a dropped connection mid-transaction has already rolled it back. A second
 *  failure (dropped connection or otherwise) is not retried again and surfaces to the caller — as
 *  `DbUnavailable` when the reopen could not reach the database at all.
 *  Exported so a test can drive it directly with a real dropped connection (`tests/pg.ts`), rather
 *  than only through whichever exported function happens to run one query. */
export async function withRetry<T>(fn: (sql: Bun.SQL) => Promise<T>): Promise<T> {
  let sql: Bun.SQL | null = null;
  try {
    sql = await open();
    return await fn(sql);
  } catch (err) {
    if (err instanceof DbUnavailable) throw err;
    if (isConnectFailure(err)) throw markDown(err);
    if (!isDroppedConnection(err)) throw err;
    noteDropped(err);
    // Only the pool this query used: ten duties dropped together must not each close the fresh pool
    // the first one just opened (each retry then failed on a pool a sibling had closed under it).
    if (sql === null || handle === sql) await resetPool();
    try {
      return await fn(await open());
    } catch (again) {
      if (again instanceof DbUnavailable) throw again;
      // The FRESH pool failed too: the database is going away, not one stale connection. Say so once
      // (`markDown`) and go degraded, rather than hand every caller a "Connection closed" stack.
      if (isConnectFailure(again) || isDroppedConnection(again)) throw markDown(again);
      throw again;
    }
  }
}

/** One `SELECT 1` through `withRetry`: whether this bridge's pool reaches the database now
 *  (GET /api/health/db, the health watchdog's check). Throws as any query does. */
export async function ping(): Promise<void> {
  await withRetry(async (sql) => sql`SELECT 1`);
}

/** The "[db] connection dropped" line, at most once per outage: once, then not again until the
 *  database has come back from an outage or `DROP_LOG_QUIET_MS` passed with no drop (a laptop that
 *  sleeps again tomorrow still gets its line). */
let dropLoggedAt = 0;
const DROP_LOG_QUIET_MS = 10 * 60_000;
function noteDropped(err: unknown): void {
  const now = Date.now();
  if (now - dropLoggedAt >= DROP_LOG_QUIET_MS) console.error(`[db] connection dropped, reopening pool: ${errorText(err)}`);
  dropLoggedAt = now;
}

// Append-only steps. Never change what an applied step DOES — add another. (SQLite's `PRAGMA
// user_version` did this job before; Postgres needs a table, but the discipline is identical, and
// deliberately not a migration framework.)
//
// TWO KINDS OF STEP. The NUMBERED steps (1–15, 17, 18) are frozen history, recorded by id in `migration`.
// Every step after them is NAMED: no id, its identity is its `name`, written `YYYYMMDD-slug` (the day
// the step was written), recorded in `migration_named`. Parallel branches kept colliding on "the next
// integer" (16/17/18 had to be reserved by hand); two branches can't pick the same date-and-slug by
// accident, and the order a database applies pending named steps in is the names' sort order — not
// the array's, not whichever branch merged first — so it is stable with no coordination. A named step
// must be idempotent (IF NOT EXISTS throughout): a branch's database that ran it under an old integer
// id, or a foreign branch's step that got there first, is healed by running it again. NEVER add
// another numbered step — `checkSteps` refuses an id past LAST_NUMBERED_ID.
//
// A numbered step's identity is its id AND its `name`. Keying on the id alone let two parallel
// branches each append "the next id": one branch's 13 and 14 reached the shared database first, and
// main's 13 (the `running_agents` column) was then skipped as "already applied" — every metrics sample
// failed. The runner compares the recorded name with the code's before it applies anything
// (`planMigrations`). `idempotent` steps are safe to run again — every statement is IF NOT EXISTS — so
// a recorded-but-foreign id is healed by simply running main; a step that is not (an UPDATE whose
// re-run would change later data) refuses to start instead.
export type MigrationStep = { id?: number; name: string; idempotent: boolean; sql: string };

/** The last numbered step. Frozen: everything after is a named step. */
export const LAST_NUMBERED_ID = 18;
/** A named step's name: the day it was written, then a slug — its sort key and its identity. */
export const NAMED_STEP = /^\d{8}-[a-z0-9]+(-[a-z0-9]+)*$/;

/** How a step is referred to in logs and the ledger printout: its id if numbered, else its name. */
export const stepLabel = (s: { id?: number | null; name: string | null }): string => s.id != null ? String(s.id) : s.name ?? "?";

/** What's wrong with a list of steps, one line each (empty = fine). Pure — the runner throws on any, and
 *  a test runs it over MIGRATIONS so a bad merge fails the gate rather than a boot. */
export function checkSteps(steps: MigrationStep[]): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  let seenNamed = false, lastId = 0, lastName = "";
  for (const s of steps) {
    if (names.has(s.name)) problems.push(`duplicate migration name "${s.name}"`);
    names.add(s.name);
    if (s.id != null) {
      if (seenNamed) problems.push(`numbered step ${s.id} after a named step`);
      if (s.id > LAST_NUMBERED_ID) problems.push(`step ${s.id} ("${s.name}"): numbered steps are frozen at ${LAST_NUMBERED_ID} — drop the id and name it YYYYMMDD-slug`);
      if (s.id <= lastId) problems.push(`numbered step ${s.id} out of order`);
      lastId = s.id;
    } else {
      seenNamed = true;
      if (!NAMED_STEP.test(s.name)) problems.push(`named step "${s.name}" must be YYYYMMDD-slug`);
      if (!s.idempotent) problems.push(`named step "${s.name}" must be idempotent`);
      // Code order IS apply order: a step written after rebasing onto one it depends on must sort
      // after it, so re-date it (today) rather than keep the day the branch was cut.
      if (s.name < lastName) problems.push(`named step "${s.name}" sorts before "${lastName}" above it — named steps apply in name order; re-date it, or move it above if it doesn't depend on that step`);
      lastName = s.name;
    }
  }
  return problems;
}

export const MIGRATIONS: MigrationStep[] = [
  {
    id: 1,
    name: "workstream-and-turn",
    idempotent: true,
    sql: `
      CREATE TABLE IF NOT EXISTS workstream (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        branch TEXT,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at BIGINT NOT NULL,
        archived_at BIGINT
      );
      -- Only ONE live workstream per (user, repo, branch). Archived rows are exempt, so a branch name
      -- can be reused after its predecessor is merged without colliding with the dead one's history.
      CREATE UNIQUE INDEX IF NOT EXISTS workstream_live ON workstream (user_id, repo, branch)
        WHERE archived_at IS NULL;

      CREATE TABLE IF NOT EXISTS turn (
        id BIGSERIAL PRIMARY KEY,
        workstream_id BIGINT NOT NULL REFERENCES workstream(id),
        user_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        prompt TEXT NOT NULL,
        response TEXT,
        structured JSONB,
        session_id TEXT,
        raw_ref TEXT,
        started_at BIGINT NOT NULL,
        finished_at BIGINT
      );
      CREATE INDEX IF NOT EXISTS turn_ws ON turn (workstream_id, started_at);
    `,
  },
  {
    id: 2,
    name: "repo-and-app-config",
    idempotent: true,
    sql: `
      -- One row per managed repo, so adding a project is an insert rather than a redeploy. The
      -- RepoConfig lives as JSONB because its shape is the app's and grows regularly; a column per
      -- field would mean a migration per field for no query we actually run.
      CREATE TABLE IF NOT EXISTS repo_config (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        config JSONB NOT NULL,
        position INT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS repo_config_name ON repo_config (user_id, name);

      -- The handful of settings that aren't per-repo (port range, stale hours, run timeout).
      CREATE TABLE IF NOT EXISTS app_config (
        user_id TEXT PRIMARY KEY,
        config JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `,
  },
  {
    id: 3,
    name: "repo-features-backfill",
    idempotent: false,
    // Per-repo opt-ins default to OFF, but a repo configured BEFORE they existed was already doing
    // all of this — so record what it was doing rather than silently switching it off underneath a
    // working board. New repos start closed; existing ones become explicit and revocable.
    // `previews` is only turned on where the repo actually defines services, and Slack only where a
    // channel is set, so the backfill grants nothing the repo wasn't already able to do.
    sql: `
      UPDATE repo_config SET config = config
        || jsonb_build_object(
             'features', jsonb_build_object(
               'slack',            config ? 'slackChannel',
               'followAutomation', true,
               'aiPrDescription',  true,
               'autoMerge',        true,
               'previews',         COALESCE(jsonb_array_length(config->'previewServices') > 0, false),
               'aiTitles',         true
             ),
             'agentPermissionMode', 'bypass',
             'providers', COALESCE(config->'providers', '["claude","codex","cursor"]'::jsonb)
           )
        WHERE NOT config ? 'features';
    `,
  },
  {
    id: 4,
    name: "worktree-inventory-and-instance",
    idempotent: true,
    // What each instance can see. The board used to be computed live from the local filesystem on
    // every poll, which stops working the moment a second instance owns some of the worktrees: the
    // laptop cannot stat the cloud box's disk. Each instance PUBLISHES what it sees instead, and the
    // board is served from here — so an instance that is asleep leaves its rows stale rather than
    // making the whole board slow or empty.
    sql: `
      CREATE TABLE IF NOT EXISTS worktree_inventory (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        instance TEXT NOT NULL,
        repo TEXT NOT NULL,
        branch TEXT NOT NULL,
        data JSONB NOT NULL,
        seen_at BIGINT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS worktree_inventory_key
        ON worktree_inventory (user_id, instance, repo, branch);

      -- Liveness, so the board can say "this machine last checked in 40 minutes ago" instead of
      -- silently presenting stale rows as current.
      CREATE TABLE IF NOT EXISTS instance (
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        seen_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, name)
      );
    `,
  },
  {
    id: 5,
    name: "turn-step",
    idempotent: true,
    // The agent's recorded steps. These lived as JSONL files under the state dir, which is right for
    // one machine and wrong for two: a transcript on the cloud box's disk cannot be read by a board
    // open on the laptop, so opening that conversation showed nothing. Making the database the source
    // of truth has to include the steps, or "the same conversation from either machine" isn't true.
    //
    // `seq` is per run and unique, which also makes ingestion idempotent — a retried write cannot
    // duplicate a step.
    sql: `
      CREATE TABLE IF NOT EXISTS turn_step (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        seq INT NOT NULL,
        step JSONB NOT NULL,
        at BIGINT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS turn_step_key ON turn_step (run_id, seq);
    `,
  },
  {
    id: 6,
    name: "turn-instance",
    idempotent: true,
    // Which instance ran a turn. Without it, startup reconciliation is dangerous once two instances
    // share a database: leases are per-instance state, so instance B sees instance A's live runs as
    // orphans with no lease and closes them mid-flight. (Found by running a second instance locally —
    // it printed "closed 1 turn(s) left running by a previous bridge" while the first was working.)
    // Backfilled to this instance, which is correct for a single-machine history.
    sql: `
      ALTER TABLE turn ADD COLUMN IF NOT EXISTS instance TEXT;
      CREATE INDEX IF NOT EXISTS turn_instance ON turn (user_id, instance) WHERE finished_at IS NULL;
    `,
  },
  {
    id: 7,
    name: "queued-message",
    idempotent: true,
    // Instructions typed while a run is in flight. The composer has always invited this ("The agent
    // is working — queue the next instruction…") and then rejected it with a 409, so the message was
    // simply lost. Queued here and dispatched when the run finishes.
    //
    // In the database rather than in memory because the point is that it survives: a bridge restart
    // between typing and dispatch is exactly when losing the message would be most galling.
    sql: `
      CREATE TABLE IF NOT EXISTS queued_message (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        branch TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        instruction TEXT NOT NULL,
        attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
        provider TEXT,
        created_at BIGINT NOT NULL,
        dispatched_at BIGINT
      );
      CREATE INDEX IF NOT EXISTS queued_message_pending ON queued_message (user_id, repo, branch)
        WHERE dispatched_at IS NULL;
    `,
  },
  {
    id: 8,
    name: "turn-instruction",
    idempotent: true,
    // What the user actually typed, separate from the prompt the CLI was given. `prompt` is the
    // instruction wrapped in scenario scaffolding and the outcome contract; the chat used to strip
    // that back out by searching for known marker lines, which failed for any prompt shape the list
    // didn't know and showed the whole prompt. Nullable: rows from before this keep using the
    // marker fallback.
    sql: `ALTER TABLE turn ADD COLUMN IF NOT EXISTS instruction TEXT`,
  },
  {
    id: 9,
    name: "turn-stop-reason",
    idempotent: true,
    // Why the turn ended (shared/agent.ts StopReason). `status` says whether it finished; this says
    // how — end_turn / budget_reached / interrupted / error — so a list of conversations can be
    // filtered on it. Nullable: older rows infer it from status at read time.
    sql: `ALTER TABLE turn ADD COLUMN IF NOT EXISTS stop_reason TEXT`,
  },
  {
    id: 10,
    name: "turn-check",
    idempotent: true,
    // Orca's own post-run verification (shared/agent.ts TurnCheck): the repo's check command run in
    // the worktree after a run that committed, with the output tail as evidence. Nullable: most
    // turns commit nothing, and repos without a checkCommand never get one.
    sql: `ALTER TABLE turn ADD COLUMN IF NOT EXISTS "check" JSONB`,
  },
  {
    id: 11,
    name: "instance-metric",
    idempotent: true,
    // Machine metrics over time (server/health.ts's sampler): each instance writes ITS OWN vitals
    // once a minute, so the header chip can graph the other box's last day from either machine.
    // Pruned to 30 days by the writer; ~43k rows per instance at most.
    sql: `
      CREATE TABLE IF NOT EXISTS instance_metric (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        instance TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        cpu_pct DOUBLE PRECISION NOT NULL,
        load1 DOUBLE PRECISION NOT NULL,
        mem_used_gb DOUBLE PRECISION NOT NULL,
        mem_total_gb DOUBLE PRECISION NOT NULL,
        disk_used_gb DOUBLE PRECISION
      );
      CREATE INDEX IF NOT EXISTS instance_metric_instance_at ON instance_metric (instance, at);
    `,
  },
  {
    id: 12,
    name: "preview-inventory",
    idempotent: true,
    // Running previews, published by the instance that runs them (the worktree_inventory pattern),
    // so the running-previews menu on any machine — a phone pointed at the box included — lists
    // every instance's previews. Keyed by the preview key (a worktree path), not a branch: a
    // base-branch ("test master") preview has none.
    sql: `
      CREATE TABLE IF NOT EXISTS preview_inventory (
        user_id TEXT NOT NULL,
        instance TEXT NOT NULL,
        key TEXT NOT NULL,
        data JSONB NOT NULL,
        seen_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, instance, key)
      );
    `,
  },
  {
    id: 13,
    name: "instance-metric-running-agents",
    idempotent: true,
    // How many agents were live on this instance at sample time, alongside its cpu/mem (the Usage
    // dashboard overlays it on the CPU/memory graphs). Nullable: rows written before this migration
    // have none; metricHistory reads them back as 0 rather than null.
    sql: `ALTER TABLE instance_metric ADD COLUMN IF NOT EXISTS running_agents INTEGER`,
  },
  {
    id: 14,
    name: "migration-name",
    idempotent: true,
    // The name half of a step's identity (above). The runner itself adds this column before it reads
    // the table — it needs the names to plan — so on a running database this step is a no-op that
    // records the column in the ledger like every other schema change.
    sql: `ALTER TABLE migration ADD COLUMN IF NOT EXISTS name TEXT`,
  },
  {
    // 15, not 13: two branches open alongside this one each add a step too (usage → 13, insights →
    // 14), and migrate() skips ids already applied without needing them contiguous, so a gap is
    // harmless whichever lands first. Never renumber an applied step.
    id: 15,
    name: "notification",
    idempotent: true,
    // Idempotent because this table ALREADY EXISTED on the shared database before this step ran on
    // main: an unmerged branch's bridge had created it under another id (the collision the names
    // above exist to catch). A plain CREATE TABLE crashed both bridges at boot on 2026-10-13.
    // The notification centre (shared/notifications.ts): one flat row per event — an agent that
    // finished, asked for input, failed or was stopped; a check that failed; a PR whose CI fails or
    // that conflicts; a preview that came up or didn't. Written ONCE by the instance where it
    // happened and read by every instance, so both machines show the same centre. `key` is the
    // event's identity: a run adopted after a restart, or a repo answered by two instances, must not
    // produce a second row, and a unique index makes that a no-op insert rather than a check.
    // Pruned to 30 days by the writer, like instance_metric.
    sql: `
      CREATE TABLE IF NOT EXISTS notification (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        instance TEXT NOT NULL,
        repo TEXT NOT NULL,
        branch TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        link JSONB,
        created_at BIGINT NOT NULL,
        read_at BIGINT,
        dismissed_at BIGINT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS notification_key ON notification (user_id, key);
      CREATE INDEX IF NOT EXISTS notification_recent ON notification (user_id, created_at DESC);
    `,
  },
  {
    id: 16,
    name: "attachment",
    idempotent: true,
    // Pasted/dropped files (server/attachments.ts). They were a file in the receiving bridge's
    // tmpdir and the message carried that host path, so an agent on the OTHER instance (the
    // orchestrator on the box, a worker there) got a path that didn't exist. The bytes live here
    // now; a message carries an `orca-attachment://<id>/<name>` reference, and whichever instance
    // launches the run writes the file into its own state dir. Pruned to 30 days by the writer.
    sql: `
      CREATE TABLE IF NOT EXISTS attachment (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        bytes BYTEA NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attachment_created ON attachment (user_id, created_at);
    `,
  },
  {
    // 17, not 16: the attachments branch (#152) holds 16 while both are open.
    id: 17,
    name: "instance-metric-cost",
    idempotent: true,
    // What the agent runs that finished on this instance since its previous sample cost, in USD —
    // the providers' own reported cost (Claude's `total_cost_usd`, as the run ledger records it). A
    // per-sample delta, not a running total, so the instance cards' Cost accrued chart is a sum over
    // whichever range they show. Nullable: older rows read back as 0.
    // UNUSED since the chart became the MACHINE's cost (hourly rate × time up, in the browser): no
    // code writes or reads `cost_usd` any more. Left in place — dropping it would be a migration of
    // its own for no gain, and this step stays as applied (append-only).
    sql: `ALTER TABLE instance_metric ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION`,
  },
  {
    // 18, not 16: #152 holds 16; 17 is instance-metric-cost.
    id: 18,
    name: "turn-source",
    idempotent: true,
    // Who an orchestrator turn answers (shared/agent.ts TurnSource): `human` (you spoke) or `agents`
    // (woken by worker reports alone), so the chat can split its Chat and Agents channels. The backfill
    // reads it off the stored instruction the way the wake built it — every message a
    // `[worker finished]` report → agents — falling back to the prompt's `## New` section for rows from
    // before `instruction` existed. Idempotent: it only fills NULLs. Nullable: a worker's turns stay
    // NULL, and the browser infers a NULL from the text the same way.
    sql: `
      ALTER TABLE turn ADD COLUMN IF NOT EXISTS source TEXT;
      UPDATE turn t SET source = CASE
          WHEN COALESCE(t.instruction, substring(t.prompt from '## New\\n(.*)$')) ~ '^\\[worker finished\\]'
           AND COALESCE(t.instruction, substring(t.prompt from '## New\\n(.*)$')) !~ '\\n\\n(?!\\[worker finished\\])'
          THEN 'agents' ELSE 'human' END
        FROM workstream w
        WHERE w.id = t.workstream_id AND w.repo = '@orca' AND w.branch = 'orchestrator' AND t.source IS NULL;
    `,
  },
  {
    name: "20261013-instance-metric-oom-kills",
    idempotent: true,
    // How many agent runs on this instance were OOM-killed inside their own cgroup scope since its
    // previous sample (server/cgroup.ts) — the instance card's Memory chart marks them. Nullable:
    // older rows read back as 0.
    sql: `ALTER TABLE instance_metric ADD COLUMN IF NOT EXISTS oom_kills INTEGER`,
  },
  {
    name: "20261013-machine-uptime",
    idempotent: true,
    // The machine's uptime ledger (server/health.ts): one row per KERNEL boot of each instance —
    // keyed by /proc/sys/kernel/random/boot_id — with when it booted and when it was last seen up,
    // so the instance card's Cost · this month counts what EC2 bills (the machine running), not the
    // time Orca happened to sample. Never pruned: a row per boot is tiny, and losing one would
    // silently lower the month's figure, which is what instance_metric's retention did.
    sql: `
      CREATE TABLE IF NOT EXISTS instance_boot (
        user_id TEXT NOT NULL,
        instance TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        booted_at TIMESTAMPTZ NOT NULL,
        last_seen TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (user_id, instance, boot_id)
      );
    `,
  },
  {
    name: "20261017-handoff",
    idempotent: true,
    // Handoff packs (server/handoff.ts): context one Orca server hands to another through the user's
    // browser. `out` is a pack made here and waiting for a click; `in` records a pack imported here,
    // by the source's id, so a second click of Send does not queue the message twice. The file
    // bytes are rows of `attachment`; `files` lists them.
    sql: `
      CREATE TABLE IF NOT EXISTS handoff (
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        direction TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        target TEXT NOT NULL,
        source TEXT NOT NULL,
        files JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at BIGINT NOT NULL,
        sent_at BIGINT,
        sent_to TEXT,
        PRIMARY KEY (user_id, direction, id)
      );
    `,
  },
  {
    name: "20261017-integrations",
    idempotent: true,
    // The integrations layer (docs/research/integrations.md §3.4, server/integrations/). Credentials
    // stay apart from routing: `integration.secret_ref` names an environment variable (never a value),
    // `channel_link` and `subscription` say where things go. `event` is the keyed log every envelope
    // lands in (ON CONFLICT (user_id, key) DO NOTHING is the idempotency); `delivery` is the durable
    // outbox the dispatcher claims with FOR UPDATE SKIP LOCKED. `thread_link` maps an external thread
    // to a workstream; `integration_cursor` is a poller's position. `queued_message.grant` keeps
    // messages of different permission grants out of one orchestrator wake (NULL = your own, full).
    sql: `
      CREATE TABLE IF NOT EXISTS integration (
        id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
        instance TEXT NOT NULL,
        config JSONB NOT NULL DEFAULT '{}', secret_ref TEXT,
        enabled BOOLEAN NOT NULL DEFAULT true, status JSONB,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, id)
      );
      CREATE TABLE IF NOT EXISTS channel_link (
        id TEXT NOT NULL, user_id TEXT NOT NULL, integration_id TEXT NOT NULL,
        external_id TEXT NOT NULL, label TEXT,
        level TEXT NOT NULL CHECK (level IN ('notify','ask','work')),
        repos TEXT[] NOT NULL DEFAULT '{}',
        require_mention BOOLEAN NOT NULL DEFAULT true,
        PRIMARY KEY (user_id, id),
        UNIQUE (user_id, integration_id, external_id)
      );
      CREATE TABLE IF NOT EXISTS principal (
        id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL,
        max_level TEXT NOT NULL CHECK (max_level IN ('notify','ask','work')),
        PRIMARY KEY (user_id, id)
      );
      CREATE TABLE IF NOT EXISTS identity (
        user_id TEXT NOT NULL, adapter TEXT NOT NULL, external_id TEXT NOT NULL, principal_id TEXT NOT NULL,
        PRIMARY KEY (user_id, adapter, external_id)
      );
      CREATE TABLE IF NOT EXISTS subscription (
        id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL,
        topic_pattern TEXT NOT NULL, filter JSONB NOT NULL DEFAULT '{}',
        target_kind TEXT NOT NULL CHECK (target_kind IN ('link','orchestrator','workstream','web')),
        target_id TEXT, digest_seconds INT, enabled BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS thread_link (
        user_id TEXT NOT NULL, adapter TEXT NOT NULL, external_thread_id TEXT NOT NULL, link_id TEXT,
        repo TEXT NOT NULL, branch TEXT NOT NULL, created_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, adapter, external_thread_id)
      );
      CREATE INDEX IF NOT EXISTS thread_link_workstream ON thread_link (user_id, link_id, repo, branch);
      CREATE TABLE IF NOT EXISTS event (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, key TEXT NOT NULL, topic TEXT NOT NULL,
        envelope JSONB NOT NULL, created_at BIGINT NOT NULL,
        UNIQUE (user_id, key)
      );
      CREATE INDEX IF NOT EXISTS event_recent ON event (user_id, created_at);
      CREATE TABLE IF NOT EXISTS delivery (
        id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL,
        event_id TEXT NOT NULL REFERENCES event (id) ON DELETE CASCADE,
        subscription_id BIGINT, target JSONB NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','sent','failed','dead')),
        attempts INT NOT NULL DEFAULT 0, next_at BIGINT NOT NULL, last_error TEXT,
        external_msg_id TEXT, created_at BIGINT NOT NULL,
        UNIQUE (event_id, subscription_id)
      );
      CREATE INDEX IF NOT EXISTS delivery_due ON delivery (next_at) WHERE state IN ('pending','sending','failed');
      CREATE TABLE IF NOT EXISTS integration_cursor (
        user_id TEXT NOT NULL, integration_id TEXT NOT NULL, value TEXT NOT NULL, updated_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, integration_id)
      );
      ALTER TABLE queued_message ADD COLUMN IF NOT EXISTS grant_scope JSONB;
    `,
  },
  {
    name: "20261017-integrations-pairing",
    idempotent: true,
    // Pairing codes (server/integrations/router.ts): an unknown sender on a linked place gets a
    // one-time code; you approve it in Orca and that binds the sender (adapter, external_id) to a
    // principal. Digests (§3.8): a digest subscription's deliveries share `digest_key` (subscription +
    // window) and the dispatcher sends them as ONE message at the window's end.
    sql: `
      CREATE TABLE IF NOT EXISTS pairing_code (
        user_id TEXT NOT NULL, code TEXT NOT NULL,
        integration_id TEXT NOT NULL, adapter TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT,
        link_id TEXT, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','denied')),
        principal_id TEXT, decided_at BIGINT,
        PRIMARY KEY (user_id, code)
      );
      CREATE INDEX IF NOT EXISTS pairing_code_sender ON pairing_code (user_id, adapter, external_id) WHERE state = 'pending';
      ALTER TABLE delivery ADD COLUMN IF NOT EXISTS digest_key TEXT;
      CREATE INDEX IF NOT EXISTS delivery_digest ON delivery (digest_key) WHERE digest_key IS NOT NULL AND state IN ('pending','sending','failed');
    `,
  },
  {
    name: "20261017-integrations-reply-to",
    idempotent: true,
    // Where an outside sender's queued message came from (shared/integrations.ts ReplyTo: link,
    // place, thread, event key), so the wake that takes it can answer with `orca post --reply`.
    sql: `ALTER TABLE queued_message ADD COLUMN IF NOT EXISTS reply_to JSONB`,
  },
  {
    name: "20261018-inbox-state",
    idempotent: true,
    // The unified inbox's own state (shared/inbox.ts), per user: which inbox events you have read
    // (gone with the event when it is pruned), and which senders you muted (hidden from the inbox;
    // the gate still lets their messages through).
    sql: `
      CREATE TABLE IF NOT EXISTS inbox_read (
        user_id TEXT NOT NULL, event_id TEXT NOT NULL REFERENCES event (id) ON DELETE CASCADE, read_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS inbox_mute (
        user_id TEXT NOT NULL, adapter TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT, created_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, adapter, external_id)
      );
    `,
  },
  {
    name: "20261019-instance-metric-bridge-rss",
    idempotent: true,
    // The bridge process's own resident memory (MB) at each sample (server/health.ts) — the instance
    // card's Bridge memory chart, so a leak in the bridge shows before systemd's MemoryMax does.
    // Nullable: older rows and older bridges record none.
    sql: `ALTER TABLE instance_metric ADD COLUMN IF NOT EXISTS bridge_rss_mb REAL`,
  },
  {
    name: "20261020-handoff-seen",
    idempotent: true,
    // When the user first opened the Handoffs page after an incoming pack arrived. The nav badge
    // (`handoffBadge`) counts incoming packs with none, plus outgoing packs not sent yet.
    sql: `ALTER TABLE handoff ADD COLUMN IF NOT EXISTS seen_at BIGINT`,
  },
  {
    name: "20261020-machine-sample",
    idempotent: true,
    // The machine card's 15 s ring (server/liveMetrics.ts) was in memory only: a deploy or a crash
    // lost the whole 6-hour chart. Each instance flushes its buffered samples here about once a
    // minute (few writes, not one per tick) and reads the newest 6 hours back to seed the ring at
    // start. Pruned to 7 days by the writer, like instance_metric — far more rows per day at a 15 s
    // step, so a shorter retention than instance_metric's 32 days.
    sql: `
      CREATE TABLE IF NOT EXISTS machine_sample (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        instance TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        cpu_work_pct DOUBLE PRECISION NOT NULL,
        iowait_pct DOUBLE PRECISION NOT NULL,
        load1 DOUBLE PRECISION NOT NULL,
        disk_read_mbs DOUBLE PRECISION,
        disk_write_mbs DOUBLE PRECISION,
        mem_used_gb DOUBLE PRECISION NOT NULL,
        mem_cache_gb DOUBLE PRECISION NOT NULL,
        mem_avail_gb DOUBLE PRECISION,
        swap_used_gb DOUBLE PRECISION,
        running_agents INTEGER,
        oom_kills INTEGER
      );
      CREATE INDEX IF NOT EXISTS machine_sample_instance_at ON machine_sample (instance, at);
    `,
  },
  {
    name: "20261020-principal-link-admin-level",
    idempotent: true,
    // The "admin" grant level (shared/integrations.ts): a trusted person may run every orca verb on
    // the link's repos, plus move, sweep and repo add. Widen both CHECKs. Each statement drops and
    // re-adds the SAME constraint in one ALTER TABLE, so a re-run is a no-op.
    sql: `
      ALTER TABLE channel_link DROP CONSTRAINT IF EXISTS channel_link_level_check,
        ADD CONSTRAINT channel_link_level_check CHECK (level IN ('notify','ask','work','admin'));
      ALTER TABLE principal DROP CONSTRAINT IF EXISTS principal_max_level_check,
        ADD CONSTRAINT principal_max_level_check CHECK (max_level IN ('notify','ask','work','admin'));
    `,
  },
  {
    name: "20261020-show-identity-name",
    idempotent: true,
    // The People section shows each identity by name ("Discord @saajan"). A nullable column; the
    // backfill reads the newest approved pairing code of each identity and fills only empty names.
    sql: `
      ALTER TABLE identity ADD COLUMN IF NOT EXISTS name TEXT;
      UPDATE identity i SET name = pc.name FROM (
        SELECT DISTINCT ON (user_id, adapter, external_id) user_id, adapter, external_id, name FROM pairing_code
        WHERE state = 'approved' AND name IS NOT NULL ORDER BY user_id, adapter, external_id, decided_at DESC NULLS LAST
      ) pc WHERE i.user_id = pc.user_id AND i.adapter = pc.adapter AND i.external_id = pc.external_id AND i.name IS NULL;
    `,
  },
  {
    name: "20261023-delivery-thread-id",
    idempotent: true,
    // The thread a sent delivery opened or posted in (SendResult.threadId), so `orca post` can wait
    // for the send on any instance and print the thread id (`--new-thread`). Nullable.
    sql: `ALTER TABLE delivery ADD COLUMN IF NOT EXISTS external_thread_id TEXT;`,
  },
  {
    name: "20261023-forms-and-secrets",
    idempotent: true,
    // Forms in the chat (`orca ask-form`, server/forms.ts) and the encrypted secret store
    // (server/secrets.ts). A form's `answers` never holds a secret value: a secret field is stored
    // in `secret` (AES-256-GCM, the key from ORCA_SECRETS_KEY or the state dir) and the answer is
    // only its name. `secret_use` is the audit: one row per store, use and delete (who, command, when).
    sql: `
      CREATE TABLE IF NOT EXISTS form (
        user_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, intro TEXT, scope TEXT,
        fields JSONB NOT NULL, state TEXT NOT NULL DEFAULT 'open', answers JSONB,
        created_at BIGINT NOT NULL, answered_at BIGINT,
        PRIMARY KEY (user_id, id)
      );
      CREATE TABLE IF NOT EXISTS secret (
        user_id TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
        ciphertext TEXT NOT NULL, key_id TEXT NOT NULL, source TEXT,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, last_used_at BIGINT,
        PRIMARY KEY (user_id, scope, name)
      );
      CREATE TABLE IF NOT EXISTS secret_use (
        id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
        action TEXT NOT NULL, command TEXT, who TEXT NOT NULL, at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS secret_use_at ON secret_use (user_id, at);
    `,
  },
  {
    name: "20261023-link-pairing",
    idempotent: true,
    // What a link does with an unknown sender (shared/integrations.ts LinkPairing): 'request' gives
    // them a pairing code, as every link did before; 'off' drops their message silently.
    sql: `ALTER TABLE channel_link ADD COLUMN IF NOT EXISTS pairing TEXT NOT NULL DEFAULT 'request' CHECK (pairing IN ('request','off'));`,
  },
  {
    name: "20261023-link-switches",
    idempotent: true,
    // A link's two switches (shared/integrations.ts LinkNotify): show a message to you, and let it wake
    // an agent. Both on for every link, the old ones too. `pairing` (20261023-link-pairing) is unused now:
    // ingest makes no pairing code any more.
    sql: `ALTER TABLE channel_link ADD COLUMN IF NOT EXISTS notify_me BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE channel_link ADD COLUMN IF NOT EXISTS notify_agent BOOLEAN NOT NULL DEFAULT true;`,
  },
  {
    name: "20261024-integration-access-events",
    idempotent: true,
    // The account policy (docs/integrations/POLICY.md): what Orca may do with an account, and whether
    // its events wake an agent. The defaults are the behaviour before it, so old rows do not change.
    // Each constraint is dropped and re-added in one ALTER TABLE, so a re-run is a no-op.
    sql: `
      ALTER TABLE integration ADD COLUMN IF NOT EXISTS access TEXT NOT NULL DEFAULT 'read-write';
      ALTER TABLE integration ADD COLUMN IF NOT EXISTS events TEXT NOT NULL DEFAULT 'trigger';
      ALTER TABLE integration DROP CONSTRAINT IF EXISTS integration_access_check,
        ADD CONSTRAINT integration_access_check CHECK (access IN ('read','read-write'));
      ALTER TABLE integration DROP CONSTRAINT IF EXISTS integration_events_check,
        ADD CONSTRAINT integration_events_check CHECK (events IN ('trigger','record','off'));
    `,
  },
  {
    name: "20261025-memory",
    idempotent: true,
    // The agents' memory (server/memory.ts, docs/design/named-agents-and-memory.md §2). `memory` is
    // each memory's current state; `memory_revision` is every state, append-only (no code updates or
    // deletes a row); `memory_link` joins two memories with a free relation word. `owner` is the agent
    // column: an agent name ('chief') or 'shared'. `tags_text` is the tags joined by spaces, written
    // with them, because a generated column may only use IMMUTABLE functions and array_to_string is not.
    sql: `
      CREATE TABLE IF NOT EXISTS memory (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags TEXT[] NOT NULL DEFAULT '{}',
        tags_text TEXT NOT NULL DEFAULT '',
        importance SMALLINT NOT NULL DEFAULT 5 CHECK (importance BETWEEN 1 AND 10),
        pinned BOOLEAN NOT NULL DEFAULT false,
        source TEXT NOT NULL,
        trust TEXT NOT NULL CHECK (trust IN ('trusted','untrusted')),
        state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived','forgotten')),
        revision INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        recall_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at BIGINT,
        search tsvector GENERATED ALWAYS AS (
          setweight(to_tsvector('english', title), 'A') ||
          setweight(to_tsvector('english', tags_text), 'B') ||
          setweight(to_tsvector('english', body), 'C')) STORED
      );
      CREATE INDEX IF NOT EXISTS memory_search ON memory USING GIN (search);
      CREATE INDEX IF NOT EXISTS memory_owner ON memory (user_id, owner, state);
      CREATE INDEX IF NOT EXISTS memory_recent ON memory (user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS memory_revision (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        memory_id BIGINT NOT NULL REFERENCES memory(id),
        revision INTEGER NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT[] NOT NULL,
        importance SMALLINT NOT NULL, pinned BOOLEAN NOT NULL,
        source TEXT NOT NULL, trust TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL,
        by TEXT NOT NULL,
        reason TEXT,
        run_id TEXT,
        at BIGINT NOT NULL,
        UNIQUE (memory_id, revision)
      );
      CREATE INDEX IF NOT EXISTS memory_revision_recent ON memory_revision (user_id, at DESC);
      CREATE INDEX IF NOT EXISTS memory_revision_by ON memory_revision (user_id, by, at);
      CREATE TABLE IF NOT EXISTS memory_link (
        user_id TEXT NOT NULL,
        from_id BIGINT NOT NULL REFERENCES memory(id),
        to_id BIGINT NOT NULL REFERENCES memory(id),
        relation TEXT NOT NULL,
        by TEXT NOT NULL,
        at BIGINT NOT NULL,
        removed_at BIGINT,
        PRIMARY KEY (user_id, from_id, to_id, relation)
      );
      CREATE INDEX IF NOT EXISTS memory_link_to ON memory_link (user_id, to_id);
    `,
  },
  {
    name: "20261025-reflection-pass",
    idempotent: true,
    // The log of reflection passes (server/memory.ts startPass / finishPass, the Memory page's
    // Reflection tab): what each pass read and what it changed, by counts, plus its summary. Written
    // at launch ('running') and finished in the run-finished hook, keyed by the pass's run id. The
    // newest row's end is "since" for the next pass. Above scheduled-wake: it does not depend on it.
    sql: `
      CREATE TABLE IF NOT EXISTS reflection_pass (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        run_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running','done','failed','stopped')),
        since BIGINT,
        started_at BIGINT NOT NULL,
        finished_at BIGINT,
        read JSONB NOT NULL DEFAULT '{}'::jsonb,
        changed JSONB NOT NULL DEFAULT '{}'::jsonb,
        memory_ids BIGINT[] NOT NULL DEFAULT '{}',
        summary TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reflection_pass_run ON reflection_pass (user_id, run_id);
      CREATE INDEX IF NOT EXISTS reflection_pass_recent ON reflection_pass (user_id, agent, started_at DESC);
    `,
  },
  {
    name: "20261025-scheduled-wake",
    idempotent: true,
    // Self-set wakes (`orca wake`, server/scheduledWake.ts). Not `wake`: the word names one run of an
    // agent in the code (`wake()`, MAX_WAKES). A row fires ONCE: the claim is an UPDATE … WHERE
    // state = 'pending', so two ticks or two bridges cannot both fire it. `agent` is whose queue it
    // goes to (the agent column, as memory.owner).
    sql: `
      CREATE TABLE IF NOT EXISTS scheduled_wake (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        fire_at BIGINT,
        on_event TEXT,
        memory_id BIGINT REFERENCES memory(id),
        note TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','fired','cancelled','expired')),
        created_by TEXT NOT NULL,
        created_run TEXT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        fired_at BIGINT,
        fired_event TEXT
      );
      CREATE INDEX IF NOT EXISTS scheduled_wake_due ON scheduled_wake (user_id, state, fire_at);
      CREATE INDEX IF NOT EXISTS scheduled_wake_agent ON scheduled_wake (user_id, agent, state);
    `,
  },
  {
    name: "20261025-team-agents",
    idempotent: true,
    // Named agents (server/agents.ts, docs/design/named-agents-and-memory.md §2.6–2.7). `agent` holds
    // each agent's definition and the state it set; its run state stays in its workstream blob, as the
    // orchestrator's did. The two built-in agents need no row until one changes. `channel_link.agent`
    // is the agent that takes a link's inbound messages (null = the Assistant). A subscription may
    // target an agent (`target_kind = 'agent'`, `target_id` = its name); 'orchestrator' stays and
    // means the Chief of Staff. The CHECK is dropped and re-added in one ALTER, so a re-run is a no-op.
    sql: `
      CREATE TABLE IF NOT EXISTS agent (
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        model TEXT,
        branch TEXT NOT NULL,
        tools JSONB NOT NULL DEFAULT '{}',
        max_grant TEXT NOT NULL DEFAULT 'full',
        state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle','working','waiting','blocked','done')),
        state_note TEXT,
        instance TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        archived_at BIGINT,
        PRIMARY KEY (user_id, name)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_branch ON agent (user_id, branch) WHERE archived_at IS NULL;
      ALTER TABLE channel_link ADD COLUMN IF NOT EXISTS agent TEXT;
      ALTER TABLE subscription DROP CONSTRAINT IF EXISTS subscription_target_kind_check,
        ADD CONSTRAINT subscription_target_kind_check CHECK (target_kind IN ('link','orchestrator','agent','workstream','web'));
    `,
  },
  {
    name: "20261027-agent-definitions",
    idempotent: true,
    // Agents defined by rows only (server/agents.ts, docs/design/named-agents-and-memory.md §3, §7.3).
    // The step seeds the Chief of Staff, the Assistant and Research (server/agentSeed.ts), each with the
    // Chief of Staff's tools (shell, every verb, full grant: Finn's call). `agent.seeded_at` marks a
    // seeded row, so a re-run changes nothing a user edited. A channel link with no agent meant the
    // Assistant; it names it now, because no agent now means the default agent.
    sql: seedAgentsSql(),
  },
  {
    name: "20261028-workstream-hidden-until",
    idempotent: true,
    // Hide and archive a card (web/src/workstream.ts `hiddenState`): ms until it shows again, NULL =
    // shown, HIDDEN_FOREVER = archived. Not `archived_at`, which ends the workstream (Close).
    sql: `ALTER TABLE workstream ADD COLUMN IF NOT EXISTS hidden_until BIGINT;`,
  },
  {
    name: "20261103-pr-state",
    idempotent: true,
    // PR state as Orca knows it (server/prSync.ts): the ONE copy every reader reads. Only the sync
    // job writes it, from GitHub; a rate limit only makes it older. `pr_state` is one row per PR
    // (the columns readers filter on, plus the whole summary in `data`); `pr_sync` one row per repo:
    // when its open list and its done list were last read, and the last error. Times are ms.
    sql: `
      CREATE TABLE IF NOT EXISTS pr_state (
        user_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        branch TEXT NOT NULL,
        base TEXT,
        head_sha TEXT,
        state TEXT NOT NULL,
        is_draft BOOLEAN NOT NULL DEFAULT false,
        ci_status TEXT,
        review_status TEXT,
        mergeable TEXT,
        title TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        merged_at BIGINT,
        closed_at BIGINT,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        synced_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, repo, number)
      );
      CREATE INDEX IF NOT EXISTS pr_state_repo_state ON pr_state (user_id, repo, state);
      CREATE INDEX IF NOT EXISTS pr_state_repo_branch ON pr_state (user_id, repo, branch);
      CREATE TABLE IF NOT EXISTS pr_sync (
        user_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        open_synced_at BIGINT,
        done_synced_at BIGINT,
        attempted_at BIGINT,
        error TEXT,
        PRIMARY KEY (user_id, repo)
      );`,
  },
  {
    name: "20261110-granola-note-subscription",
    idempotent: true,
    // A new Granola note must wake the orchestrator (docs/integrations/granola.md), but Connect's
    // `ensureDefaults` (server/integrations/adapters/granola.ts) did not add the subscription, and it
    // does not rerun for an account connected before the fix. This backfills it once, for every
    // existing Granola integration row with no `ext.granola.note` → orchestrator subscription yet.
    // `NOT EXISTS` makes it idempotent: a re-run, or a box with the subscription added by hand, adds
    // nothing more.
    sql: `
      INSERT INTO subscription (user_id, topic_pattern, filter, target_kind)
      SELECT DISTINCT i.user_id, 'ext.granola.note', '{}'::jsonb, 'orchestrator'
      FROM integration i
      WHERE i.kind = 'granola'
        AND NOT EXISTS (
          SELECT 1 FROM subscription s
          WHERE s.user_id = i.user_id AND s.topic_pattern = 'ext.granola.note' AND s.target_kind = 'orchestrator'
        );`,
  },
  {
    name: "20261110-secret-public",
    idempotent: true,
    // A public secret (server/secrets.ts): a value the user marked as not secret (an OAuth client
    // id). It is stored and encrypted like any other; only the scrub of replies and transcripts skips it.
    sql: `ALTER TABLE secret ADD COLUMN IF NOT EXISTS public BOOLEAN NOT NULL DEFAULT false;`,
  },
  {
    name: "20261213-task",
    idempotent: true,
    // Tasks (docs/design/task-first.md; store server/tasks.ts; rules shared/tasks.ts): the unit of
    // work, many-to-many with agent sessions (a `workstream` row: a worker's branch or a named
    // agent's) and with PRs. `agent_pr` links an agent to a PR other than its own branch's. The
    // backfill gives each workstream outside `@orca` with no task link one task, linked to it and to
    // its branch's PRs (the live workstream of a branch wins, else the newest archived one). A rerun
    // adds nothing: each INSERT ends in a NOT EXISTS guard (tests/migrations.test.ts requires that form).
    sql: `
      CREATE TABLE IF NOT EXISTS task (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'code' CHECK (kind IN ('code', 'research', 'review', 'deploy', 'ops')),
        repo TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done')),
        owner_agent TEXT,
        origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'agent', 'backfill')),
        note TEXT,
        report TEXT,
        origin_workstream_id BIGINT REFERENCES workstream(id),
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        done_at BIGINT
      );
      CREATE INDEX IF NOT EXISTS task_user_status ON task (user_id, status, updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS task_origin_ws ON task (origin_workstream_id) WHERE origin_workstream_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS task_agent (
        user_id TEXT NOT NULL,
        task_id BIGINT NOT NULL REFERENCES task(id),
        workstream_id BIGINT NOT NULL REFERENCES workstream(id),
        linked_at BIGINT NOT NULL,
        linked_by TEXT NOT NULL,
        PRIMARY KEY (task_id, workstream_id)
      );
      CREATE INDEX IF NOT EXISTS task_agent_ws ON task_agent (workstream_id);
      CREATE TABLE IF NOT EXISTS task_pr (
        user_id TEXT NOT NULL,
        task_id BIGINT NOT NULL REFERENCES task(id),
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        linked_at BIGINT NOT NULL,
        linked_by TEXT NOT NULL,
        PRIMARY KEY (task_id, repo, number)
      );
      CREATE INDEX IF NOT EXISTS task_pr_pr ON task_pr (user_id, repo, number);
      CREATE TABLE IF NOT EXISTS agent_pr (
        user_id TEXT NOT NULL,
        workstream_id BIGINT NOT NULL REFERENCES workstream(id),
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        linked_at BIGINT NOT NULL,
        linked_by TEXT NOT NULL,
        PRIMARY KEY (workstream_id, repo, number)
      );
      CREATE INDEX IF NOT EXISTS agent_pr_pr ON agent_pr (user_id, repo, number);

      INSERT INTO task (user_id, title, text, kind, repo, status, owner_agent, origin, origin_workstream_id, created_at, updated_at, done_at)
      SELECT w.user_id,
        LEFT(COALESCE(NULLIF(w.data->>'title', ''), w.branch, 'workstream ' || w.id), 200),
        COALESCE(w.data->>'prompt', ''),
        'code', w.repo,
        CASE WHEN w.archived_at IS NULL THEN 'in_progress' ELSE 'done' END,
        CASE WHEN w.data->>'orchestrated' = 'true' THEN 'chief' END,
        'backfill', w.id, w.created_at, COALESCE(w.archived_at, w.created_at), w.archived_at
      FROM workstream w
      WHERE w.repo <> '@orca'
        AND NOT EXISTS (SELECT 1 FROM task_agent ta WHERE ta.workstream_id = w.id)
        AND NOT EXISTS (SELECT 1 FROM task t WHERE t.origin_workstream_id = w.id);
      INSERT INTO task_agent (user_id, task_id, workstream_id, linked_at, linked_by)
      SELECT t.user_id, t.id, t.origin_workstream_id, t.created_at, 'backfill'
      FROM task t WHERE t.origin = 'backfill' AND t.origin_workstream_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM task_agent x WHERE x.task_id = t.id AND x.workstream_id = t.origin_workstream_id);
      INSERT INTO agent_pr (user_id, workstream_id, repo, number, linked_at, linked_by)
      SELECT p.user_id, w.id, p.repo, p.number, w.created_at, 'backfill'
      FROM pr_state p
      JOIN LATERAL (
        SELECT x.id, x.created_at FROM workstream x
        WHERE x.user_id = p.user_id AND x.repo = p.repo AND x.branch = p.branch
        ORDER BY (x.archived_at IS NULL) DESC, x.created_at DESC LIMIT 1
      ) w ON true
      JOIN task t ON t.origin_workstream_id = w.id AND t.origin = 'backfill'
      WHERE NOT EXISTS (SELECT 1 FROM agent_pr x WHERE x.workstream_id = w.id AND x.repo = p.repo AND x.number = p.number);
      INSERT INTO task_pr (user_id, task_id, repo, number, linked_at, linked_by)
      SELECT a.user_id, t.id, a.repo, a.number, a.linked_at, 'backfill'
      FROM agent_pr a JOIN task t ON t.origin_workstream_id = a.workstream_id AND t.origin = 'backfill'
      WHERE a.linked_by = 'backfill'
        AND NOT EXISTS (SELECT 1 FROM task_pr x WHERE x.task_id = t.id AND x.repo = a.repo AND x.number = a.number);`,
  },
  {
    name: "20261213-task-decision",
    idempotent: true,
    // A task's decisions (POC of chorca's decision tree; store server/decisions.ts, rules
    // shared/taskDecisions.ts). One row per decision; its uid is `d<id>`. `under_uid` names the
    // parent decision ('d<id>'), `under_option` the parent's option then. `operator_*` is set only by
    // the user's choice. Void is derived, never stored. `proposed` and `started` wait for proposals.
    sql: `
      CREATE TABLE IF NOT EXISTS task_decision (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        task_id BIGINT NOT NULL REFERENCES task(id),
        question TEXT NOT NULL,
        options JSONB NOT NULL,
        chosen TEXT NOT NULL,
        why TEXT,
        under_uid TEXT,
        under_option TEXT,
        operator_at BIGINT,
        operator_was TEXT,
        proposed BOOLEAN NOT NULL DEFAULT false,
        started JSONB,
        workstream_id BIGINT REFERENCES workstream(id),
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_decision_task ON task_decision (task_id, created_at);`,
  },
];

export type MigrationMismatch = { id: number; recorded: string; expected: string; idempotent: boolean };

/** One row of either ledger: `migration` (id, name) or `migration_named` (name only, id null). */
export type RecordedStep = { id: number | null; name: string | null };

/** What the runner decided for one database. */
export type MigrationPlan = {
  /** Applied in this order, each in its own transaction — numbered steps by id, then named steps by
   *  name. A numbered step: never recorded; recorded under another name but idempotent; or recorded
   *  with NO name and idempotent — a row from before names existed can't be verified, and re-running
   *  an idempotent step costs nothing. A named step: not in `migration_named`. */
  run: MigrationStep[];
  /** Recorded with no name and NOT idempotent: trusted (it predates names) and named in place. */
  stamp: MigrationStep[];
  /** The id is recorded under a DIFFERENT name — another branch's step got there first. */
  mismatches: MigrationMismatch[];
  /** The mismatches re-running can't heal: the bridge refuses to start. */
  refused: MigrationMismatch[];
  /** Recorded steps with no step in this code (a foreign branch's, or a newer main's). */
  unknown: RecordedStep[];
};

/** Pure: what to do, given the steps in code and the rows recorded in both ledgers. */
export function planMigrations(steps: MigrationStep[], recorded: RecordedStep[]): MigrationPlan {
  const numbered = recorded.filter((r) => r.id != null);
  const byId = new Map(numbered.map((r) => [Number(r.id), r.name ?? null]));
  const namedDone = new Set(recorded.filter((r) => r.id == null).map((r) => r.name));
  const plan: MigrationPlan = { run: [], stamp: [], mismatches: [], refused: [], unknown: [] };
  for (const step of steps.filter((s) => s.id != null).sort((a, b) => a.id! - b.id!)) {
    const id = step.id!;
    if (!byId.has(id)) { plan.run.push(step); continue; }
    const name = byId.get(id) ?? null;
    if (name === step.name) continue;
    if (name === null) { (step.idempotent ? plan.run : plan.stamp).push(step); continue; }
    const mismatch = { id, recorded: name, expected: step.name, idempotent: step.idempotent };
    plan.mismatches.push(mismatch);
    if (step.idempotent) plan.run.push(step); else plan.refused.push(mismatch);
  }
  // Named steps: by name, so two branches' steps apply in the same order on every database however
  // they were merged. (Code-point order, not locale: the order must not depend on the host.)
  const named = steps.filter((s) => s.id == null).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const step of named) if (!namedDone.has(step.name)) plan.run.push(step);
  const knownIds = new Set(steps.filter((s) => s.id != null).map((s) => s.id));
  const knownNames = new Set(named.map((s) => s.name));
  plan.unknown = [
    ...numbered.filter((r) => !knownIds.has(Number(r.id))).map((r) => ({ id: Number(r.id), name: r.name ?? null })),
    ...recorded.filter((r) => r.id == null && !knownNames.has(r.name ?? "")).map((r) => ({ id: null, name: r.name })),
  ];
  return plan;
}

/** One line per mismatch — the startup log, `/api/diagnostics` and `bun run db:check` all say it the
 *  same way. */
export function describeMismatch(m: MigrationMismatch): string {
  return `migration ${m.id} is recorded as "${m.recorded}" but this code's ${m.id} is "${m.expected}" — `
    + (m.idempotent ? "not treated as applied; re-running it (idempotent)" : "it is not idempotent, so it cannot be re-run safely");
}

/** Thrown when the database can't be brought to this code's schema without a human. */
export class MigrationRefused extends Error {}

function refusal(refused: MigrationMismatch[]): MigrationRefused {
  return new MigrationRefused([
    "orca: refusing to start — the database's migration ledger disagrees with this code:",
    ...refused.map((m) => `  ${describeMismatch(m)}`),
    "Another branch applied its own step under the same id. Apply this code's step by hand (its SQL is",
    "MIGRATIONS in server/db.ts), then record it: UPDATE migration SET name = '<expected>' WHERE id = <id>;",
    "then restart. `bun run db:check` prints the ledger. Never point a worktree's bridge or tests at the",
    "shared database — a migration is reserved only by merging to main.",
  ].join("\n"));
}

/** Under `bun test`, the only database a test may migrate is its own `orca_test_*` schema
 *  (tests/pg.ts). A worktree has a copied `.env` whose ORCA_DATABASE_URL is the SHARED database, and
 *  Bun loads it into the test process — so a test that forgot to repoint the URL would migrate it. */
export function testDatabaseRefusal(url: string, nodeEnv = process.env.NODE_ENV): string | undefined {
  if (nodeEnv !== "test") return undefined;
  let decoded = url;
  try { decoded = decodeURIComponent(url); } catch { /* keep it raw */ }
  if (/search_path=orca_test_/.test(decoded)) return undefined;
  return "orca: refusing to open a non-test database under `bun test` — point ORCA_DATABASE_URL at a "
    + "schema from tests/pg.ts's freshSchema(), never the shared one";
}

/** Whether this checkout is a linked git worktree (`.git` is a file there, a directory in the main
 *  checkout). A worktree's bridge applying ITS branch's migrations to the shared database is how a
 *  foreign step took main's id; `ORCA_ALLOW_WORKTREE_MIGRATIONS=1` is for a worktree whose database
 *  is genuinely its own. */
/** A branch preview's own bridge (`ORCA_PREVIEW_BRIDGE=1`, scripts/preview-orca.sh): the branch's
 *  code reading the SHARED database for its preview's `/api`. It shares the instance's name but none
 *  of its runs or previews, so it never applies a migration and never publishes this instance's
 *  state — and server/index.ts refuses every write route and skips every startup side effect. */
export const previewBridge = (): boolean => process.env.ORCA_PREVIEW_BRIDGE === "1";

function inLinkedWorktree(): boolean {
  try { return statSync(join(import.meta.dir, "..", ".git")).isFile(); } catch { return false; }
}

let lastReport: (MigrationPlan & { at: number }) | undefined;
/** The last migration pass on this process's database, for `/api/diagnostics`. */
export const migrationReport = () => lastReport;

/** Both recorded ledgers, tolerating a database the runner has never touched, one from before names,
 *  and one from before named steps (no `migration_named` yet). */
export async function recordedMigrations(sql: Bun.SQL): Promise<RecordedStep[]> {
  const [exists] = await sql`SELECT to_regclass('migration') AS m, to_regclass('migration_named') AS n`;
  const numbered = exists?.m
    ? (await sql`SELECT * FROM migration ORDER BY id`).map((r: { id: number; name?: string | null }) => ({ id: Number(r.id), name: r.name ?? null }))
    : [];
  const named = exists?.n
    ? (await sql`SELECT name FROM migration_named ORDER BY name`).map((r: { name: string }) => ({ id: null, name: r.name }))
    : [];
  return [...numbered, ...named];
}

async function migrate(sql: Bun.SQL): Promise<void> {
  const notTest = testDatabaseRefusal(handleUrl ?? databaseUrl());
  if (notTest) throw new Error(notTest);
  await applyMigrations(sql, MIGRATIONS);
}

/** Bring `sql`'s database to `steps` (exported so a test can play two branches' step lists against one
 *  database; the bridge only ever passes MIGRATIONS). */
export async function applyMigrations(sql: Bun.SQL, steps: MigrationStep[]): Promise<void> {
  const bad = checkSteps(steps);
  if (bad.length) throw new MigrationRefused(`orca: refusing to start — MIGRATIONS in server/db.ts is malformed:\n  ${bad.join("\n  ")}`);
  await sql`CREATE TABLE IF NOT EXISTS migration (id INT PRIMARY KEY, applied_at BIGINT NOT NULL)`;
  // Before reading: planning needs the names (step 14 records the same column in the ledger).
  await sql`ALTER TABLE migration ADD COLUMN IF NOT EXISTS name TEXT`;
  // The named steps' ledger. Its own table, not a nullable id in `migration`: a bridge still running
  // older code reads `migration` only, so it never sees a row it can't parse.
  await sql`CREATE TABLE IF NOT EXISTS migration_named (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`;
  const plan = planMigrations(steps, await recordedMigrations(sql));
  lastReport = { ...plan, at: Date.now() };
  for (const m of plan.mismatches) console.error(`orca: MIGRATION MISMATCH — ${describeMismatch(m)}`);
  for (const u of plan.unknown) console.error(`orca: migration ${u.id != null ? `${u.id}${u.name ? ` ("${u.name}")` : ""}` : `"${u.name}"`} is recorded but this code has no such step — a branch ahead of this one, or another branch's`);
  if (plan.refused.length) throw refusal(plan.refused);
  if (plan.run.length && previewBridge()) {
    throw new MigrationRefused(`orca: a preview bridge never applies migrations (pending: ${plan.run.map((s) => s.id).join(", ")}) — `
      + "this branch's schema is ahead of the shared database, so its preview's /api answers from the main bridge instead.");
  }
  if (plan.run.length && process.env.NODE_ENV !== "test" && inLinkedWorktree() && process.env.ORCA_ALLOW_WORKTREE_MIGRATIONS !== "1") {
    throw new MigrationRefused(`orca: refusing to apply migration(s) ${plan.run.map(stepLabel).join(", ")} from a git worktree — `
      + "this database may be the shared one, and a migration is reserved only by merging to main. "
      + "Point ORCA_DATABASE_URL at a database of your own and set ORCA_ALLOW_WORKTREE_MIGRATIONS=1.");
  }
  for (const step of plan.run) {
    // One transaction per step: a half-applied migration is the single failure mode that would need a
    // human, so make it impossible rather than recoverable. Upsert, so a re-run step takes its id back.
    await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(step.sql);
      if (step.id != null) {
        await tx`INSERT INTO migration (id, applied_at, name) VALUES (${step.id}, ${Date.now()}, ${step.name})
          ON CONFLICT (id) DO UPDATE SET applied_at = EXCLUDED.applied_at, name = EXCLUDED.name`;
      } else {
        await tx`INSERT INTO migration_named (name, applied_at) VALUES (${step.name}, ${Date.now()})
          ON CONFLICT (name) DO NOTHING`;
      }
    });
  }
  for (const step of plan.stamp) await sql`UPDATE migration SET name = ${step.name} WHERE id = ${step.id!} AND name IS NULL`;
}

// ---- workstreams ----

/** The id of the live workstream for (user, repo, branch), creating it if absent. Stable across
 *  branch renames and archival — this is the id future features (links, summaries) reference. */
export async function workstreamId(repo: string, branch: string): Promise<number> {
  return withRetry(async (sql) => {
    const user = currentUser();
    const found = await sql`
      SELECT id FROM workstream
      WHERE user_id = ${user} AND repo = ${repo} AND branch = ${branch} AND archived_at IS NULL`;
    if (found.length) return Number(found[0].id);
    // Let the database resolve the race rather than the gap between SELECT and INSERT. Creating a card
    // writes its enrichment and launches an agent at the same moment, so two callers arrive here
    // together, both find nothing, and both insert — one then violated `workstream_live` and, because a
    // history write must never break a run, was swallowed. The visible symptom was a conversation with
    // no turns: the agent worked, its steps were recorded, and the chat had nothing to hang them on.
    //
    // The conflict target must name the partial index's predicate, since only LIVE workstreams are
    // unique (an archived branch may be reused).
    const created = await sql`
      INSERT INTO workstream (user_id, repo, branch, created_at)
      VALUES (${user}, ${repo}, ${branch}, ${Date.now()})
      ON CONFLICT (user_id, repo, branch) WHERE archived_at IS NULL DO NOTHING
      RETURNING id`;
    if (created.length) return Number(created[0].id);
    // The other caller won; its row is the one to use.
    const existing = await sql`
      SELECT id FROM workstream
      WHERE user_id = ${user} AND repo = ${repo} AND branch = ${branch} AND archived_at IS NULL`;
    if (existing.length) return Number(existing[0].id);
    throw new Error(`workstream for ${repo}:${branch} could not be created or found`);
  });
}

/** The client's enrichment fields, stored as one opaque JSON blob per workstream. Deliberately NOT
 *  columns: the shape is the client's (`Enrichment` in web/src/store.ts) and grows regularly, and a
 *  column per field would mean a migration per field for no query we actually run. */
export type Fields = Record<string, unknown>;

/** Every live workstream in a repo, keyed by branch. Archived ones are excluded — they're history,
 *  not board state. */
export async function enrichment(repo: string): Promise<Record<string, Fields>> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT branch, data, hidden_until FROM workstream
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND archived_at IS NULL AND branch IS NOT NULL`;
    const out: Record<string, Fields> = {};
    // `hiddenUntil` is the column, read in like a field so the board's one enrichment read carries it.
    for (const r of rows as { branch: string; data: Fields; hidden_until: unknown }[]) {
      out[r.branch] = r.hidden_until === null || r.hidden_until === undefined ? (r.data ?? {}) : { ...r.data, hiddenUntil: Number(r.hidden_until) };
    }
    return out;
  });
}

/** Merge `fields` into a workstream's blob, creating it if absent. `null` (or `undefined`) deletes
 *  that key — the client's patch semantics use `undefined` to clear a field (e.g. `followSig`), and
 *  JSON.stringify drops undefined keys entirely, so deletion travels over the wire as null. */
export async function patchEnrichment(repo: string, branch: string, fields: Fields): Promise<void> {
  fields = stripNulDeep(fields); // a patch can carry a worker's own words (a title, a note) (shared/sanitize.ts)
  return withRetry(async (sql) => {
    const id = await workstreamId(repo, branch);
    const rows = await sql`SELECT data FROM workstream WHERE id = ${id}`;
    const current: Fields = (rows[0]?.data as Fields) ?? {};
    for (const [k, v] of Object.entries(fields)) {
      if (k === "hiddenUntil") continue; // the column's, written only by setHidden
      if (v === undefined || v === null) delete current[k]; else current[k] = v;
    }
    await sql`UPDATE workstream SET data = ${current} WHERE id = ${id}`;
  });
}

// ── PR state (server/prSync.ts writes it; every reader of PR state reads it) ──────────────────

/** One PR as the sync job last read it. `data` is the whole summary (gh.ts PrSummary and, for a PR
 *  the merge queue or a wake watches, its merge gate's files). */
export type PrStateRow = {
  repo: string; number: number; branch: string; base?: string; headSha?: string; state: string; isDraft: boolean;
  ciStatus?: string; reviewStatus?: string; mergeable?: string; title: string; url: string;
  mergedAt?: number; closedAt?: number; data: Fields; syncedAt: number;
};
const prRow = (r: Record<string, unknown>): PrStateRow => ({
  repo: String(r.repo), number: Number(r.number), branch: String(r.branch), base: (r.base as string | null) ?? undefined,
  headSha: (r.head_sha as string | null) ?? undefined, state: String(r.state), isDraft: Boolean(r.is_draft),
  ciStatus: (r.ci_status as string | null) ?? undefined, reviewStatus: (r.review_status as string | null) ?? undefined,
  mergeable: (r.mergeable as string | null) ?? undefined, title: String(r.title ?? ""), url: String(r.url ?? ""),
  mergedAt: r.merged_at == null ? undefined : Number(r.merged_at), closedAt: r.closed_at == null ? undefined : Number(r.closed_at),
  data: (typeof r.data === "string" ? JSON.parse(r.data) : r.data as Fields) ?? {}, syncedAt: Number(r.synced_at),
});

/** Write PR rows (insert or replace). The sync job's only write. */
export async function upsertPrStates(rows: PrStateRow[]): Promise<void> {
  if (!rows.length) return;
  return withRetry(async (sql) => {
    for (const r of rows) {
      await sql`
        INSERT INTO pr_state (user_id, repo, number, branch, base, head_sha, state, is_draft, ci_status, review_status, mergeable, title, url, merged_at, closed_at, data, synced_at)
        VALUES (${currentUser()}, ${r.repo}, ${r.number}, ${r.branch}, ${r.base ?? null}, ${r.headSha ?? null}, ${r.state}, ${r.isDraft}, ${r.ciStatus ?? null}, ${r.reviewStatus ?? null},
          ${r.mergeable ?? null}, ${r.title}, ${r.url}, ${r.mergedAt ?? null}, ${r.closedAt ?? null}, ${r.data}, ${r.syncedAt})
        ON CONFLICT (user_id, repo, number) DO UPDATE SET
          branch = EXCLUDED.branch, base = EXCLUDED.base, head_sha = EXCLUDED.head_sha, state = EXCLUDED.state, is_draft = EXCLUDED.is_draft,
          ci_status = EXCLUDED.ci_status, review_status = EXCLUDED.review_status, mergeable = EXCLUDED.mergeable, title = EXCLUDED.title,
          url = EXCLUDED.url, merged_at = EXCLUDED.merged_at, closed_at = EXCLUDED.closed_at, data = EXCLUDED.data, synced_at = EXCLUDED.synced_at`;
    }
  });
}

/** A repo's PR rows: `state` filters (OPEN, MERGED, CLOSED); `since` keeps rows merged or closed at
 *  or after it (ms). Newest number first. */
export async function prStates(repo: string, opts: { state?: string; since?: number } = {}): Promise<PrStateRow[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT * FROM pr_state WHERE user_id = ${currentUser()} AND repo = ${repo}
        AND (${opts.state ?? null}::text IS NULL OR state = ${opts.state ?? null})
        AND (${opts.since ?? null}::bigint IS NULL OR COALESCE(merged_at, closed_at, 0) >= ${opts.since ?? null})
      ORDER BY number DESC`;
    return (rows as Record<string, unknown>[]).map(prRow);
  });
}

/** One PR's row, or undefined. */
export async function prState(repo: string, number: number): Promise<PrStateRow | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM pr_state WHERE user_id = ${currentUser()} AND repo = ${repo} AND number = ${number}`;
    return rows.length ? prRow(rows[0] as Record<string, unknown>) : undefined;
  });
}

/** When a repo's PR lists were last read, and the last sync error. */
export type PrSyncStatus = { repo: string; openSyncedAt?: number; doneSyncedAt?: number; attemptedAt?: number; error?: string };
export async function prSyncStatus(repo: string): Promise<PrSyncStatus> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM pr_sync WHERE user_id = ${currentUser()} AND repo = ${repo}`;
    const r = rows[0] as Record<string, unknown> | undefined;
    const n = (v: unknown) => (v == null ? undefined : Number(v));
    return { repo, openSyncedAt: n(r?.open_synced_at), doneSyncedAt: n(r?.done_synced_at), attemptedAt: n(r?.attempted_at), error: (r?.error as string | null) ?? undefined };
  });
}
/** Record a sync attempt: a field left undefined keeps its stored value; `error` null clears it. */
export async function notePrSync(repo: string, s: { openSyncedAt?: number; doneSyncedAt?: number; attemptedAt: number; error: string | null }): Promise<void> {
  return withRetry(async (sql) => {
    await sql`
      INSERT INTO pr_sync (user_id, repo, open_synced_at, done_synced_at, attempted_at, error)
      VALUES (${currentUser()}, ${repo}, ${s.openSyncedAt ?? null}, ${s.doneSyncedAt ?? null}, ${s.attemptedAt}, ${s.error})
      ON CONFLICT (user_id, repo) DO UPDATE SET
        open_synced_at = COALESCE(EXCLUDED.open_synced_at, pr_sync.open_synced_at),
        done_synced_at = COALESCE(EXCLUDED.done_synced_at, pr_sync.done_synced_at),
        attempted_at = EXCLUDED.attempted_at, error = EXCLUDED.error`;
  });
}

/** Hide a card until `until` (ms; HIDDEN_FOREVER = archive), or show it again (null). Creates the
 *  workstream row when absent, so a PR Orca never touched can be hidden too. Drops the review
 *  feedback baseline (`hiddenFeedback`), so the next look at the PR records a new one. */
export async function setHidden(repo: string, branch: string, until: number | null): Promise<void> {
  return withRetry(async (sql) => {
    const id = await workstreamId(repo, branch);
    await sql`UPDATE workstream SET hidden_until = ${until}, data = COALESCE(data, '{}'::jsonb) - 'hiddenFeedback' WHERE id = ${id}`;
  });
}

/** A problem on a hidden card: show it again. Only a TIMED hide that has not run out; an archive
 *  stays (it ends only by Unarchive). True when it cleared one. */
export async function reviveHidden(repo: string, branch: string, now = Date.now()): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`
      UPDATE workstream SET hidden_until = NULL, data = COALESCE(data, '{}'::jsonb) - 'hiddenFeedback'
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND branch = ${branch} AND archived_at IS NULL
        AND hidden_until > ${now} AND hidden_until < ${HIDDEN_FOREVER}
      RETURNING id`;
    return rows.length > 0;
  });
}

/** One-shot adoption of a browser's existing localStorage enrichment. Only fills workstreams that
 *  have no data yet, so re-running it can't overwrite anything the DB already owns. */
export async function importEnrichment(entries: { repo: string; branch: string; fields: Fields }[]): Promise<number> {
  return withRetry(async (sql) => {
    let imported = 0;
    for (const e of entries) {
      if (!e.repo || !e.branch) continue;
      const id = await workstreamId(e.repo, e.branch);
      const rows = await sql`SELECT data FROM workstream WHERE id = ${id}`;
      if (Object.keys((rows[0]?.data as Fields) ?? {}).length) continue; // already owned by the DB
      // Keep `transcript` IN the blob, exactly as persistAgentEnrichment keeps writing it going
      // forward. The store's resume guard and cross-provider handoff both read enrich.transcript, so
      // stripping it on migration would blind them for any card mid-flight at upgrade time.
      await sql`UPDATE workstream SET data = ${stripNulDeep(e.fields ?? {})} WHERE id = ${id}`;
      imported++;
    }
    return imported;
  });
}

// ---- turns ----

type TurnRow = {
  run_id: string; provider: string; status: string; instruction: string | null; prompt: string; response: string | null;
  structured: AgentOutcome | null; session_id: string | null; stop_reason: string | null; check: TurnCheck | null;
  source?: string | null;
  started_at: string | number; finished_at: string | number | null;
};

/** `structured` holds the outcome AND, for a turn the orchestrator started, its `origin`, AND the
 *  turn's `route` (shared/rooms.ts: who sent it, to whom): split them, so nothing that reads the
 *  outcome (the chat's sections, the handover) sees either. */
function splitStructured(v: (AgentOutcome & { origin?: TurnOrigin; route?: TurnRoute }) | null): { structured?: AgentOutcome; origin?: TurnOrigin; route?: TurnRoute } {
  if (!v) return {};
  const { origin, route, ...outcome } = v;
  return { ...(Object.keys(outcome).length ? { structured: outcome as AgentOutcome } : {}), ...(origin ? { origin } : {}), ...(route ? { route } : {}) };
}

const toTurn = (r: TurnRow): AgentTurn => ({
  id: r.run_id,
  provider: r.provider as AgentProvider,
  instruction: r.instruction ?? undefined,
  prompt: r.prompt,
  response: r.response ?? "",
  ...splitStructured(r.structured),
  sessionId: r.session_id ?? undefined,
  failed: r.status === "error" ? true : undefined,
  stopped: r.status === "stopped" ? true : undefined,
  // Rows before the column infer it from status; a running turn has none yet.
  check: r.check ?? undefined,
  source: (r.source as TurnSource | null | undefined) ?? undefined,
  stopReason: (r.stop_reason as StopReason | null)
    ?? (r.status === "done" ? "end_turn" : r.status === "error" ? "error" : r.status === "stopped" ? "interrupted" : undefined),
  startedAt: Number(r.started_at),
  finishedAt: r.finished_at === null || r.finished_at === undefined ? undefined : Number(r.finished_at),
});

/** Record a turn the moment its run launches, so a run whose bridge dies is visible as an
 *  interrupted turn instead of vanishing. Keyed by runId, so a fast follow-up can't overwrite the
 *  previous turn the way the in-memory map (keyed by worktree path) did. */
export async function startTurn(input: {
  repo: string; branch: string; runId: string; provider: AgentProvider;
  instruction?: string; prompt: string; sessionId?: string; startedAt: number; source?: TurnSource;
  origin?: TurnOrigin; // the orchestrator wake that started it (spawn / send / address): kept in `structured`
  /** Who sent it, when the caller knows and the text does not say (the upkeep tick). */
  sender?: Side;
}): Promise<void> {
  // Who sent the turn and to whom, recorded once here for every write path (shared/rooms.ts).
  const route = turnRoute(chatOwner(input.repo, input.branch), input);
  // Postgres rejects U+0000 in text/jsonb; a prompt or instruction built from a worker's own words
  // (or an origin reference) may carry one (shared/sanitize.ts).
  const instruction = input.instruction !== undefined ? stripNul(input.instruction) : undefined;
  const prompt = stripNul(input.prompt);
  const origin = input.origin ? stripNulDeep(input.origin) : undefined;
  return withRetry(async (sql) => {
    const id = await workstreamId(input.repo, input.branch);
    await sql`
      INSERT INTO turn (workstream_id, user_id, instance, run_id, provider, status, instruction, prompt, session_id, raw_ref, started_at, source, structured)
      VALUES (${id}, ${currentUser()}, ${instanceName()}, ${input.runId}, ${input.provider}, 'running', ${instruction ?? null}, ${prompt},
              ${input.sessionId ?? null}, ${input.sessionId ?? null}, ${input.startedAt}, ${input.source ?? null},
              ${{ route, ...(origin ? { origin } : {}) }}::jsonb)
      ON CONFLICT (run_id) DO NOTHING`;
    bus.publish({ kind: "turn", runId: input.runId, repo: input.repo, branch: input.branch });
  });
}

/** Complete the turn started by `startTurn`. The session id is re-supplied because Codex and Cursor
 *  only reveal theirs mid-run.
 *
 *  If the start write never landed — it is fire-and-forget-ish and swallows failures, so a database
 *  blip at launch loses it — this RESCUES the turn instead of updating nothing. That case is not
 *  hypothetical: a run once recorded 226 steps with no turn to hang them on, so the conversation was
 *  invisible even though everything about it was on disk. `identity` is what makes the insert
 *  possible; the exit handler has it, so the rescue costs nothing. */
export async function finishTurn(runId: string, input: {
  status: TurnStatus; response?: string; structured?: AgentOutcome; stopReason?: StopReason;
  sessionId?: string; finishedAt: number;
  identity?: { repo: string; branch: string; provider: AgentProvider; instruction?: string; prompt: string; startedAt: number; source?: TurnSource };
}): Promise<void> {
  // The response and structured outcome are the model's own words about a worker's run, which can
  // carry a U+0000 Postgres refuses (shared/sanitize.ts).
  const response = input.response !== undefined ? stripNul(input.response) : undefined;
  const structured = input.structured ? stripNulDeep(input.structured) : undefined;
  return withRetry(async (sql) => {
    // Return the owning branch in the same round trip, so the bus event can be addressed to the chat
    // stream watching it without a second lookup on a hot path.
    const rows = await sql`
      WITH updated AS (
        UPDATE turn SET
          status = ${input.status},
          response = ${response ?? null},
          -- The outcome replaces what was there, but the origin and route written at the start stay.
          structured = CASE WHEN turn.structured->'origin' IS NULL AND turn.structured->'route' IS NULL THEN ${structured ?? null}::jsonb
            ELSE COALESCE(${structured ?? null}::jsonb, '{}'::jsonb)
              || jsonb_strip_nulls(jsonb_build_object('origin', turn.structured->'origin', 'route', turn.structured->'route')) END,
          stop_reason = ${input.stopReason ?? null},
          session_id = COALESCE(${input.sessionId ?? null}, session_id),
          raw_ref = COALESCE(${input.sessionId ?? null}, raw_ref),
          finished_at = ${input.finishedAt}
        WHERE run_id = ${runId}
        RETURNING workstream_id
      )
      SELECT w.repo, w.branch FROM updated JOIN workstream w ON w.id = updated.workstream_id`;
    let owner = rows[0] as { repo: string; branch: string | null } | undefined;
    if (!owner && input.identity) {
      // Nothing to update: the start write was lost. Write the whole turn now — the run happened, and
      // its steps are already recorded against this run id.
      const { repo, branch, provider, instruction, prompt, startedAt, source } = input.identity;
      const workstream = await workstreamId(repo, branch);
      await sql`
        INSERT INTO turn (workstream_id, user_id, instance, run_id, provider, status, instruction, prompt, response,
                          structured, stop_reason, session_id, raw_ref, started_at, finished_at, source)
        VALUES (${workstream}, ${currentUser()}, ${instanceName()}, ${runId}, ${provider}, ${input.status},
                ${instruction !== undefined ? stripNul(instruction) : null}, ${stripNul(prompt)}, ${response ?? null}, ${structured ?? null}, ${input.stopReason ?? null},
                ${input.sessionId ?? null}, ${input.sessionId ?? null}, ${startedAt}, ${input.finishedAt}, ${source ?? null})
        ON CONFLICT (run_id) DO NOTHING`;
      owner = { repo, branch };
    }
    if (owner?.branch) bus.publish({ kind: "turn", runId, repo: owner.repo, branch: owner.branch });
  });
}

/** Replace a finished turn's outcome with Orca's own account of why it died (an orchestrator wake
 *  that was cut off). The cost cap keeps its own stop reason; everything else is an `error`. */
export async function failTurn(runId: string, response: string): Promise<void> {
  response = stripNul(response);
  return withRetry(async (sql) => {
    const rows = await sql`
      WITH updated AS (
        UPDATE turn SET status = 'error', response = ${response}, structured = NULL,
          stop_reason = CASE WHEN stop_reason = 'budget_reached' THEN stop_reason ELSE 'error' END
        WHERE run_id = ${runId} RETURNING workstream_id
      )
      SELECT w.repo, w.branch FROM updated JOIN workstream w ON w.id = updated.workstream_id`;
    const owner = rows[0] as { repo: string; branch: string | null } | undefined;
    if (owner?.branch) bus.publish({ kind: "turn", runId, repo: owner.repo, branch: owner.branch });
  });
}

/** Attach Orca's verification to a finished turn, and wake the chat watching its branch. */
export async function setCheck(runId: string, check: TurnCheck): Promise<void> {
  check = stripNulDeep(check); // the check's output is the command's own output (shared/sanitize.ts)
  return withRetry(async (sql) => {
    const rows = await sql`
      WITH updated AS (UPDATE turn SET "check" = ${check} WHERE run_id = ${runId} RETURNING workstream_id)
      SELECT w.repo, w.branch FROM updated JOIN workstream w ON w.id = updated.workstream_id`;
    const owner = rows[0] as { repo: string; branch: string | null } | undefined;
    if (owner?.branch) bus.publish({ kind: "turn", runId, repo: owner.repo, branch: owner.branch });
  });
}

/** Close out turns left `running` by a process that is no longer alive — a bridge killed mid-run
 *  writes the turn at launch and never reaches its exit handler, so the turn renders `▋ working…`
 *  forever. Call at startup with the run ids that still hold a live lease; everything else is an
 *  orphan. Returns how many were closed.
 *
 *  Scoped to THIS instance's turns, because leases are per-instance state: another machine's live
 *  runs hold no lease here, and closing them would kill a working board from a machine that has
 *  nothing to do with it. Rows predating the instance column belong to whoever is reconciling — a
 *  single-machine history, which is what they are. */
export async function reconcileRunning(
  liveRunIds: Set<string>,
  // Given an orphan, try to recover what it actually did from the provider's own session file. Passed
  // in rather than imported so this module keeps knowing nothing about providers.
  recover?: (turn: { runId: string; sessionId?: string }) => Promise<{ response?: string; structured?: AgentOutcome } | undefined>,
): Promise<{ closed: number; recovered: number }> {
  return withRetry(async (sql) => {
    const stuck = await sql`
      SELECT run_id, session_id FROM turn
      WHERE user_id = ${currentUser()} AND status = 'running'
        AND (instance IS NULL OR instance = ${instanceName()})`;
    const orphans = (stuck as { run_id: string; session_id: string | null }[])
      .filter((t) => !liveRunIds.has(t.run_id));
    let recovered = 0;
    for (const { run_id, session_id } of orphans) {
      // The run itself may well have finished its work — the bridge just wasn't there to hear it.
      const found = await recover?.({ runId: run_id, sessionId: session_id ?? undefined }).catch(() => undefined);
      if (found?.response) {
        recovered++;
        await finishTurn(run_id, { status: "done", response: found.response, structured: found.structured, finishedAt: Date.now() });
      } else {
        await finishTurn(run_id, { status: "error", response: "The bridge stopped before this run finished.", finishedAt: Date.now() });
      }
    }
    return { closed: orphans.length, recovered };
  });
}

/** The (repo, branch) a run's turn belongs to, or undefined if the runId is unknown. */
export async function turnOwner(runId: string): Promise<{ repo: string; branch: string } | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT w.repo, w.branch FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE t.run_id = ${runId} AND t.user_id = ${currentUser()}`;
    const row = rows[0] as { repo: string; branch: string | null } | undefined;
    return row?.branch ? { repo: row.repo, branch: row.branch } : undefined;
  });
}

/** Every turn for a branch's live workstream, oldest→newest. */
export async function turns(repo: string, branch: string): Promise<AgentTurn[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT t.* FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE w.user_id = ${currentUser()} AND w.repo = ${repo} AND w.branch = ${branch}
        AND w.archived_at IS NULL
      ORDER BY t.started_at, t.id`;
    return (rows as TurnRow[]).map(toTurn);
  });
}

/** A cursor into a conversation: the position of the oldest turn a page holds, as
 *  `<started_at>~<run_id>` — the same key the conversation is ordered by, so a page boundary is
 *  exact even when two turns share a millisecond. Opaque to the client. */
export type TurnCursor = string;
export type TurnPage = { turns: AgentTurn[]; older: TurnCursor | null };

/** The newest `limit` turns of a conversation (oldest first, as `turns()` orders them), or the
 *  `limit` turns before `before` — the cursor a previous page returned. `older` is the cursor for
 *  the next page back, null once the conversation's first turn is in hand. The orchestrator's
 *  conversation runs to hundreds of turns, and the chat shows its tail first. */
export async function turnPage(repo: string, branch: string, opts: { limit?: number; before?: TurnCursor } = {}): Promise<TurnPage> {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const cursor = parseCursor(opts.before);
  return withRetry(async (sql) => {
  const rows = cursor
    ? await sql`
      SELECT t.* FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE w.user_id = ${currentUser()} AND w.repo = ${repo} AND w.branch = ${branch}
        AND w.archived_at IS NULL
        AND (t.started_at < ${cursor.startedAt} OR (t.started_at = ${cursor.startedAt} AND t.id < ${cursor.id}))
      ORDER BY t.started_at DESC, t.id DESC LIMIT ${limit + 1}`
    : await sql`
      SELECT t.* FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE w.user_id = ${currentUser()} AND w.repo = ${repo} AND w.branch = ${branch}
        AND w.archived_at IS NULL
      ORDER BY t.started_at DESC, t.id DESC LIMIT ${limit + 1}`;
  const got = rows as (TurnRow & { id: string | number })[];
  const hasMore = got.length > limit;
  const page = got.slice(0, limit).reverse();
  const oldest = page[0];
  return {
    turns: page.map(toTurn),
    older: hasMore && oldest ? `${Number(oldest.started_at)}~${String(oldest.id)}` : null,
  };
  });
}

/** The turns that may hold a chat's room entries (docs/design/agent-rooms.md), newest `limit` of
 *  each kind, oldest first: its own turns another agent sent (the recorded `route`; a row from
 *  before it by its markers: an origin for a worker, an agent's message or wake for an agent), and
 *  the other `@orca` chats' turns from `viewer` (the recorded sender, or `needle` in the text: an
 *  ask of its inside a wake that was also yours, an old row). A wide net: shared/rooms.ts decides.
 *  Same `user_id` scope as the chat itself: a room is readable only with its chats. */
export async function roomTurns(repo: string, branch: string, viewer: Side, needle: string, limit = 200): Promise<{ repo: string; branch: string; turn: AgentTurn }[]> {
  return withRetry(async (sql) => {
    const legacy = viewer.kind === "agent" ? "markers" : "origin";
    const mine = await sql`
      SELECT t.*, w.repo AS ws_repo, w.branch AS ws_branch FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE w.user_id = ${currentUser()} AND w.repo = ${repo} AND w.branch = ${branch} AND w.archived_at IS NULL
        AND (t.structured->'route'->'sender'->>'kind' = 'agent'
          OR (t.structured->'route' IS NULL AND (
            (${legacy} = 'origin' AND t.structured->'origin' IS NOT NULL)
            OR (${legacy} = 'markers' AND (position('[from ' in coalesce(t.instruction, '')) > 0 OR position('on agent:' in coalesce(t.instruction, '')) > 0)))))
      ORDER BY t.started_at DESC, t.id DESC LIMIT ${limit}`;
    const theirs = await sql`
      SELECT t.*, w.repo AS ws_repo, w.branch AS ws_branch FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE w.user_id = ${currentUser()} AND w.repo = '@orca' AND w.archived_at IS NULL
        AND NOT (w.repo = ${repo} AND w.branch = ${branch})
        AND (t.structured->'route'->'sender' = ${viewer}::jsonb OR position(${needle} in coalesce(t.instruction, '')) > 0)
      ORDER BY t.started_at DESC, t.id DESC LIMIT ${limit}`;
    return ([...mine, ...theirs] as (TurnRow & { ws_repo: string; ws_branch: string })[])
      .map((r) => ({ repo: r.ws_repo, branch: r.ws_branch, turn: toTurn(r) }))
      .sort((a, b) => (a.turn.startedAt ?? 0) - (b.turn.startedAt ?? 0));
  });
}

/** A cursor is `<started_at>~<turn.id>` (the row's surrogate id, not the run id — it is what the
 *  ORDER BY breaks ties on). Anything malformed reads as "no cursor": the newest page. */
function parseCursor(c?: string): { startedAt: number; id: number } | null {
  if (!c) return null;
  const at = c.indexOf("~");
  if (at < 0) return null;
  const startedAt = Number(c.slice(0, at)), id = Number(c.slice(at + 1));
  return Number.isFinite(startedAt) && Number.isFinite(id) ? { startedAt, id } : null;
}

/** Mark a workstream finished without deleting anything — merged/discarded branches keep their
 *  history so future features can summarise and chain from them. */
export async function archive(repo: string, branch: string): Promise<void> {
  return withRetry(async (sql) => {
    await sql`
      UPDATE workstream SET archived_at = ${Date.now()}
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND branch = ${branch} AND archived_at IS NULL`;
  });
}

/** Branches in a repo whose workstream is archived and not live again (a reused name is live) —
 *  the sweep's "archived, but its worktree is still on disk". */
export async function archivedBranches(repo: string): Promise<Set<string>> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT DISTINCT w.branch FROM workstream w
      WHERE w.user_id = ${currentUser()} AND w.repo = ${repo} AND w.archived_at IS NOT NULL AND w.branch IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM workstream l WHERE l.user_id = w.user_id AND l.repo = w.repo AND l.branch = w.branch AND l.archived_at IS NULL)`;
    return new Set((rows as { branch: string }[]).map((r) => r.branch));
  });
}

// ---- conversations, read across workstreams (the orchestrator's memory of past work) ----

export type Conversation = { id: number; repo: string; branch: string; title?: string; archived: boolean; turns: number; lastAt?: number };

/** Every conversation, newest activity first — ARCHIVED ones included, because the conversations
 *  most worth chaining from are exactly the ones whose branches got merged and reaped. */
export async function conversations(limit = 40): Promise<Conversation[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT w.id, w.repo, w.branch, w.data->>'title' AS title, w.archived_at, COUNT(t.id) AS turns, MAX(t.started_at) AS last_at
      FROM workstream w JOIN turn t ON t.workstream_id = w.id
      WHERE w.user_id = ${currentUser()} AND w.branch IS NOT NULL
      GROUP BY w.id ORDER BY MAX(t.started_at) DESC LIMIT ${limit}`;
    return (rows as Record<string, unknown>[]).map((r) => ({
      id: Number(r.id), repo: String(r.repo), branch: String(r.branch), title: (r.title as string) ?? undefined,
      archived: r.archived_at !== null, turns: Number(r.turns), lastAt: r.last_at === null ? undefined : Number(r.last_at),
    }));
  });
}

/** Full-text search over what was asked and what was answered, across every conversation.
 *  ponytail: Postgres full-text with no index — a sequential scan over prompt+response is fine at
 *  one user's history; add a GIN index on the tsvector (or embeddings) when this is measurably slow. */
export async function searchTurns(query: string, limit = 15): Promise<(Conversation & { runId: string; turn: AgentTurn })[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT t.*, w.id AS ws_id, w.repo, w.branch, w.data->>'title' AS title, w.archived_at
      FROM turn t JOIN workstream w ON w.id = t.workstream_id
      WHERE t.user_id = ${currentUser()} AND w.branch IS NOT NULL
        AND to_tsvector('english', coalesce(t.instruction, '') || ' ' || coalesce(t.response, ''))
            @@ websearch_to_tsquery('english', ${query})
      ORDER BY t.started_at DESC LIMIT ${limit}`;
    return (rows as (TurnRow & Record<string, unknown>)[]).map((r) => ({
      id: Number(r.ws_id), repo: String(r.repo), branch: String(r.branch), title: (r.title as string) ?? undefined,
      archived: r.archived_at !== null, turns: 0, runId: r.run_id, turn: toTurn(r),
    }));
  });
}

/** A conversation's turns by its workstream id — works for an archived one, which `turns` (keyed by
 *  the live branch pointer) cannot reach. */
export async function conversationTurns(id: number): Promise<AgentTurn[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT * FROM turn WHERE workstream_id = ${id} AND user_id = ${currentUser()} ORDER BY started_at, id`;
    return (rows as TurnRow[]).map(toTurn);
  });
}

/** One turn by run id, wherever it lives. */
export async function turn(runId: string): Promise<AgentTurn | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM turn WHERE run_id = ${runId} AND user_id = ${currentUser()}`;
    return rows.length ? toTurn(rows[0] as TurnRow) : undefined;
  });
}

// ---- config ----

/** Every repo this user manages, in display order. Empty means "not configured yet" — the caller
 *  seeds from the checked-in file on first boot (see config.ts). */
export async function repoConfigs(): Promise<{ name: string; config: Fields }[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT name, config FROM repo_config WHERE user_id = ${currentUser()}
      ORDER BY position, name`;
    return (rows as { name: string; config: Fields }[]).map((r) => ({ name: r.name, config: r.config ?? {} }));
  });
}

/** The non-repo settings (port range, stale hours, run timeout). */
export async function appConfig(): Promise<Fields> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT config FROM app_config WHERE user_id = ${currentUser()}`;
    return (rows[0]?.config as Fields) ?? {};
  });
}

/** Set (or, with null, clear) one instance's `instanceHourlyUsd` in the app config, leaving every
 *  other setting as it is — Settings' Machine cost row, which edits one number, not the document. */
export async function setInstanceHourlyUsd(instance: string, usd: number | null): Promise<void> {
  return withRetry(async (sql) => {
    const user = currentUser();
    await sql.begin(async (tx: Bun.SQL) => {
      const rows = await tx`SELECT config FROM app_config WHERE user_id = ${user} FOR UPDATE`;
      const app = { ...((rows[0]?.config as Fields) ?? {}) };
      const rates = { ...((app.instanceHourlyUsd as Record<string, number> | undefined) ?? {}) };
      if (usd === null) delete rates[instance]; else rates[instance] = usd;
      if (Object.keys(rates).length) app.instanceHourlyUsd = rates; else delete app.instanceHourlyUsd;
      await tx`
        INSERT INTO app_config (user_id, config, updated_at) VALUES (${user}, ${app}, ${Date.now()})
        ON CONFLICT (user_id) DO UPDATE SET config = EXCLUDED.config, updated_at = EXCLUDED.updated_at`;
    });
  });
}

/** Replace this user's whole configuration — the document is the unit, the way a wrangler.toml is.
 *  Repos absent from the document are REMOVED, so the row set always matches what you pasted. Runs in
 *  one transaction: a half-applied config would leave the board pointing at repos that don't exist. */
export async function saveConfig(input: { repos: { name: string; config: Fields }[]; app: Fields }): Promise<void> {
  return withRetry(async (sql) => {
    const user = currentUser();
    const now = Date.now();
    // The document replaces the row set wholesale — repos absent from it are gone — so this is a
    // delete-then-insert rather than a diff. `created_at` is carried over for repos that survive, so a
    // paste doesn't rewrite the history of projects it didn't change.
    await sql.begin(async (tx: Bun.SQL) => {
      const existing = await tx`SELECT name, created_at FROM repo_config WHERE user_id = ${user}`;
      const createdAt = new Map((existing as { name: string; created_at: string }[])
        .map((r) => [r.name, Number(r.created_at)]));
      await tx`DELETE FROM repo_config WHERE user_id = ${user}`;
      for (const [position, r] of input.repos.entries()) {
        await tx`
          INSERT INTO repo_config (user_id, name, config, position, created_at, updated_at)
          VALUES (${user}, ${r.name}, ${r.config}, ${position}, ${createdAt.get(r.name) ?? now}, ${now})`;
      }
      await tx`
        INSERT INTO app_config (user_id, config, updated_at) VALUES (${user}, ${input.app}, ${now})
        ON CONFLICT (user_id) DO UPDATE SET config = EXCLUDED.config, updated_at = ${now}`;
    });
  });
}


// ---- instances + inventory ----

/** This process's identity. Two Orca instances share one database, so every row they publish says
 *  which machine it came from. Defaults to the machine's hostname (os.hostname(), not the HOSTNAME
 *  shell variable — that one isn't exported under systemd, so every server would have been "local"). */
export function instanceName(): string {
  return process.env.ORCA_INSTANCE || hostname();
}

/** Publish what THIS instance can see of a repo, and mark it alive.
 *
 *  Upsert-then-sweep rather than delete-then-insert. The board polls per repo, and two polls can
 *  overlap (a second browser tab, a manual refresh landing on the interval): both would DELETE, both
 *  would INSERT, and the second lost the race to the unique key — "duplicate key value violates
 *  worktree_inventory_key". It was harmless (publishing is advisory and the error was caught) but it
 *  meant one of the two polls published nothing.
 *
 *  Stamping every row with the same `now` and then deleting anything older sweeps branches that have
 *  gone away without needing to name them — which also avoids binding an array, since a concurrent
 *  publish would otherwise have to agree on the list. */
export async function publishInventory(repo: string, worktrees: { branch: string; data: Fields }[]): Promise<void> {
  if (previewBridge()) return; // it has none of this instance's runs: publishing would mark them idle
  return withRetry(async (sql) => {
    const user = currentUser();
    const instance = instanceName();
    const now = Date.now();
    await sql.begin(async (tx: Bun.SQL) => {
      for (const w of worktrees) {
        await tx`
          INSERT INTO worktree_inventory (user_id, instance, repo, branch, data, seen_at)
          VALUES (${user}, ${instance}, ${repo}, ${w.branch}, ${w.data}, ${now})
          ON CONFLICT (user_id, instance, repo, branch)
          DO UPDATE SET data = EXCLUDED.data, seen_at = EXCLUDED.seen_at`;
      }
      // Anything this publish didn't touch is a branch this instance no longer has. `<` not `<=`, so a
      // concurrent publish stamping the same millisecond can't sweep the other's rows.
      await tx`
        DELETE FROM worktree_inventory
        WHERE user_id = ${user} AND instance = ${instance} AND repo = ${repo} AND seen_at < ${now}`;
      await tx`
        INSERT INTO instance (user_id, name, seen_at) VALUES (${user}, ${instance}, ${now})
        ON CONFLICT (user_id, name) DO UPDATE SET seen_at = ${now}`;
    });
  });
}

/** Everything every instance can see of a repo, newest sighting first per branch. Each row carries
 *  the instance that reported it and how long ago, so the board can mark stale machines. */
export async function inventory(repo: string): Promise<{ instance: string; branch: string; data: Fields; seenAt: number }[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT instance, branch, data, seen_at FROM worktree_inventory
      WHERE user_id = ${currentUser()} AND repo = ${repo}
      ORDER BY seen_at DESC`;
    return (rows as { instance: string; branch: string; data: Fields; seen_at: string }[])
      .map((r) => ({ instance: r.instance, branch: r.branch, data: r.data ?? {}, seenAt: Number(r.seen_at) }));
  });
}

/** Publish THIS instance's running previews (upsert-then-sweep, as `publishInventory`): a preview
 *  this publish didn't name has stopped. */
export async function publishPreviews(previews: { key: string; data: Fields }[]): Promise<void> {
  if (previewBridge()) return; // its preview map is empty: publishing would wipe this instance's
  return withRetry(async (sql) => {
    const user = currentUser();
    const instance = instanceName();
    const now = Date.now();
    await sql.begin(async (tx: Bun.SQL) => {
      for (const p of previews) {
        await tx`
          INSERT INTO preview_inventory (user_id, instance, key, data, seen_at)
          VALUES (${user}, ${instance}, ${p.key}, ${p.data}, ${now})
          ON CONFLICT (user_id, instance, key) DO UPDATE SET data = EXCLUDED.data, seen_at = EXCLUDED.seen_at`;
      }
      await tx`DELETE FROM preview_inventory WHERE user_id = ${user} AND instance = ${instance} AND seen_at < ${now}`;
    });
  });
}

/** Every instance's published previews, each with who runs it and when it was last reported. */
export async function previewInventory(): Promise<{ instance: string; key: string; data: Fields; seenAt: number }[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT instance, key, data, seen_at FROM preview_inventory WHERE user_id = ${currentUser()} ORDER BY instance, key`;
    return (rows as { instance: string; key: string; data: Fields; seen_at: string }[])
      .map((r) => ({ instance: r.instance, key: r.key, data: r.data ?? {}, seenAt: Number(r.seen_at) }));
  });
}

/** Forget a stopped preview's placement (`previewInstance` in its workstream's enrichment), found by
 *  key — the stop route knows the key, not the repo or branch. */
export async function clearPreviewPlacement(key: string): Promise<void> {
  return withRetry(async (sql) => {
    await sql`
      UPDATE workstream SET data = data - 'previewInstance'
      WHERE user_id = ${currentUser()} AND data -> 'previewInstance' ->> 'key' = ${key}`;
  });
}

/** Every instance that has ever checked in, with its last sighting. */
export async function instances(): Promise<{ name: string; seenAt: number }[]> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT name, seen_at FROM instance WHERE user_id = ${currentUser()} ORDER BY name`;
    return (rows as { name: string; seen_at: string }[]).map((r) => ({ name: r.name, seenAt: Number(r.seen_at) }));
  });
}

// ---- instance metrics (the health chip's history) ----

export type MetricPoint = {
  at: number; cpuPct: number; load1: number; memUsedGb: number; memTotalGb: number; diskUsedGb?: number; runningAgents: number;
  /** Agent runs OOM-killed in their own scope since the previous sample. */
  oomKills?: number;
  /** The bridge process's resident memory, MB (absent on older rows). */
  bridgeRssMb?: number;
};

/** How long a metric row is kept: 32 days, so the card's "this month" cost always has the whole of
 *  a 31-day month behind it. */
export const METRIC_RETENTION_MS = 32 * 24 * 3_600_000;

/** Record one sample of THIS instance's vitals, and drop its rows past retention in the same breath —
 *  a delete per insert is cheap on the (instance, at) index, and it needs no second timer. Each
 *  instance prunes only its own rows: the other may be on an older build, but never on someone
 *  else's timer. `at` is injectable for tests. */
export async function recordMetric(p: Omit<MetricPoint, "at">, at = Date.now()): Promise<void> {
  if (previewBridge()) return; // the instance samples itself once, from its real bridge
  return withRetry(async (sql) => {
    const instance = instanceName();
    // `instance_metric` has no unique constraint on (instance, at) — a retry that re-ran just the
    // INSERT after the DELETE dropped mid-connection would leave a duplicate sample in the graph.
    // One transaction makes the pair atomic, so `withRetry`'s whole-callback retry redoes both or
    // neither.
    await sql.begin(async (tx: Bun.SQL) => {
      await tx`
        INSERT INTO instance_metric (user_id, instance, at, cpu_pct, load1, mem_used_gb, mem_total_gb, disk_used_gb, running_agents, oom_kills, bridge_rss_mb)
        VALUES (${currentUser()}, ${instance}, ${new Date(at)}, ${p.cpuPct}, ${p.load1}, ${p.memUsedGb}, ${p.memTotalGb}, ${p.diskUsedGb ?? null}, ${p.runningAgents}, ${p.oomKills ?? 0}, ${p.bridgeRssMb ?? null})`;
      await tx`DELETE FROM instance_metric WHERE instance = ${instance} AND at < ${new Date(at - METRIC_RETENTION_MS)}`;
    });
  });
}

/** An instance's samples over the last `hours`, oldest first. */
export async function metricHistory(instance: string, hours: number, now = Date.now()): Promise<MetricPoint[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT at, cpu_pct, load1, mem_used_gb, mem_total_gb, disk_used_gb, running_agents, oom_kills, bridge_rss_mb FROM instance_metric
      WHERE user_id = ${currentUser()} AND instance = ${instance} AND at >= ${new Date(now - hours * 3_600_000)}
      ORDER BY at`;
    return (rows as { at: Date; cpu_pct: number; load1: number; mem_used_gb: number; mem_total_gb: number; disk_used_gb: number | null; running_agents: number | null; oom_kills: number | null; bridge_rss_mb: number | null }[]).map((r) => ({
      at: new Date(r.at).getTime(), cpuPct: Number(r.cpu_pct), load1: Number(r.load1), memUsedGb: Number(r.mem_used_gb), memTotalGb: Number(r.mem_total_gb),
      runningAgents: r.running_agents == null ? 0 : Number(r.running_agents),
      ...(r.disk_used_gb == null ? {} : { diskUsedGb: Number(r.disk_used_gb) }),
      ...(r.oom_kills ? { oomKills: Number(r.oom_kills) } : {}),
      ...(r.bridge_rss_mb == null ? {} : { bridgeRssMb: Number(r.bridge_rss_mb) }),
    }));
  });
}

// ---- machine_sample: the 15 s ring (server/liveMetrics.ts), persisted ----

/** One of server/liveMetrics.ts's `LiveSample`s, plus the running-agent count at flush time (not
 *  tracked on `LiveSample` itself — the live ring has no use for it, only this table does). */
export type MachineSamplePoint = {
  at: number; work: number; iowait: number; load1: number;
  readMBs?: number; writeMBs?: number;
  memUsedGb: number; memCacheGb: number; memAvailGb?: number; swapUsedGb?: number;
  runningAgents?: number; ooms?: number;
};

/** How long a machine_sample row is kept: 7 days — far more rows per day than instance_metric's
 *  1-minute step, so a shorter window than its 32 days. */
export const MACHINE_SAMPLE_RETENTION_MS = 7 * 24 * 3_600_000;

/** Record a batch of THIS instance's buffered 15 s samples (liveMetrics.ts flushes about once a
 *  minute, not once a tick) and prune its own rows past retention in the same breath, like
 *  `recordMetric`. One transaction per batch, so a mid-write drop can't leave a partial batch
 *  behind for `withRetry`'s retry to duplicate. */
export async function recordMachineSamples(points: MachineSamplePoint[], instance = instanceName()): Promise<void> {
  if (!points.length || previewBridge()) return; // the instance samples itself once, from its real bridge
  return withRetry(async (sql) => {
    const user = currentUser();
    await sql.begin(async (tx: Bun.SQL) => {
      for (const p of points) {
        await tx`
          INSERT INTO machine_sample (user_id, instance, at, cpu_work_pct, iowait_pct, load1, disk_read_mbs, disk_write_mbs, mem_used_gb, mem_cache_gb, mem_avail_gb, swap_used_gb, running_agents, oom_kills)
          VALUES (${user}, ${instance}, ${new Date(p.at)}, ${p.work}, ${p.iowait}, ${p.load1}, ${p.readMBs ?? null}, ${p.writeMBs ?? null}, ${p.memUsedGb}, ${p.memCacheGb}, ${p.memAvailGb ?? null}, ${p.swapUsedGb ?? null}, ${p.runningAgents ?? null}, ${p.ooms ?? null})`;
      }
      const newest = points[points.length - 1]!.at;
      await tx`DELETE FROM machine_sample WHERE instance = ${instance} AND at < ${new Date(newest - MACHINE_SAMPLE_RETENTION_MS)}`;
    });
  });
}

/** An instance's machine samples over the last `hours`, oldest first — used to seed the live ring at
 *  start, so a restart keeps its chart instead of showing a straight line back to empty. */
export async function machineSampleHistory(instance: string, hours: number, now = Date.now()): Promise<MachineSamplePoint[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT at, cpu_work_pct, iowait_pct, load1, disk_read_mbs, disk_write_mbs, mem_used_gb, mem_cache_gb, mem_avail_gb, swap_used_gb, running_agents, oom_kills FROM machine_sample
      WHERE user_id = ${currentUser()} AND instance = ${instance} AND at >= ${new Date(now - hours * 3_600_000)}
      ORDER BY at`;
    return (rows as {
      at: Date; cpu_work_pct: number; iowait_pct: number; load1: number; disk_read_mbs: number | null; disk_write_mbs: number | null;
      mem_used_gb: number; mem_cache_gb: number; mem_avail_gb: number | null; swap_used_gb: number | null; running_agents: number | null; oom_kills: number | null;
    }[]).map((r) => ({
      at: new Date(r.at).getTime(), work: Number(r.cpu_work_pct), iowait: Number(r.iowait_pct), load1: Number(r.load1),
      ...(r.disk_read_mbs == null ? {} : { readMBs: Number(r.disk_read_mbs) }),
      ...(r.disk_write_mbs == null ? {} : { writeMBs: Number(r.disk_write_mbs) }),
      memUsedGb: Number(r.mem_used_gb), memCacheGb: Number(r.mem_cache_gb),
      ...(r.mem_avail_gb == null ? {} : { memAvailGb: Number(r.mem_avail_gb) }),
      ...(r.swap_used_gb == null ? {} : { swapUsedGb: Number(r.swap_used_gb) }),
      ...(r.running_agents == null ? {} : { runningAgents: Number(r.running_agents) }),
      ...(r.oom_kills ? { ooms: Number(r.oom_kills) } : {}),
    }));
  });
}

/** Record kernel boots of THIS instance (the uptime ledger): a boot's span only ever widens — the
 *  earliest boot time and the latest sighting win — so the journal's backfill and the sampler's
 *  heartbeat can write the same boot in any order. */
export async function recordBoots(boots: { bootId: string; bootedAt: number; lastSeen: number }[]): Promise<void> {
  if (!boots.length) return;
  return withRetry(async (sql) => {
    const instance = instanceName(), user = currentUser();
    for (const b of boots) {
      await sql`
        INSERT INTO instance_boot (user_id, instance, boot_id, booted_at, last_seen)
        VALUES (${user}, ${instance}, ${b.bootId}, ${new Date(b.bootedAt)}, ${new Date(Math.max(b.bootedAt, b.lastSeen))})
        ON CONFLICT (user_id, instance, boot_id) DO UPDATE SET
          booted_at = LEAST(instance_boot.booted_at, EXCLUDED.booted_at),
          last_seen = GREATEST(instance_boot.last_seen, EXCLUDED.last_seen)`;
    }
  });
}

/** Every recorded boot of an instance, oldest first — all of them: the month's maths needs the boot
 *  before the month too (is the 1st's midnight inside a boot, or before the ledger?). */
export async function boots(instance: string): Promise<{ bootId: string; bootedAt: number; lastSeen: number }[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT boot_id, booted_at, last_seen FROM instance_boot
      WHERE user_id = ${currentUser()} AND instance = ${instance} ORDER BY booted_at`;
    return (rows as { boot_id: string; booted_at: Date; last_seen: Date }[]).map((r) => ({
      bootId: r.boot_id, bootedAt: new Date(r.booted_at).getTime(), lastSeen: new Date(r.last_seen).getTime(),
    }));
  });
}

// ---- steps (the agent's thought process) ----

/** Append steps to a run, numbered from `startSeq`. The unique (run_id, seq) index makes this
 *  idempotent: a retried write collides rather than duplicating. Returns how many landed. */
export async function appendSteps(runId: string, startSeq: number, steps: Fields[]): Promise<number> {
  if (!steps.length) return 0;
  // A step's text, tool input or tool output is a worker's own words or output (a `wrangler dev`
  // banner printed a NUL), which Postgres rejects in text/jsonb (shared/sanitize.ts).
  steps = stripNulDeep(steps);
  return withRetry(async (sql) => {
    const user = currentUser();
    const now = Date.now();
    let written = 0;
    for (const [i, step] of steps.entries()) {
      const rows = await sql`
        INSERT INTO turn_step (user_id, run_id, seq, step, at)
        VALUES (${user}, ${runId}, ${startSeq + i}, ${step}, ${now})
        ON CONFLICT (run_id, seq) DO NOTHING
        RETURNING id`;
      if (rows.length) written++;
    }
    return written;
  });
}

/** The next sequence number for a run — read once per run, then tracked in memory by the caller. */
export async function nextStepSeq(runId: string): Promise<number> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT COALESCE(MAX(seq), 0) AS max FROM turn_step WHERE run_id = ${runId}`;
    return Number(rows[0]?.max ?? 0) + 1;
  });
}

/** A run's steps, oldest first. `tail` returns only the last N; `afterSeq` only what's newer, which
 *  is how a chat stream watching a run on ANOTHER instance catches up without refetching. */
export async function steps(runId: string, opts: { tail?: number; afterSeq?: number } = {}): Promise<{ seq: number; step: Fields }[]> {
  return withRetry(async (sql) => {
    const rows = opts.afterSeq !== undefined
      ? await sql`SELECT seq, step FROM turn_step WHERE run_id = ${runId} AND seq > ${opts.afterSeq} ORDER BY seq`
      : opts.tail !== undefined
        ? await sql`SELECT seq, step FROM (
              SELECT seq, step FROM turn_step WHERE run_id = ${runId} ORDER BY seq DESC LIMIT ${opts.tail}
            ) t ORDER BY seq`
        : await sql`SELECT seq, step FROM turn_step WHERE run_id = ${runId} ORDER BY seq`;
    return (rows as { seq: number; step: Fields }[]).map((r) => ({ seq: Number(r.seq), step: r.step }));
  });
}

/** Every recorded step of several runs in ONE round trip, grouped by run. The conversation view
 *  used one query per turn; with the database on the other machine (6ms away) a 300-turn
 *  conversation took seconds to open. */
export async function stepsForRuns(runIds: string[]): Promise<Map<string, { seq: number; step: Fields }[]>> {
  const out = new Map<string, { seq: number; step: Fields }[]>();
  if (!runIds.length) return out;
  return withRetry(async (sql) => {
    const rows = await sql`SELECT run_id, seq, step FROM turn_step WHERE run_id IN ${sql(runIds)} ORDER BY run_id, seq`;
    for (const r of rows as { run_id: string; seq: number; step: Fields }[]) {
      let list = out.get(r.run_id);
      if (!list) out.set(r.run_id, (list = []));
      list.push({ seq: Number(r.seq), step: r.step });
    }
    return out;
  });
}

/** The tool results of these runs that name a handoff pack (`orca-handoff://<id>`, printed by
 *  `orca handoff create`), oldest first: the link from a turn to the pack it made (handoff.linkTurns). */
export async function handoffOutputs(runIds: string[]): Promise<{ runId: string; output: string }[]> {
  if (!runIds.length) return [];
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT run_id, step->>'output' AS output FROM turn_step
      WHERE run_id IN ${sql(runIds)} AND step->>'kind' = 'result' AND COALESCE(step->>'isError', 'false') <> 'true'
        AND step->>'output' LIKE '%orca-handoff://%'
      ORDER BY at, seq`;
    return (rows as { run_id: string; output: string }[]).map((r) => ({ runId: r.run_id, output: r.output }));
  });
}

// ---- queued messages ----
// A DISPATCHED row is not dead: a workstream turn the orchestrator started references the rows of
// its wake by id (`turn.structured.origin.messageIds`, shared/agent.ts TurnOrigin), and the chat and
// `orca read` join them to show the person's words. So dispatched rows are kept. Only undispatched
// rows are ever deleted (cancel, drop). If a prune of old rows is ever added, it must skip every row
// a turn's origin references.

export type QueuedMessage = {
  id: number; repo: string; branch: string; worktreePath: string;
  instruction: string; attachments: string[]; provider?: string; createdAt: number;
  /** The permission grant of an outside sender's message (shared/integrations.ts); absent = full. */
  grant?: Grant;
  /** Where an answer goes (`orca post --reply`): the link and thread the message came from. */
  replyTo?: ReplyTo;
  /** A workstream message the orchestrator sent: its wake's origin, for the turn it becomes. It rides
   *  in the `reply_to` JSONB under `origin` (no column of its own; a workstream's queue has no replyTo). */
  origin?: TurnOrigin;
  /** Who queued it, when the caller says (`orca send` names its agent). Also in the `reply_to` JSONB,
   *  under `sender`. Absent: read off the row by `queuedSender` (shared/rooms.ts). */
  sender?: Side;
  /** `orca send --secret <name>[=VAR]`: the NAMES of the secrets the run this message becomes gets in
   *  its env (server/secrets.ts `envFor`), never a value. In the `reply_to` JSONB under `secrets`. */
  secrets?: string[];
  /** The id of the message from the same sender this one replaced (`queueMessage`'s `replace`). In
   *  the `reply_to` JSONB under `replaces`, beside `slot`: the replaced message's place in the queue,
   *  which this one keeps: every read of the queue orders by
   *  `COALESCE((reply_to->>'slot')::bigint, id), id` (a row with no slot is its own place). */
  replaces?: number;
  /** On a replaced row only (it is marked dispatched, so no undispatched read returns it): the id of
   *  the message that replaced it. In the `reply_to` JSONB under `replacedBy`. */
  replacedBy?: number;
};

/** The `reply_to` JSONB back into the message's `replyTo` and the `origin`, `sender` and replace
 *  fields packed beside it (`slot` is only read by the queue's ORDER BY). */
const replyAndOrigin = (v: unknown): { replyTo?: ReplyTo; origin?: TurnOrigin; sender?: Side; secrets?: string[]; replaces?: number; replacedBy?: number } => {
  if (!v || typeof v !== "object") return {};
  const { origin, sender, secrets, replaces, replacedBy, slot: _slot, ...reply } = v as ReplyTo & { origin?: TurnOrigin; sender?: Side; secrets?: string[]; replaces?: number; replacedBy?: number; slot?: number };
  return {
    ...(Object.keys(reply).length ? { replyTo: reply as ReplyTo } : {}), ...(origin ? { origin } : {}), ...(sender ? { sender } : {}),
    ...(Array.isArray(secrets) && secrets.length ? { secrets: secrets.map(String) } : {}),
    ...(replaces != null ? { replaces: Number(replaces) } : {}), ...(replacedBy != null ? { replacedBy: Number(replacedBy) } : {}),
  };
};
/** One `queued_message` row as a QueuedMessage. */
const queuedRow = (r: Record<string, unknown>): QueuedMessage => ({
  id: Number(r.id), repo: String(r.repo), branch: String(r.branch), worktreePath: String(r.worktree_path),
  instruction: String(r.instruction), attachments: (r.attachments as string[]) ?? [],
  provider: (r.provider as string) ?? undefined, createdAt: Number(r.created_at),
  ...(grantOf(r.grant_scope) ? { grant: grantOf(r.grant_scope) } : {}),
  ...replyAndOrigin(r.reply_to),
});
/** Every write that must see a branch's queue as it is — a replace, a claim — holds this lock until
 *  its transaction ends, so the two never interleave and two replaces never both miss each other. */
const lockQueue = (tx: Bun.SQL, repo: string, branch: string) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended(${`queued_message:${currentUser()}:${repo}:${branch}`}, 0))`;
const grantScope = (g?: Grant) => (g && g.level !== "full" ? { ...g, key: grantKey(g) } : null);
const grantOf = (v: unknown): Grant | undefined => {
  if (!v || typeof v !== "object") return undefined;
  const { key: _key, ...g } = v as Grant & { key?: string };
  return g;
};

/** Queue an instruction typed while a run was in flight.
 *
 *  `replace` (Orca's own callers for a NON-USER sender: an agent's `orca send` / `orca address`,
 *  autofix, upkeep, a background resume): when the branch already has an undispatched message from
 *  the same sender (`queuedSender`), the new one replaces it — one message per agent in a queue. The
 *  old row is kept as a trace, marked dispatched with `replacedBy`; the new row takes its place in
 *  the queue (`slot`) and names it (`replaces`). One transaction under the queue's lock: never both
 *  or neither, and two racing sends end as one message. A person's message is never replaced and
 *  never replaces (a user may queue any number); without `replace` nothing changes. */
export async function queueMessage(input: Omit<QueuedMessage, "id" | "createdAt" | "replaces" | "replacedBy">, opts: { replace?: boolean } = {}): Promise<QueuedMessage> {
  const insert = async (tx: Bun.SQL, extra: { slot?: number; replaces?: number } = {}) => {
    const packed = { ...input.replyTo, ...(input.origin ? { origin: input.origin } : {}), ...(input.sender ? { sender: input.sender } : {}), ...(input.secrets?.length ? { secrets: input.secrets } : {}), ...extra };
    const rows = await tx`
      INSERT INTO queued_message (user_id, repo, branch, worktree_path, instruction, attachments, provider, created_at, grant_scope, reply_to)
      VALUES (${currentUser()}, ${input.repo}, ${input.branch}, ${input.worktreePath}, ${input.instruction},
              ${input.attachments}, ${input.provider ?? null}, ${Date.now()}, ${grantScope(input.grant)}, ${Object.keys(packed).length ? packed : null})
      RETURNING id, created_at`;
    return { ...input, id: Number(rows[0].id), createdAt: Number(rows[0].created_at), ...(extra.replaces != null ? { replaces: extra.replaces } : {}) };
  };
  const from = opts.replace ? queuedSender(input) : undefined;
  if (!from || from.kind === "person") return withRetry((sql) => insert(sql));
  return withRetry((sql) => sql.begin(async (tx: Bun.SQL) => {
    await lockQueue(tx, input.repo, input.branch);
    const rows = await tx`
      SELECT id, repo, branch, worktree_path, instruction, attachments, provider, created_at, grant_scope, reply_to,
             COALESCE((reply_to->>'slot')::bigint, id) AS slot
      FROM queued_message
      WHERE user_id = ${currentUser()} AND repo = ${input.repo} AND branch = ${input.branch} AND dispatched_at IS NULL
      ORDER BY COALESCE((reply_to->>'slot')::bigint, id), id` as Record<string, unknown>[];
    // The newest of the sender's own: the only one, unless rows from before this rule hold several.
    const old = rows.filter((r) => sameSide(queuedSender(queuedRow(r)), from)).at(-1);
    if (!old) return insert(tx);
    const made = await insert(tx, { slot: Number(old.slot), replaces: Number(old.id) });
    await tx`
      UPDATE queued_message SET dispatched_at = ${Date.now()}, reply_to = COALESCE(reply_to, '{}'::jsonb) || ${{ replacedBy: made.id }}::jsonb
      WHERE id = ${Number(old.id)} AND user_id = ${currentUser()}`;
    return made;
  }));
}

/** Undispatched messages for a branch, oldest first — shown in the chat so a queued instruction is
 *  visible rather than silently pending. */
export async function queuedMessages(repo: string, branch: string): Promise<QueuedMessage[]> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT id, repo, branch, worktree_path, instruction, attachments, provider, created_at, grant_scope, reply_to
      FROM queued_message
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND branch = ${branch} AND dispatched_at IS NULL
      ORDER BY COALESCE((reply_to->>'slot')::bigint, id), id`;
    return (rows as Record<string, unknown>[]).map(queuedRow);
  });
}

/** Undispatched messages per branch for a whole repo, in ONE query — the agents poll attaches the
 *  count to every row, so the board can flag a message held behind a run that isn't coming. */
export async function queuedCounts(repo: string): Promise<Map<string, number>> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT branch, count(*)::int AS n FROM queued_message
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND dispatched_at IS NULL
      GROUP BY branch`;
    return new Map((rows as { branch: string; n: number }[]).map((r) => [r.branch, Number(r.n)]));
  });
}

/** Claim the next queued message for a branch, marking it dispatched in the same statement so two
 *  instances (or a restart racing itself) cannot send it twice. */
export async function claimQueuedMessage(repo: string, branch: string, onlyGrant?: string): Promise<QueuedMessage | undefined> {
  return withRetry((sql) => sql.begin(async (tx: Bun.SQL) => {
    // The queue's lock: a replace (queueMessage) either finished before this claim or starts after it,
    // so a claim never takes a row a replace is about to retire, nor skips past it to a later one.
    await lockQueue(tx, repo, branch);
    // `onlyGrant` (a grantKey) claims only messages of that grant: one wake never mixes an outside
    // sender's message with yours, so the wake's grant is exact (shared/integrations.ts §3.7).
    const rows = await tx`
      UPDATE queued_message SET dispatched_at = ${Date.now()}
      WHERE id = (
        SELECT id FROM queued_message
        WHERE user_id = ${currentUser()} AND repo = ${repo} AND branch = ${branch} AND dispatched_at IS NULL
          AND (${onlyGrant ?? null}::text IS NULL OR COALESCE(grant_scope->>'key', 'full') = ${onlyGrant ?? null}::text)
        ORDER BY COALESCE((reply_to->>'slot')::bigint, id), id LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, repo, branch, worktree_path, instruction, attachments, provider, created_at, grant_scope, reply_to`;
    const r = rows[0] as Record<string, unknown> | undefined;
    return r && queuedRow(r);
  }));
}

/** The `queued_message` rows a turn's origin references, by id (dispatched or not), for the join
 *  that shows their words (server/origin.ts). A missing id is simply not returned. */
export async function originRows(ids: number[]): Promise<{ id: number; instruction: string; createdAt: number }[]> {
  if (!ids.length) return [];
  return withRetry(async (sql) => {
    const rows = await sql`SELECT id, instruction, created_at FROM queued_message WHERE user_id = ${currentUser()} AND id IN ${sql(ids)}`;
    return (rows as Record<string, unknown>[]).map((r) => ({ id: Number(r.id), instruction: String(r.instruction), createdAt: Number(r.created_at) }));
  });
}

/** Put a claimed message back on the queue: its launch failed, so it was never sent. Without this
 *  a failed dispatch left it claimed, and the message was lost. */
export async function releaseQueuedMessage(id: number): Promise<void> {
  return withRetry(async (sql) => {
    await sql`UPDATE queued_message SET dispatched_at = NULL WHERE id = ${id} AND user_id = ${currentUser()}`;
  });
}

/** Drop a queued message before it is sent (the user changed their mind). Undispatched only: a
 *  dispatched row may be referenced by a turn's origin and must stay (see "queued messages" above).
 *  True when it deleted the row; false when there was none or a dispatch claimed it first. */
export async function cancelQueuedMessage(id: number): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`DELETE FROM queued_message WHERE id = ${id} AND user_id = ${currentUser()} AND dispatched_at IS NULL RETURNING id`;
    return rows.length > 0;
  });
}

/** One queued message by id, dispatched or not (`dispatchedAt`), for `orca queue cancel` to say why
 *  it refuses. Undefined when there is no such row. */
export async function queuedMessageById(id: number): Promise<(QueuedMessage & { dispatchedAt?: number }) | undefined> {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT id, repo, branch, worktree_path, instruction, attachments, provider, created_at, dispatched_at, grant_scope, reply_to
      FROM queued_message WHERE id = ${id} AND user_id = ${currentUser()}`;
    const r = rows[0] as Record<string, unknown> | undefined;
    return r && {
      id: Number(r.id), repo: String(r.repo), branch: String(r.branch), worktreePath: String(r.worktree_path),
      instruction: String(r.instruction), attachments: (r.attachments as string[]) ?? [],
      provider: (r.provider as string) ?? undefined, createdAt: Number(r.created_at),
      ...(r.dispatched_at != null ? { dispatchedAt: Number(r.dispatched_at) } : {}),
      ...(grantOf(r.grant_scope) ? { grant: grantOf(r.grant_scope) } : {}),
      ...replyAndOrigin(r.reply_to),
    };
  });
}

/** (Undispatched only: dispatched rows are referenced by turns' origins and must not be pruned.)
 *  Drop every undispatched message for a branch — so archiving a cancelled workstream can't be
 *  resurrected by a message that was queued behind its running agent. */
export async function dropQueuedMessages(repo: string, branch: string): Promise<void> {
  return withRetry(async (sql) => {
    await sql`
      DELETE FROM queued_message
      WHERE user_id = ${currentUser()} AND repo = ${repo} AND branch = ${branch} AND dispatched_at IS NULL`;
  });
}

// ---- notifications (the notification centre) ----

/** How long a notification row is kept. */
export const NOTIFICATION_RETENTION_MS = 30 * 24 * 3_600_000;

type NotificationRow = {
  id: string; instance: string; repo: string; branch: string | null; kind: Notification["kind"]; title: string; body: string;
  link: Notification["link"] | null; created_at: string; read_at: string | null;
};
const toNotification = (r: NotificationRow): Notification => ({
  id: Number(r.id), instance: r.instance, repo: r.repo, ...(r.branch ? { branch: r.branch } : {}), kind: r.kind, title: r.title, body: r.body,
  ...(r.link ? { link: r.link } : {}), createdAt: Number(r.created_at),
  ...(r.read_at ? { readAt: Number(r.read_at) } : {}),
});

/** Record one event, once: a second insert with the same `key` is a no-op and returns undefined, so
 *  the caller knows not to push it. The same statement prunes this user's rows past retention —
 *  cheap on the (user, created_at) index, and it needs no second timer. `at` is injectable for tests. */
export async function addNotification(input: NotificationInput, at = Date.now()): Promise<Notification | undefined> {
  const sql = await open();
  const user = currentUser();
  const rows = await sql`
    INSERT INTO notification (user_id, key, instance, repo, branch, kind, title, body, link, created_at)
    VALUES (${user}, ${input.key}, ${instanceName()}, ${input.repo}, ${input.branch ?? null}, ${input.kind}, ${input.title}, ${input.body}, ${input.link ?? null}, ${at})
    ON CONFLICT (user_id, key) DO NOTHING
    RETURNING id, instance, repo, branch, kind, title, body, link, created_at, read_at`;
  await sql`DELETE FROM notification WHERE user_id = ${user} AND created_at < ${at - NOTIFICATION_RETENTION_MS}`;
  const row = (rows as NotificationRow[])[0];
  return row ? toNotification(row) : undefined;
}

/** The centre's rows, read and unread, newest first. Nothing is deleted by you (`dismissed_at` is
 *  from when the centre had Clear: such a row is also read, so it shows under All like any other). `since` (ms) is the catch-up cursor after a dropped
 *  stream — rows created after it, read or not. */
export async function notifications(opts: { since?: number; limit?: number } = {}): Promise<Notification[]> {
  const sql = await open();
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const rows = await sql`
    SELECT id, instance, repo, branch, kind, title, body, link, created_at, read_at FROM notification
    WHERE user_id = ${currentUser()} AND created_at > ${opts.since ?? 0}
    ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
  return (rows as NotificationRow[]).map(toNotification);
}

/** Mark read: the given ids, or every unread one. Returns how many changed. */
export async function markNotificationsRead(ids: number[] | "all", at = Date.now()): Promise<number> {
  const sql = await open();
  const user = currentUser();
  const rows = ids === "all"
    ? await sql`UPDATE notification SET read_at = ${at} WHERE user_id = ${user} AND read_at IS NULL RETURNING id`
    : ids.length ? await sql`UPDATE notification SET read_at = ${at} WHERE user_id = ${user} AND read_at IS NULL AND id IN ${sql(ids)} RETURNING id` : [];
  return rows.length;
}

// ── Attachments (server/attachments.ts owns the reference format and the per-host cache) ──────────

export const ATTACHMENT_RETENTION_MS = 30 * 24 * 3_600_000;

export type AttachmentInput = { id: string; filename: string; mimeType: string; bytes: Uint8Array };

/** Store one uploaded file; prunes this user's attachments past 30 days, like notifications. */
export async function addAttachment(input: AttachmentInput, at = Date.now()): Promise<void> {
  return withRetry(async (sql) => {
    const user = currentUser();
    await sql`
      INSERT INTO attachment (id, user_id, filename, mime_type, size, bytes, created_at)
      VALUES (${input.id}, ${user}, ${input.filename}, ${input.mimeType}, ${input.bytes.byteLength}, ${input.bytes}, ${at})
      ON CONFLICT (id) DO NOTHING`;
    await sql`DELETE FROM attachment WHERE user_id = ${user} AND created_at < ${at - ATTACHMENT_RETENTION_MS}`;
  });
}

/** One attachment's bytes, or undefined once pruned (or never stored). */
export async function attachment(id: string): Promise<{ filename: string; mimeType: string; bytes: Uint8Array } | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT filename, mime_type, bytes FROM attachment WHERE user_id = ${currentUser()} AND id = ${id}`;
    const r = (rows as { filename: string; mime_type: string; bytes: Uint8Array }[])[0];
    return r ? { filename: r.filename, mimeType: r.mime_type, bytes: new Uint8Array(r.bytes) } : undefined;
  });
}

// ---- handoff packs (server/handoff.ts) ----
export type HandoffFile = { name: string; kind: "file" | "chat" | "attachment"; attachmentId: string; size: number; mimeType: string };
export type HandoffRow = {
  id: string; direction: "out" | "in"; title: string; message: string; target: string; source: string;
  files: HandoffFile[]; createdAt: number; sentAt?: number; sentTo?: string;
  /** Incoming only: when the user first opened the Handoffs page after it arrived. */
  seenAt?: number;
};

const toHandoff = (r: Record<string, unknown>): HandoffRow => ({
  id: String(r.id), direction: r.direction === "in" ? "in" : "out", title: String(r.title), message: String(r.message),
  target: String(r.target), source: String(r.source), files: (typeof r.files === "string" ? JSON.parse(r.files) : r.files) as HandoffFile[] ?? [],
  createdAt: Number(r.created_at), sentAt: r.sent_at === null ? undefined : Number(r.sent_at), sentTo: (r.sent_to as string | null) ?? undefined,
  ...(r.seen_at === null || r.seen_at === undefined ? {} : { seenAt: Number(r.seen_at) }),
});

/** Insert a pack. False when a row with this id and direction exists (an import sent twice). */
export async function addHandoff(h: HandoffRow): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`
      INSERT INTO handoff (user_id, id, direction, title, message, target, source, files, created_at, sent_at, sent_to)
      VALUES (${currentUser()}, ${h.id}, ${h.direction}, ${h.title}, ${h.message}, ${h.target}, ${h.source}, ${JSON.stringify(h.files)}::jsonb, ${h.createdAt}, ${h.sentAt ?? null}, ${h.sentTo ?? null})
      ON CONFLICT DO NOTHING RETURNING id`;
    return (rows as unknown[]).length > 0;
  });
}

/** Every pack, newest first. */
export async function handoffs(limit = 100): Promise<HandoffRow[]> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM handoff WHERE user_id = ${currentUser()} ORDER BY created_at DESC LIMIT ${limit}`;
    return (rows as Record<string, unknown>[]).map(toHandoff);
  });
}

export async function handoff(id: string, direction: "out" | "in" = "out"): Promise<HandoffRow | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM handoff WHERE user_id = ${currentUser()} AND direction = ${direction} AND id = ${id}`;
    const r = (rows as Record<string, unknown>[])[0];
    return r ? toHandoff(r) : undefined;
  });
}

export async function markHandoffSent(id: string, to: string, at = Date.now()): Promise<void> {
  return withRetry(async (sql) => {
    await sql`UPDATE handoff SET sent_at = ${at}, sent_to = ${to} WHERE user_id = ${currentUser()} AND direction = 'out' AND id = ${id}`;
  });
}

/** What the Handoffs nav badge counts: outgoing packs made here and not sent yet. These are the
 *  only packs that wait for the user's own approval; a received pack needs no action from them
 *  beyond reading it, so it does not count. */
export async function handoffBadge(): Promise<{ unsent: number }> {
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT count(*) FILTER (WHERE direction = 'out' AND sent_at IS NULL) AS unsent
      FROM handoff WHERE user_id = ${currentUser()}`;
    const r = (rows as { unsent: string | number }[])[0];
    return { unsent: Number(r?.unsent ?? 0) };
  });
}

/** The user opened the Handoffs page: every incoming pack is seen. This no longer feeds the nav
 *  badge (`handoffBadge`); it still drives the "new" tag on a received pack's row. */
export async function markHandoffsSeen(at = Date.now()): Promise<void> {
  return withRetry(async (sql) => {
    await sql`UPDATE handoff SET seen_at = ${at} WHERE user_id = ${currentUser()} AND direction = 'in' AND seen_at IS NULL`;
  });
}

export async function deleteHandoff(id: string): Promise<void> {
  return withRetry(async (sql) => {
    await sql`DELETE FROM handoff WHERE user_id = ${currentUser()} AND direction = 'out' AND id = ${id}`;
  });
}

// ---- forms (`orca ask-form`, server/forms.ts) ----

export type FormRow = {
  id: string; title: string; intro?: string; scope?: string; fields: unknown[];
  state: "open" | "submitted" | "cancelled"; answers?: Record<string, unknown>; createdAt: number; answeredAt?: number;
};

const jsonCol = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const toForm = (r: Record<string, unknown>): FormRow => ({
  id: String(r.id), title: String(r.title), ...(r.intro ? { intro: String(r.intro) } : {}), ...(r.scope ? { scope: String(r.scope) } : {}),
  fields: jsonCol<unknown[]>(r.fields) ?? [], state: (r.state as FormRow["state"]) ?? "open",
  ...(r.answers === null || r.answers === undefined ? {} : { answers: jsonCol<Record<string, unknown>>(r.answers) }),
  createdAt: Number(r.created_at), ...(r.answered_at === null || r.answered_at === undefined ? {} : { answeredAt: Number(r.answered_at) }),
});

export async function addForm(f: Omit<FormRow, "state" | "answers" | "answeredAt">): Promise<void> {
  return withRetry(async (sql) => {
    await sql`
      INSERT INTO form (user_id, id, title, intro, scope, fields, created_at)
      VALUES (${currentUser()}, ${f.id}, ${f.title}, ${f.intro ?? null}, ${f.scope ?? null}, ${JSON.stringify(f.fields)}::jsonb, ${f.createdAt})`;
  });
}

export async function form(id: string): Promise<FormRow | undefined> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM form WHERE user_id = ${currentUser()} AND id = ${id}`;
    const r = (rows as Record<string, unknown>[])[0];
    return r ? toForm(r) : undefined;
  });
}

/** Close an OPEN form as submitted or cancelled. False when it was not open (a double submit). */
export async function closeForm(id: string, state: "submitted" | "cancelled", answers: Record<string, unknown> | null, at = Date.now()): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`
      UPDATE form SET state = ${state}, answers = ${answers === null ? null : JSON.stringify(answers)}::jsonb, answered_at = ${at}
      WHERE user_id = ${currentUser()} AND id = ${id} AND state = 'open' RETURNING id`;
    return (rows as unknown[]).length > 0;
  });
}

/** The tool results of these runs that hold an `orca secret show` token (`orca-secret://…`). */
export async function secretShowOutputs(runIds: string[]): Promise<{ runId: string; output: string }[]> {
  if (!runIds.length) return [];
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT run_id, step->>'output' AS output FROM turn_step
      WHERE run_id IN ${sql(runIds)} AND step->>'kind' = 'result' AND COALESCE(step->>'isError', 'false') <> 'true'
        AND step->>'output' LIKE '%orca-secret://%'
      ORDER BY at, seq`;
    return (rows as { run_id: string; output: string }[]).map((r) => ({ runId: r.run_id, output: r.output }));
  });
}

/** The tool results of these runs that name a form (`orca-form://<id>`, the line `orca ask-form` prints). */
export async function formOutputs(runIds: string[]): Promise<{ runId: string; output: string }[]> {
  if (!runIds.length) return [];
  return withRetry(async (sql) => {
    const rows = await sql`
      SELECT run_id, step->>'output' AS output FROM turn_step
      WHERE run_id IN ${sql(runIds)} AND step->>'kind' = 'result' AND COALESCE(step->>'isError', 'false') <> 'true'
        AND step->>'output' LIKE '%orca-form://%'
      ORDER BY at, seq`;
    return (rows as { run_id: string; output: string }[]).map((r) => ({ runId: r.run_id, output: r.output }));
  });
}

// ---- the secret store (server/secrets.ts) ----
// Only ciphertext is stored here. `secrets()` never selects it; `secretCiphers()` is for the store's
// own decrypt (a use, the scrub's cache) and never leaves the bridge.

export type SecretRow = { scope: string; name: string; source?: string; keyId: string; createdAt: number; updatedAt: number; lastUsedAt?: number; public: boolean };
export type SecretUse = { scope: string; name: string; action: string; command?: string; who: string; at: number };

const toSecret = (r: Record<string, unknown>): SecretRow => ({
  scope: String(r.scope), name: String(r.name), ...(r.source ? { source: String(r.source) } : {}), keyId: String(r.key_id),
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  ...(r.last_used_at === null || r.last_used_at === undefined ? {} : { lastUsedAt: Number(r.last_used_at) }),
  public: r.public === true,
});

/** Store or replace a secret. `created`: it was new. `public` left out keeps a replaced secret's flag
 *  (a new one is private); the answer says the flag it has now. */
export async function putSecret(s: { scope: string; name: string; ciphertext: string; keyId: string; source?: string; public?: boolean }, at = Date.now()): Promise<{ created: boolean; public: boolean }> {
  return withRetry(async (sql) => {
    const rows = await sql`
      INSERT INTO secret (user_id, scope, name, ciphertext, key_id, source, created_at, updated_at, public)
      VALUES (${currentUser()}, ${s.scope}, ${s.name}, ${s.ciphertext}, ${s.keyId}, ${s.source ?? null}, ${at}, ${at}, ${s.public ?? false})
      ON CONFLICT (user_id, scope, name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, key_id = EXCLUDED.key_id, source = EXCLUDED.source, updated_at = EXCLUDED.updated_at,
        public = COALESCE(${s.public ?? null}::boolean, secret.public)
      RETURNING (xmax = 0) AS inserted, public`;
    const r = (rows as { inserted?: boolean; public?: boolean }[])[0];
    return { created: Boolean(r?.inserted), public: r?.public === true };
  });
}

/** Mark a secret public or private. False when there is no such secret. */
export async function setSecretPublic(scope: string, name: string, pub: boolean, at = Date.now()): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`UPDATE secret SET public = ${pub}, updated_at = ${at} WHERE user_id = ${currentUser()} AND scope = ${scope} AND name = ${name} RETURNING name`;
    return (rows as unknown[]).length > 0;
  });
}

/** Every secret's name, scope and dates — never its value. */
export async function secrets(): Promise<SecretRow[]> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT scope, name, source, key_id, created_at, updated_at, last_used_at, public FROM secret WHERE user_id = ${currentUser()} ORDER BY scope, name`;
    return (rows as Record<string, unknown>[]).map(toSecret);
  });
}

/** Every secret with its ciphertext: for the store's decrypt only. */
export async function secretCiphers(): Promise<(SecretRow & { ciphertext: string })[]> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM secret WHERE user_id = ${currentUser()} ORDER BY scope, name`;
    return (rows as Record<string, unknown>[]).map((r) => ({ ...toSecret(r), ciphertext: String(r.ciphertext) }));
  });
}

export async function deleteSecret(scope: string, name: string): Promise<boolean> {
  return withRetry(async (sql) => {
    const rows = await sql`DELETE FROM secret WHERE user_id = ${currentUser()} AND scope = ${scope} AND name = ${name} RETURNING name`;
    return (rows as unknown[]).length > 0;
  });
}

/** One audit row, and the secret's `last_used_at` for a use. */
export async function addSecretUse(u: SecretUse): Promise<void> {
  return withRetry(async (sql) => {
    await sql`INSERT INTO secret_use (user_id, scope, name, action, command, who, at) VALUES (${currentUser()}, ${u.scope}, ${u.name}, ${u.action}, ${u.command ?? null}, ${u.who}, ${u.at})`;
    if (u.action === "pipe" || u.action === "env" || u.action === "worker") await sql`UPDATE secret SET last_used_at = ${u.at} WHERE user_id = ${currentUser()} AND scope = ${u.scope} AND name = ${u.name}`;
  });
}

/** The audit, newest first. */
export async function secretUses(limit = 100): Promise<SecretUse[]> {
  return withRetry(async (sql) => {
    const rows = await sql`SELECT * FROM secret_use WHERE user_id = ${currentUser()} ORDER BY at DESC, id DESC LIMIT ${limit}`;
    return (rows as Record<string, unknown>[]).map((r) => ({ scope: String(r.scope), name: String(r.name), action: String(r.action), ...(r.command ? { command: String(r.command) } : {}), who: String(r.who), at: Number(r.at) }));
  });
}
