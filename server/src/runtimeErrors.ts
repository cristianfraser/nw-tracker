/**
 * Error tracking (docs/everything-attention-plan.md §2.2): a route 500, an unhandled rejection, an
 * uncaught exception or a guarded callback that throws becomes an open condition per **error
 * signature** — where it happened (a route pattern, never the URL with its ids), the error class
 * (with the SQLite code when there is one) and the message with its numbers, dates, ids and quoted
 * text taken out. The key is `error:<16 hex of the signature's sha256>`: no text in it.
 *
 * - One row per signature in `runtime_error_signatures` (migration 449): first and last seen, how
 *   often, and one raw sample (message, stack top) kept only there.
 * - One notification per signature while it is open; at most {@link RUNTIME_ERROR_OPEN_CAP} open
 *   `error:` conditions — past the cap a new signature is only counted and `error:overflow` is
 *   raised once.
 * - At most one write per signature per minute: occurrences in between are counted in memory and
 *   added by the next write or by the sweeper.
 * - End rule: the hourly sweeper ({@link sweepRuntimeErrors}) resolves a signature not seen for
 *   {@link RUNTIME_ERROR_QUIET_DAYS} days. A signature resolved by hand is notified again by its
 *   next occurrence.
 *
 * The recorder never throws. When the database is the failure, or a transaction is open, it keeps
 * the occurrence in memory (capped) and writes one `[runtime-error]` line to stderr.
 */
import { createHash } from "node:crypto";
import { deploymentProfile } from "./config.js";
import { db } from "./db.js";
import { hasOpenAppMessage, insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";

const KEY_PREFIX = "error:";
/** The condition raised once when signatures are held back by the cap. */
export const RUNTIME_ERROR_OVERFLOW_KEY = "error:overflow";
export const RUNTIME_ERROR_OVERFLOW_TITLE = "Too many different server errors";
/** A signature not seen for this many days is resolved by the sweeper. */
export const RUNTIME_ERROR_QUIET_DAYS = 7;
/** At most this many `error:<hash>` conditions are open at once. */
export const RUNTIME_ERROR_OPEN_CAP = 20;
/** At most one write per signature in this window. */
export const RUNTIME_ERROR_WRITE_INTERVAL_MS = 60_000;
/** A signature row not seen for this many days, and not open, is deleted. */
const RUNTIME_ERROR_ROW_RETENTION_DAYS = 180;
/** Signatures kept in memory while their write fails. */
const PENDING_CAP = 100;
const SAMPLE_MESSAGE_MAX = 2000;
const SAMPLE_STACK_FRAMES = 12;
const SAMPLE_STACK_MAX = 4000;
const MESSAGE_NORM_MAX = 200;
const DAY_MS = 86_400_000;

/** The condition key of one signature. */
export function runtimeErrorConditionKey(hash: string): string {
  return `${KEY_PREFIX}${hash}`;
}

/** The notification title of a signature: where it happened. */
export function runtimeErrorTitle(site: string): string {
  return `Server error: ${site}`;
}

/**
 * The message with what varies between occurrences taken out: ISO days and times, uuids, hex runs,
 * quoted text, then every number. Whitespace collapsed, cut at {@link MESSAGE_NORM_MAX}.
 */
export function normalizeErrorMessage(message: string): string {
  return message
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, "<date>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/"[^"]*"|'[^']*'|«[^»]*»|`[^`]*`/g, "«…»")
    .replace(/\d+(?:[.,]\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MESSAGE_NORM_MAX);
}

/** The error's class: its constructor's name, with a string `code` (SQLite's) in brackets. */
export function errorClassOf(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const name = err.constructor?.name || err.name || "Error";
    return typeof code === "string" && code.length > 0 ? `${name}[${code}]` : name;
  }
  return `NonError(${err === null ? "null" : typeof err})`;
}

function rawMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

export type RuntimeErrorSignature = { hash: string; site: string; error_class: string; message_norm: string };

/** The signature of an error at `site`. */
export function errorSignature(site: string, err: unknown): RuntimeErrorSignature {
  const error_class = errorClassOf(err);
  const message_norm = normalizeErrorMessage(rawMessageOf(err));
  const hash = createHash("sha256").update(`${site}\n${error_class}\n${message_norm}`).digest("hex").slice(0, 16);
  return { hash, site, error_class, message_norm };
}

/** `datetime('now')` format, UTC. */
function sqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

type Pending = {
  sig: RuntimeErrorSignature;
  raises: boolean;
  count: number;
  first: Date;
  last: Date;
  sample_message: string;
  sample_stack: string | null;
};

/** Occurrences not written yet, by hash. */
const pending = new Map<string, Pending>();
/** When each signature was last written (ms). */
const lastWriteMs = new Map<string, number>();

function sampleStack(err: unknown): string | null {
  if (!(err instanceof Error) || err.stack == null) return null;
  return err.stack.split("\n").slice(0, SAMPLE_STACK_FRAMES + 1).join("\n").slice(0, SAMPLE_STACK_MAX);
}

function addPending(site: string, err: unknown, now: Date, raises: boolean): Pending {
  const sig = errorSignature(site, err);
  const had = pending.get(sig.hash);
  if (had) {
    had.count += 1;
    had.last = now;
    return had;
  }
  if (pending.size >= PENDING_CAP) {
    // Make room: the oldest entry goes (stderr already has every occurrence).
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) pending.delete(oldest);
  }
  const p: Pending = {
    sig,
    raises,
    count: 1,
    first: now,
    last: now,
    sample_message: rawMessageOf(err).slice(0, SAMPLE_MESSAGE_MAX),
    sample_stack: sampleStack(err),
  };
  pending.set(sig.hash, p);
  return p;
}

function notificationBody(p: Pending, count: number): string {
  return [
    `${p.sig.site}`,
    `${p.sig.error_class}: ${p.sig.message_norm}`,
    `Seen ${count} time${count === 1 ? "" : "s"} since ${sqliteUtc(p.first)} UTC.`,
    `The raw message and stack of its first occurrence are kept in runtime_error_signatures (hash ${p.sig.hash}).`,
    `It closes once ${RUNTIME_ERROR_QUIET_DAYS} days pass without it.`,
  ].join("\n");
}

function openSignatureCount(): number {
  return openAppMessageKeys(KEY_PREFIX).filter((k) => k !== RUNTIME_ERROR_OVERFLOW_KEY).length;
}

/** Writes one pending signature: the row, and its notification when it is not open. */
function writePending(p: Pending, now: Date): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO runtime_error_signatures
         (hash, site, error_class, message_norm, sample_message, sample_stack, first_seen, last_seen, count, raises)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (hash) DO UPDATE SET
         last_seen = max(last_seen, excluded.last_seen),
         count = count + excluded.count`
    ).run(p.sig.hash, p.sig.site, p.sig.error_class, p.sig.message_norm, p.sample_message, p.sample_stack, sqliteUtc(p.first), sqliteUtc(p.last), p.count, p.raises ? 1 : 0);
    if (!p.raises) return;
    const key = runtimeErrorConditionKey(p.sig.hash);
    if (hasOpenAppMessage(key)) return;
    if (openSignatureCount() >= RUNTIME_ERROR_OPEN_CAP) {
      // Held back: counted, not notified. `notified_at` NULL marks it for the overflow's end rule.
      db.prepare(`UPDATE runtime_error_signatures SET notified_at = NULL WHERE hash = ?`).run(p.sig.hash);
      if (!hasOpenAppMessage(RUNTIME_ERROR_OVERFLOW_KEY)) {
        insertAppMessage(
          "notification",
          RUNTIME_ERROR_OVERFLOW_TITLE,
          `${RUNTIME_ERROR_OPEN_CAP} server errors are open already, so new ones are only counted in ` +
            `runtime_error_signatures (the rows whose notified_at is empty). This closes once none of those ` +
            `has been seen for ${RUNTIME_ERROR_QUIET_DAYS} days.`,
          { conditionKey: RUNTIME_ERROR_OVERFLOW_KEY, jobId: null }
        );
      }
      return;
    }
    const { count } = db.prepare(`SELECT count FROM runtime_error_signatures WHERE hash = ?`).get(p.sig.hash) as { count: number };
    insertAppMessage("notification", runtimeErrorTitle(p.sig.site), notificationBody(p, count), { conditionKey: key, jobId: null });
    db.prepare(`UPDATE runtime_error_signatures SET notified_at = ? WHERE hash = ?`).run(sqliteUtc(now), p.sig.hash);
  })();
}

/** Writes one pending signature, never throwing; true when written. */
function tryWrite(hash: string, now: Date): boolean {
  const p = pending.get(hash);
  if (!p) return true;
  try {
    writePending(p, now);
    pending.delete(hash);
    lastWriteMs.set(hash, now.getTime());
    return true;
  } catch (e) {
    console.error(`[runtime-error] could not store ${p.sig.site} (${p.sig.error_class}): ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

export type RecordRuntimeErrorOptions = {
  now?: Date;
  /** Write now, past the per-minute limit and an open transaction (the process is about to exit). */
  immediate?: boolean;
  /**
   * False: store the error only (`raises` 0), as the structured error of another condition whose key
   * is the site (`scheduler-run:<job>`, `check-failed:…`, `cache-warm`): that condition is raised by
   * its own code; this row is what the triage's stack rule reads ({@link latestStoredErrorAtSite}).
   */
  raise?: boolean;
};

/**
 * Records one occurrence of `err` at `site`. Never throws. Writes at once the first time a
 * signature is seen in a minute; later occurrences in that minute are counted and written by the
 * next record after it or by the sweeper. Inside an open transaction the write waits for the next
 * turn of the event loop (a write there would be rolled back with the failing work).
 */
export function recordRuntimeError(site: string, err: unknown, opts: RecordRuntimeErrorOptions = {}): void {
  try {
    const now = opts.now ?? new Date();
    const p = addPending(site, err, now, opts.raise ?? true);
    if (opts.immediate) {
      tryWrite(p.sig.hash, now);
      return;
    }
    const last = lastWriteMs.get(p.sig.hash);
    if (last != null && now.getTime() - last < RUNTIME_ERROR_WRITE_INTERVAL_MS) return;
    if (db.inTransaction) {
      setImmediate(() => tryWrite(p.sig.hash, opts.now ?? new Date()));
      return;
    }
    tryWrite(p.sig.hash, now);
  } catch (e) {
    console.error(`[runtime-error] recorder failed at ${site}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Whether errors are recorded in this process: never on the demo (its logs are Render's) or under Vitest. */
export function runtimeErrorsRecorded(): boolean {
  return !process.env.VITEST && !deploymentProfile().demo;
}

/**
 * The production entry: records `err` at `site` when {@link runtimeErrorsRecorded}, and always
 * writes the error to stderr first.
 */
export function reportRuntimeError(site: string, err: unknown, opts: RecordRuntimeErrorOptions = {}): void {
  console.error(`[runtime-error] ${site}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  try {
    if (!runtimeErrorsRecorded()) return;
  } catch {
    // The config is not read yet (a throw during boot): record anyway, the database decides.
  }
  recordRuntimeError(site, err, opts);
}

/**
 * Keeps `err` as the structured error of the condition `conditionKey` (`raise: false`: no `error:`
 * condition of its own), for the triage's stack rule. When {@link runtimeErrorsRecorded}; never throws.
 */
export function storeConditionError(conditionKey: string, err: unknown): void {
  try {
    if (!runtimeErrorsRecorded()) return;
  } catch {
    return;
  }
  recordRuntimeError(conditionKey, err, { raise: false });
}

/** Runs `fn`, recording a throw at `site` instead of letting it escape (an event callback). */
export function guardRuntime(site: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    reportRuntimeError(site, e);
  }
}

/** Writes every pending signature (the sweeper, and tests). Returns how many are still pending. */
export function flushPendingRuntimeErrors(now: Date = new Date()): number {
  for (const hash of [...pending.keys()]) tryWrite(hash, now);
  return pending.size;
}

export type RuntimeErrorSweep = { resolved: string[]; deleted: number; pending: number };

/**
 * The end rule: writes what is pending, then resolves every open `error:<hash>` whose signature was
 * last seen {@link RUNTIME_ERROR_QUIET_DAYS} days ago or more (or has no row), and `error:overflow`
 * once no held-back signature was seen in that window. Deletes rows not seen for 180 days that
 * are not open.
 */
export function sweepRuntimeErrors(now: Date = new Date()): RuntimeErrorSweep {
  const stillPending = flushPendingRuntimeErrors(now);
  const quietCutoff = sqliteUtc(new Date(now.getTime() - RUNTIME_ERROR_QUIET_DAYS * DAY_MS));
  const resolved: string[] = [];
  const lastSeen = db.prepare(`SELECT last_seen FROM runtime_error_signatures WHERE hash = ?`);
  for (const key of openAppMessageKeys(KEY_PREFIX)) {
    if (key === RUNTIME_ERROR_OVERFLOW_KEY) continue;
    const row = lastSeen.get(key.slice(KEY_PREFIX.length)) as { last_seen: string } | undefined;
    if (row != null && row.last_seen > quietCutoff) continue;
    if (resolveAppMessages(key) > 0) resolved.push(key);
  }
  if (hasOpenAppMessage(RUNTIME_ERROR_OVERFLOW_KEY)) {
    const heldBack = db
      .prepare(`SELECT 1 FROM runtime_error_signatures WHERE raises = 1 AND notified_at IS NULL AND last_seen > ? LIMIT 1`)
      .get(quietCutoff);
    if (heldBack == null && resolveAppMessages(RUNTIME_ERROR_OVERFLOW_KEY) > 0) resolved.push(RUNTIME_ERROR_OVERFLOW_KEY);
  }
  const retentionCutoff = sqliteUtc(new Date(now.getTime() - RUNTIME_ERROR_ROW_RETENTION_DAYS * DAY_MS));
  const open = new Set(openAppMessageKeys(KEY_PREFIX));
  let deleted = 0;
  const old = db.prepare(`SELECT hash FROM runtime_error_signatures WHERE last_seen < ?`).all(retentionCutoff) as { hash: string }[];
  for (const { hash } of old) {
    if (open.has(runtimeErrorConditionKey(hash))) continue;
    deleted += db.prepare(`DELETE FROM runtime_error_signatures WHERE hash = ?`).run(hash).changes;
  }
  return { resolved, deleted, pending: stillPending };
}

/** Forgets the in-memory state (tests). */
export function resetRuntimeErrorMemory(): void {
  pending.clear();
  lastWriteMs.clear();
}

export type StoredRuntimeError = {
  hash: string;
  site: string;
  error_class: string;
  message_norm: string;
  sample_stack: string | null;
  count: number;
  first_seen: string;
  last_seen: string;
};

/** The newest stored error at `site` (a condition key, for a `raise: false` record), or null. */
export function latestStoredErrorAtSite(site: string): StoredRuntimeError | null {
  return (
    (db
      .prepare(
        `SELECT hash, site, error_class, message_norm, sample_stack, count, first_seen, last_seen
         FROM runtime_error_signatures WHERE site = ? ORDER BY last_seen DESC, hash LIMIT 1`
      )
      .get(site) as StoredRuntimeError | undefined) ?? null
  );
}
