/**
 * Escalation of a global-sync source that keeps failing (migration 379).
 *
 * A failed step is a line under «Errors:» in that run's `Sync` log row, and a stale source is retried
 * every 15 minutes, so a source broken for days used to leave ~96 log rows a day and no notification.
 * Each source's unbroken run of failed attempts is a row of `sync_source_failure_streaks`: a throwing
 * step creates or extends it, the next successful step deletes it. Only the step's own throw counts
 * (`runSyncStepIfStale`), the attempts recorded for another source (the official serie check beside the
 * ask for the goals, `recordSyncSourceAttempt`) and the goals reads ingest reports (`fintualGoalsRead.ts`);
 * errors a step pushes while it succeeds (a corrected official bar, a basket self-check) are findings
 * about the data, not a broken source.
 *
 * The run itself is the pseudo-source {@link SYNC_ALL_SOURCE} (`sync:all`): a run that throws
 * outside every step (its state file, the stale rule) is its failed attempt, every other run its
 * successful one.
 *
 * - Once a streak is older than {@link SYNC_SOURCE_FAILING_NOTIFY_AFTER_MS}, the next failed attempt
 *   raises one `notification` under {@link syncSourceConditionKey}; the streak raises no other
 *   (`notified_at` marks it notified).
 * - The success that ends a streak resolves that key and writes «Sync source recovered» as a `log`.
 * - A dry run records nothing; a source the deployment never runs is never attempted and never recorded.
 *
 * - A source whose failure has a condition of its own ({@link OWN_CONDITION}) raises no other while that one is open.
 *
 * Retry cadence is untouched: this module only reads what the steps did.
 */
import { sqliteUtcText, dateFromSqliteUtc } from "./sqliteUtc.js";
import { hasOpenAppMessage, insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { chileWallClockAt } from "./chileDate.js";
import { deploymentProfile } from "./config.js";
import { db } from "./db.js";
import { FINTUAL_LOGIN_CONDITION_KEY } from "./fintualSignInCondition.js";
import type { GlobalSyncSource } from "./syncSourceIds.js";

/**
 * One threshold for every source. Every global-sync source publishes at most once a day (EOD closes,
 * the SP / Banco Central / Fintual daily values, the monthly series, the CMF filing, the Risky Norris
 * slots) — intraday prices are the live-quotes poll, not this scheduler. 12 h lets a transient
 * outage (Yahoo down for an hour, the network after a wake) recover quietly, and still reports an
 * evening publication that failed all night by the next morning, before the next one is due. A source
 * attempted once a day (the CMF filing) notifies on its second failed day.
 */
export const SYNC_SOURCE_FAILING_NOTIFY_AFTER_MS = 12 * 60 * 60_000;

export const SYNC_SOURCE_FAILING_TITLE_PREFIX = "Sync source failing: ";
export const SYNC_SOURCE_RECOVERED_TITLE_PREFIX = "Sync source recovered: ";

/** The whole run as a source: a run that throws outside its steps (key `sync:all`). */
export const SYNC_ALL_SOURCE = "all";
export const SYNC_ALL_LABEL = "Global sync";

/** A source with a failure streak: a global-sync source, or the run itself. */
export type SyncStreakSource = GlobalSyncSource | typeof SYNC_ALL_SOURCE;

/** The condition «Sync source failing» reports, resolved by the source's next successful step. */
export function syncSourceConditionKey(source: SyncStreakSource): string {
  return `sync:${source}`;
}

/** The condition that already says why a source fails: one cause, one notification. */
const OWN_CONDITION: Partial<Record<SyncStreakSource, string>> = { fintual: FINTUAL_LOGIN_CONDITION_KEY };

export type SyncSourceOutcome = {
  source: SyncStreakSource;
  /** The step's label (`SYNC_SOURCES[source].label`), the name the sync log uses. */
  label: string;
  at: Date;
} & ({ ok: true } | { ok: false; message: string });

type StreakRow = {
  source: string;
  failing_since: string;
  last_failure_at: string;
  failures: number;
  last_error: string;
  notified_at: string | null;
};

/** `YYYY-MM-DD HH:MM` Chile wall clock of a stored UTC timestamp. */
function chileStamp(stored: string): string {
  const wc = chileWallClockAt(dateFromSqliteUtc(stored));
  return `${wc.ymd} ${String(wc.hour).padStart(2, "0")}:${String(wc.minute).padStart(2, "0")}`;
}

function hoursText(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h >= 48 ? `${Math.floor(h / 24)} days` : `${h} h`;
}

export function syncSourceFailureStreak(source: SyncStreakSource): StreakRow | null {
  return (
    (db.prepare(`SELECT * FROM sync_source_failure_streaks WHERE source = ?`).get(source) as StreakRow | undefined) ?? null
  );
}

function recordFailure(o: SyncSourceOutcome & { ok: false }): void {
  const at = sqliteUtcText(o.at);
  db.prepare(
    `INSERT INTO sync_source_failure_streaks (source, failing_since, last_failure_at, failures, last_error)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT (source) DO UPDATE SET
       last_failure_at = excluded.last_failure_at,
       failures = failures + 1,
       last_error = excluded.last_error`
  ).run(o.source, at, at, o.message);
  const streak = syncSourceFailureStreak(o.source)!;
  const failingForMs = o.at.getTime() - dateFromSqliteUtc(streak.failing_since).getTime();
  if (failingForMs < SYNC_SOURCE_FAILING_NOTIFY_AFTER_MS || streak.notified_at != null) return;
  const own = OWN_CONDITION[o.source];
  if (own !== undefined && hasOpenAppMessage(own)) return;
  insertAppMessage(
    "notification",
    `${SYNC_SOURCE_FAILING_TITLE_PREFIX}${o.label}`,
    `${o.label} has failed every attempt since ${chileStamp(streak.failing_since)} ` +
      `(${hoursText(failingForMs)}, ${streak.failures} attempts).\nLast error: ${o.message}\n` +
      `The sync keeps retrying while the source is stale; this notification stays open until it succeeds.`,
    // The global sync scheduler is no queue job.
    { conditionKey: syncSourceConditionKey(o.source), jobId: null }
  );
  db.prepare(`UPDATE sync_source_failure_streaks SET notified_at = ? WHERE source = ?`).run(at, o.source);
}

/** Forget a source's failure streak without a success: the source stopped being read (`sourceSwitches.ts`). */
export function dropSyncSourceFailureStreak(source: SyncStreakSource): void {
  db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = ?`).run(source);
}

function recordSuccess(o: SyncSourceOutcome & { ok: true }): void {
  const streak = syncSourceFailureStreak(o.source);
  if (!streak) return;
  db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = ?`).run(o.source);
  resolveAppMessages(syncSourceConditionKey(o.source));
  insertAppMessage(
    "log",
    `${SYNC_SOURCE_RECOVERED_TITLE_PREFIX}${o.label}`,
    `${o.label} synced again at ${chileStamp(sqliteUtcText(o.at))} after failing since ${chileStamp(streak.failing_since)} ` +
      `(${streak.failures} attempts).\nLast error: ${streak.last_error}`,
    { jobId: null }
  );
}

/** Apply one sync run's step outcomes, in the order the steps ran. */
export function recordSyncSourceOutcomes(outcomes: readonly SyncSourceOutcome[], opts: { dryRun: boolean }): void {
  if (opts.dryRun || outcomes.length === 0) return;
  const disabled = deploymentProfile().disabledSyncSources;
  db.transaction(() => {
    for (const o of outcomes) {
      if (o.source !== SYNC_ALL_SOURCE && disabled.has(o.source)) continue;
      if (o.ok) recordSuccess(o);
      else recordFailure(o);
    }
  })();
}
