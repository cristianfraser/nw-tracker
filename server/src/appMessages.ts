import { chileDayOfSqliteUtc, sqliteUtcText } from "./sqliteUtc.js";
import type {
  AppMessageDto,
  AppMessageKind,
  AppMessagesAttentionResponse,
  AppMessagesJobFilter,
  AppMessagesKindFilter,
} from "nw-tracker-contracts/dto/sync";
import { acknowledgeConditionFacts, acknowledgedConditions, conditionFactsAcknowledged, forgetConditionFacts, storeConditionFacts } from "./conditionFacts.js";
import { db, dbInTransaction } from "./db.js";
import { conditionKeyPushes, pushChannel, pushNotificationForCondition } from "./pushNotify.js";

export type { AppMessageKind } from "nw-tracker-contracts/dto/sync";
export type AppMessageRow = AppMessageDto;

/**
 * The queue job whose work is running now ({@link withAppMessageJob}), or null. A synchronous scope
 * (a plain variable set for the length of one synchronous call), not an AsyncLocalStorage: a timer
 * or promise started inside the scope (a cache warm, a queue tick) must not inherit the job.
 */
let scopeJobId: number | null = null;

/**
 * Runs `fn` with `jobId` as the job every message written inside it is attached to (unless the
 * writer names its own). The ingest routes open it around a document's or task's apply when the
 * request names the job of the run that sent it (`INGEST_JOB_HEADER`), so the findings written many
 * calls deep — a statement import log, lines removed with what was filed — land on that job.
 * `fn` must be synchronous: a returned promise throws (its continuation would run outside the scope).
 */
export function withAppMessageJob<T>(jobId: number | null, fn: () => T): T {
  const outer = scopeJobId;
  scopeJobId = jobId;
  try {
    const result = fn();
    if (result instanceof Promise) throw new Error("withAppMessageJob: the scope is synchronous; fn returned a promise");
    return result;
  } finally {
    scopeJobId = outer;
  }
}

/** The job of the open {@link withAppMessageJob} scope, or null outside one. */
export function currentAppMessageJobId(): number | null {
  return scopeJobId;
}

export type InsertAppMessageOptions = {
  /** Write nothing (returns null). */
  dryRun?: boolean;
  /**
   * The condition a notification reports, when it can end: the message stays open until the code
   * that sees the condition end calls {@link resolveAppMessages} with the same key. One-shot
   * findings pass none, and a `log` never carries one (it would stay open forever: only
   * notifications are resolved) — {@link insertAppMessage} throws.
   */
  conditionKey?: string | null;
  /**
   * The queue job that caused the message (`jobs.id`): the Activity page lists it under that
   * job. Absent = the open {@link withAppMessageJob} scope's job (null outside one); null = none.
   */
  jobId?: number | null;
  /** Written already read: listed, with no unread badge and no push. */
  read?: boolean;
  /** False keeps a key on the push allowlist off the phone this once; it is unread all the same. */
  push?: boolean;
};

/**
 * Writes one message and returns its id (null for a dry run). A condition has one open notification (its key
 * is its identity, `idx_app_messages_open_condition`): raised again while it is open, that row takes the new
 * text and job and is unread again, and what it said before is kept as a log on its own job.
 */
export function insertAppMessage(
  kind: AppMessageKind,
  title: string,
  body: string,
  options: InsertAppMessageOptions = {}
): number | null {
  if (kind === "log" && options.conditionKey != null) {
    throw new Error(`insertAppMessage: a log carries no condition key («${title}», key ${options.conditionKey})`);
  }
  if (options.dryRun) return null;
  const jobId = options.jobId === undefined ? scopeJobId : options.jobId;
  const open = kind === "notification" && options.conditionKey != null ? openMessageOf(options.conditionKey) : undefined;
  const id = open != null ? raiseAgain(open, { title, body, jobId, read: options.read === true }) : insertMessageRow(kind, title, body, options.conditionKey ?? null, jobId, options.read === true);
  if (kind === "notification" && options.conditionKey != null && !options.read && options.push !== false) pushAfterCommit(id, title, options.conditionKey);
  return id;
}

function insertMessageRow(kind: AppMessageKind, title: string, body: string, conditionKey: string | null, jobId: number | null, read: boolean): number {
  const r = db
    .prepare(
      `INSERT INTO app_messages (kind, title, body, condition_key, job_id, read_at)
       VALUES (?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') END)`
    )
    .run(kind, title, body, conditionKey, jobId, read ? 1 : 0);
  return Number(r.lastInsertRowid);
}

type OpenMessage = { id: number; title: string; body: string; job_id: number | null };

/** The one open notification of a condition. */
function openMessageOf(conditionKey: string): OpenMessage | undefined {
  return db
    .prepare(`SELECT id, title, body, job_id FROM app_messages WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL`)
    .get(conditionKey) as OpenMessage | undefined;
}

function raiseAgain(open: OpenMessage, now: { title: string; body: string; jobId: number | null; read: boolean }): number {
  db.transaction(() => {
    if (open.title !== now.title || open.body !== now.body || open.job_id !== now.jobId) {
      db.prepare(`INSERT INTO app_messages (kind, title, body, job_id, created_at) SELECT 'log', title, body, job_id, created_at FROM app_messages WHERE id = ?`).run(open.id);
    }
    db.prepare(
      `UPDATE app_messages SET title = ?, body = ?, job_id = ?, raised_count = raised_count + 1, first_raised_at = COALESCE(first_raised_at, created_at),
         created_at = datetime('now'), read_at = CASE WHEN ? = 1 THEN COALESCE(read_at, datetime('now')) END
       WHERE id = ?`
    ).run(now.title, now.body, now.jobId, now.read ? 1 : 0, open.id);
  })();
  return open.id;
}

/**
 * A critical condition also pushes its title to the phone (pushNotify.ts: allowlist, storm cap;
 * off without NTFY_TOPIC, on the demo and under Vitest). Inside a transaction the push waits for
 * the next turn and goes only if the row is still there (a rollback took it back). Never throws.
 */
function pushAfterCommit(id: number, title: string, conditionKey: string): void {
  try {
    if (!conditionKeyPushes(conditionKey) || pushChannel() == null) return;
    if (!dbInTransaction()) {
      void pushNotificationForCondition(title, conditionKey);
      return;
    }
    setImmediate(() => {
      try {
        if (db.prepare(`SELECT 1 FROM app_messages WHERE id = ?`).get(id) != null) void pushNotificationForCondition(title, conditionKey);
      } catch (e) {
        console.error(`[push] push skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  } catch (e) {
    console.error(`[push] push skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Ends a condition: stamps `resolved_at` on its open notifications. Returns how many it resolved. */
export function resolveAppMessages(conditionKey: string, dryRun = false): number {
  if (dryRun) return 0;
  forgetConditionFacts(conditionKey);
  return db
    .prepare(
      `UPDATE app_messages SET resolved_at = datetime('now'), resolved_by = 'check'
       WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL`
    )
    .run(conditionKey).changes;
}

/**
 * Ends a condition by hand (`POST /api/messages/resolve`: the user knows): stamps `resolved_at` on
 * its open notifications and marks them read. Returns how many it resolved (0 = none was open).
 * Where the reporting code re-notifies while the condition holds (a failed backup, the scheduler's
 * `next`, the late-document check failing, a failed run), it is raised again on its next occurrence;
 * a failing sync source (one notification per streak) and a late document (one per column and
 * month) stay quiet until a new streak or another month. One whose raiser states its facts comes
 * back only when one is added (`conditionFacts.ts`).
 */
export function resolveAppMessagesByHand(conditionKey: string): number {
  const resolved = db
    .prepare(
      `UPDATE app_messages SET resolved_at = datetime('now'), resolved_by = 'hand', read_at = COALESCE(read_at, datetime('now'))
       WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL`
    )
    .run(conditionKey).changes;
  if (resolved > 0) acknowledgeConditionFacts(conditionKey);
  return resolved;
}

/** Whether the condition has an open (unresolved) notification. */
export function hasOpenAppMessage(conditionKey: string): boolean {
  return openMessageOf(conditionKey) != null;
}

/** Whether a person ended the condition («I know») and nothing has raised it since. */
export function conditionEndedByHand(conditionKey: string): boolean {
  const last = db.prepare(`SELECT resolved_by FROM app_messages WHERE kind = 'notification' AND condition_key = ? ORDER BY id DESC LIMIT 1`).get(conditionKey) as { resolved_by: string | null } | undefined;
  return last?.resolved_by === "hand";
}

/**
 * Raises a condition once: writes its notification only while none of its key is open. While one is,
 * its text is brought up to date where the raiser states other facts now. That is the same notification
 * (its id, date, read mark and job stay, nothing is pushed): the triage knows an episode by its id.
 * Returns whether it wrote a new one (false for a dry run). With `facts` (what the condition is made
 * of, item by item), one a person closed is not raised again while it holds nothing they did not see.
 */
export function raiseConditionOnce(
  conditionKey: string,
  title: string,
  body: string,
  { facts, factsPartial = false, ...options }: Omit<InsertAppMessageOptions, "conditionKey"> & { facts?: readonly string[]; factsPartial?: boolean } = {}
): boolean {
  if (options.dryRun) return false;
  const open = openMessageOf(conditionKey);
  if (open) {
    if (open.title !== title || open.body !== body) db.prepare(`UPDATE app_messages SET title = ?, body = ? WHERE id = ?`).run(title, body, open.id);
    if (facts) storeConditionFacts(conditionKey, title, facts, factsPartial);
    return false;
  }
  if (facts) {
    if (conditionFactsAcknowledged(conditionKey, facts, factsPartial)) return false;
    storeConditionFacts(conditionKey, title, facts, factsPartial);
  }
  insertAppMessage("notification", title, body, { ...options, conditionKey });
  return true;
}

/**
 * {@link raiseConditionOnce} for a reporter that must not throw (a scheduler kernel, a catch block
 * reporting another failure): a failed write goes to stderr, naming `where`. Returns whether the
 * condition stands raised (written now or already open; false when the write failed or a dry run).
 */
export function raiseConditionOnceLogged(
  where: string,
  conditionKey: string,
  title: string,
  body: string,
  options: Omit<InsertAppMessageOptions, "conditionKey"> = {}
): boolean {
  if (options.dryRun) return false;
  try {
    raiseConditionOnce(conditionKey, title, body, options);
    return true;
  } catch (e) {
    console.error(`${where} — could not raise ${conditionKey}: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** {@link resolveAppMessages} for a reporter that must not throw; returns whether the write went through. */
export function resolveAppMessagesLogged(where: string, conditionKey: string, dryRun = false): boolean {
  try {
    resolveAppMessages(conditionKey, dryRun);
    return true;
  } catch (e) {
    console.error(`${where} — could not resolve ${conditionKey}: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** The open conditions whose key starts with `prefix`. */
export function openAppMessageKeys(prefix: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT condition_key AS key FROM app_messages
       WHERE kind = 'notification' AND resolved_at IS NULL AND substr(condition_key, 1, length(?)) = ?`
    )
    .all(prefix, prefix) as { key: string }[];
  return rows.map((r) => r.key);
}

const APP_MESSAGE_COLUMNS = `id, kind, created_at, read_at, title, body, condition_key, resolved_at, job_id`;

/**
 * The newest `limit` messages of `kind`, newest first. `any` = the newest `limit` of EACH kind,
 * merged: the frequent logs (a sync log every few minutes) never push a notification off the list.
 * `job`: `any` lists every message; `none` leaves out the ones attached to a job (the Activity page
 * lists those under their job).
 */
export function listAppMessages(kind: AppMessagesKindFilter, limit = 200, job: AppMessagesJobFilter = "any"): AppMessageRow[] {
  const ofKind = (k: AppMessageKind): AppMessageRow[] =>
    db
      .prepare(
        `SELECT ${APP_MESSAGE_COLUMNS} FROM app_messages
         WHERE kind = ?${job === "none" ? " AND job_id IS NULL" : ""} ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(k, limit) as AppMessageRow[];
  if (kind !== "any") return ofKind(kind);
  return [...ofKind("notification"), ...ofKind("log")].sort(
    (a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id)
  );
}

/** Newest first by the Chile day a finding was raised; those of one day by what they say, since one run raises many and in no order that means anything. */
function newestDayFirst(a: AppMessageRow, b: AppMessageRow): number {
  return (
    chileDayOfSqliteUtc(b.created_at).localeCompare(chileDayOfSqliteUtc(a.created_at)) ||
    a.title.localeCompare(b.title) ||
    a.body.localeCompare(b.body) ||
    b.id - a.id
  );
}

/**
 * What needs the user's attention (`GET /api/messages/attention`), newest day first in each block:
 * each condition still open (how often it was raised and since when), read or not; every unread one-shot finding; whether any of them is unread;
 * and, apart, what a person closed and is still true.
 */
export function appMessagesAttention(): AppMessagesAttentionResponse {
  const openRows = db
    .prepare(
      `SELECT ${APP_MESSAGE_COLUMNS}, raised_count AS open_count, COALESCE(first_raised_at, created_at) AS since
       FROM app_messages
       WHERE kind = 'notification' AND condition_key IS NOT NULL AND resolved_at IS NULL`
    )
    .all() as (AppMessageRow & { open_count: number; since: string })[];
  const open = openRows.sort(newestDayFirst).map(({ open_count, since, ...message }) => ({ message, open_count, since, finding: null, triageable: false, triage: null }));
  const unread = db
    .prepare(
      `SELECT ${APP_MESSAGE_COLUMNS} FROM app_messages
       WHERE kind = 'notification' AND condition_key IS NULL AND read_at IS NULL`
    )
    .all() as AppMessageRow[];
  unread.sort(newestDayFirst);
  return { open, unread, has_unread: unreadNotificationCount() > 0, acknowledged: acknowledgedConditions() };
}

/** The messages of each of `jobIds`, oldest first, in one query. A job without messages maps to []. */
export function appMessagesByJob(jobIds: readonly number[]): Map<number, AppMessageRow[]> {
  const out = new Map<number, AppMessageRow[]>(jobIds.map((id) => [id, []]));
  if (jobIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT ${APP_MESSAGE_COLUMNS} FROM app_messages
       WHERE job_id IN (${jobIds.map(() => "?").join(",")}) ORDER BY created_at, id`
    )
    .all(...jobIds) as (AppMessageRow & { job_id: number })[];
  for (const r of rows) out.get(r.job_id)!.push(r);
  return out;
}

/** Notifications that are unread and still open: a resolved one no longer badges. */
export function unreadNotificationCount(): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM app_messages
       WHERE kind = 'notification' AND read_at IS NULL AND resolved_at IS NULL`
    )
    .get() as { c: number };
  return row.c ?? 0;
}

/**
 * Mark one notification read (the Activity page's «mark read» on a one-shot notice). 1 when it was
 * unread, 0 when already read; null when no notification has that id (a `log` has no read state).
 * A condition's notification stays listed until it is resolved: reading it only clears the badge.
 */
export function markNotificationRead(id: number): number | null {
  const row = db.prepare(`SELECT read_at FROM app_messages WHERE id = ? AND kind = 'notification'`).get(id) as
    | { read_at: string | null }
    | undefined;
  if (!row) return null;
  if (row.read_at != null) return 0;
  return db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE id = ? AND read_at IS NULL`).run(id).changes;
}

/** Marks the condition's open notification read: its raiser found that what needed attention in it is over, though the condition stands. Never the other way. */
export function markConditionRead(conditionKey: string): void {
  db.prepare(
    `UPDATE app_messages SET read_at = datetime('now') WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL AND read_at IS NULL`
  ).run(conditionKey);
}

export function markAllNotificationsRead(): number {
  const r = db
    .prepare(
      `UPDATE app_messages SET read_at = datetime('now') WHERE kind = 'notification' AND read_at IS NULL`
    )
    .run();
  return r.changes;
}

/** A `log` row is deleted this many days after it was written. */
export const APP_MESSAGE_LOG_RETENTION_DAYS = 30;
/**
 * A `notification` that is done with — a one-shot finding once read, a condition's once resolved —
 * is deleted this many days after it was written. An unread finding and an open condition (read or
 * not) are never deleted.
 */
export const APP_MESSAGE_NOTIFICATION_RETENTION_DAYS = 180;

/**
 * Deletes old messages: `log` rows older than {@link APP_MESSAGE_LOG_RETENTION_DAYS} and
 * notifications older than {@link APP_MESSAGE_NOTIFICATION_RETENTION_DAYS} (by `created_at`) that
 * are done with: a keyless one once read, a keyed one once resolved. An unread finding and an open
 * condition — read or not, it is still listed under «Needs attention» — stay whatever their age.
 *
 * Messages are for people: no state is read back from them (a run's state is its own row:
 * `ingest_runs`, `scheduled_job_last_runs`), so age is the only rule. Nothing references a message
 * by id; a message points at its job (`job_id`), never the other way, so pruning leaves the job's
 * row and its other messages alone.
 */
export function pruneAppMessages(now: Date = new Date()): { logs: number; notifications: number } {
  const day = 24 * 60 * 60_000;
  const logCutoff = sqliteUtcText(new Date(now.getTime() - APP_MESSAGE_LOG_RETENTION_DAYS * day));
  const notificationCutoff = sqliteUtcText(new Date(now.getTime() - APP_MESSAGE_NOTIFICATION_RETENTION_DAYS * day));
  return db.transaction(() => {
    const logs = db
      .prepare(`DELETE FROM app_messages WHERE kind = 'log' AND created_at < ?`)
      .run(logCutoff).changes;
    const notifications = db
      .prepare(
        `DELETE FROM app_messages
         WHERE kind = 'notification'
           AND (CASE WHEN condition_key IS NULL THEN read_at IS NOT NULL ELSE resolved_at IS NOT NULL END)
           AND created_at < ?`
      )
      .run(notificationCutoff).changes;
    return { logs, notifications };
  })();
}
