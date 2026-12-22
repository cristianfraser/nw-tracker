import fs from "node:fs";
import type Database from "better-sqlite3";
import type { RequestHandler } from "express";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { demoVisitorForRequest } from "./demoAnalytics.js";
import { DEMO_MARKET_TABLES } from "./demoData/demoMarketArtifact.js";
import { demoMarketAwake } from "./demoMarketActivity.js";
import { demoModeEnabled } from "./demoModeFlag.js";
import { demoWriteAllowedByPolicy } from "./demoWritePolicy.js";
import { noteWorkEnded } from "./stallWork.js";
import { requestContext } from "./requestContext.js";

/**
 * The hosted demo is writable in a narrow way (docs/history/demo-about-plan.md §4, 2026-11-07): every
 * visitor shares one database, a few edits without free text are open (`demoWritePolicy.ts`), each
 * visitor gets {@link DEMO_WRITES_PER_VISITOR_PER_DAY} of them a day, and the database goes back to
 * the generated state — a copy saved right after generation — when the demo goes idle and every
 * night at {@link DEMO_NIGHTLY_RESET_HOUR_CHILE}:00 Chile, whenever something was written since
 * the last reset. The market the syncs wrote meanwhile stays ({@link DEMO_RESET_KEPT_TABLES}).
 * Personal instances never load any of this.
 */

export const DEMO_WRITES_PER_VISITOR_PER_DAY = 100;
export const DEMO_NIGHTLY_RESET_HOUR_CHILE = 4;
const RESET_CHECK_INTERVAL_MS = 60_000;

/** The generated state, saved beside the demo DB (the build's `rm -f …demo.db*` removes it too). */
export function demoPristineDbPath(): string {
  const file = (db as unknown as { name: string }).name;
  if (!file || file === ":memory:") throw new Error("the demo pristine copy needs a file-backed database");
  return `${file}.pristine`;
}

/** The handle the reset works on: the app's database; tests pass their own scratch one. */
type SqliteHandle = Pick<Database.Database, "prepare" | "exec" | "pragma" | "transaction">;

/** Save the current database as the generated state (VACUUM INTO, a consistent copy). */
export function saveDemoPristineCopy(
  target: string = demoPristineDbPath(),
  database: SqliteHandle = db as unknown as SqliteHandle
): void {
  fs.rmSync(target, { force: true });
  database.prepare(`VACUUM INTO ?`).run(target);
}

/** Boot: keep the build's copy; make one when there is none (a DB generated at boot, an older build). */
export function ensureDemoPristineCopy(): void {
  const target = demoPristineDbPath();
  if (fs.existsSync(target)) return;
  saveDemoPristineCopy(target);
  console.log(`demo: saved the generated state to ${target}`);
}

// --- Writes and the per-visitor quota ------------------------------------------------------

let writtenSinceReset = false;
const writesByVisitorDay = new Map<string, number>();
let quotaDay: string | null = null;

/** True when a write landed since the last reset (a reset is skipped otherwise). */
export function demoWrittenSinceReset(): boolean {
  return writtenSinceReset;
}

/**
 * The database was written: by an allowed visitor request, or by the server itself (a demo
 * arrival, `demoArrivals.ts`). The next idle or nightly check restores the generated state.
 */
export function markDemoWritten(): void {
  writtenSinceReset = true;
}

/**
 * Takes one write from the visitor's daily allowance. False once it is used up. The count lives in
 * memory and starts again each Chile day (a restart forgets it, which only ever errs generous).
 */
export function takeDemoWrite(visitor: string, day: string): boolean {
  if (quotaDay !== day) {
    writesByVisitorDay.clear();
    quotaDay = day;
  }
  const used = writesByVisitorDay.get(visitor) ?? 0;
  if (used >= DEMO_WRITES_PER_VISITOR_PER_DAY) return false;
  writesByVisitorDay.set(visitor, used + 1);
  return true;
}

/**
 * Mounted after `demoReadOnlyMiddleware`, which lets only the allowlisted writes through: counts
 * each against the visitor's allowance (429 `demo_write_limit` once spent), refuses a request with
 * no visitor identity (a bot) and marks the database as written.
 */
export function demoWriteQuotaMiddleware(): RequestHandler {
  return (req, res, next) => {
    // A person's API write; reads, the beacon, health and the machine routes pass.
    if (requestContext(req).kind !== "api-write") {
      next();
      return;
    }
    if (!demoWriteAllowedByPolicy(req.method, req.path)) {
      // Only the beacon and other exempt paths reach here (the read-only guard runs first).
      next();
      return;
    }
    const day = chileCalendarTodayYmd();
    const identity = demoVisitorForRequest(req, day);
    if (!identity) {
      res.status(403).json({ error: "demo_read_only" });
      return;
    }
    if (!takeDemoWrite(identity.visitor, day)) {
      res.status(429).json({ error: "demo_write_limit" });
      return;
    }
    markDemoWritten();
    next();
  };
}

// --- Reset to the generated state ----------------------------------------------------------

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** What the reset needs to know about the two schemas, read once per reset. */
type ResetSchema = {
  /** The pristine copy's tables, by name. */
  tables: string[];
  /** Each table's stored columns, quoted and joined (generated columns left out). */
  columns: Map<string, string>;
  /** Tables without a rowid to diff on (copied whole; the schema has none today). */
  withoutRowid: Set<string>;
  hasSequence: boolean;
};

function readResetSchema(database: SqliteHandle): ResetSchema {
  const tables = (
    // sql-rows-ok: the attached pristine copy
    database
      .prepare(`SELECT name FROM pristine.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[]
  ).map((r) => r.name);
  const mainTables = database
    .prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as { name: string; sql: string }[];
  for (const t of mainTables) {
    if (!tables.includes(t.name)) throw new Error(`demo reset: table ${t.name} is not in the pristine copy`);
  }
  const columns = new Map<string, string>();
  for (const name of tables) {
    // The stored columns by name: a generated column (`cc_statements.source_kind`) is read by
    // `SELECT *` but may not be written, so a bare `INSERT … SELECT *` counts one value too many.
    const cols = database.prepare(`SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0`).all(name) as { name: string }[];
    columns.set(name, cols.map((c) => quoteIdent(c.name)).join(", "));
  }
  const hasSequence =
    // sql-rows-ok: the attached pristine copy
    (database.prepare(`SELECT COUNT(*) AS c FROM pristine.sqlite_master WHERE name = 'sqlite_sequence'`).get() as {
      c: number;
    }).c > 0;
  return {
    tables,
    columns,
    withoutRowid: new Set(mainTables.filter((t) => /WITHOUT\s+ROWID/i.test(t.sql)).map((t) => t.name)),
    hasSequence,
  };
}

/**
 * One table's rows to restore: the rowids of main whose row (rowid and every stored column, NULLs
 * equal as EXCEPT compares them) is not in the copy, to delete, and the copy's rowids whose row is
 * not in main, to insert. Deleting first leaves main a subset of the copy, so the inserts meet no
 * unique conflict. `all` for a table copied whole. Read-only.
 */
type TableRestore = { table: string; deleteRowids: number[]; insertRowids: number[] } | { table: string; all: true };

/** The change log is emptied, never copied (see {@link applyRestore}). */
const CHANGE_LOG_TABLE = "mark_input_changes";

/**
 * What the market syncs write, left as it is by the server's restore: no visitor can write it, and
 * taking it back to the build's day makes every source stale again, so the next visitor's wake
 * syncs them all and rebuilds the pages after each. The AFP sync's spot `valuations` row still goes
 * back: the generated state has none, and the account's value is cuotas × the kept valor cuota.
 */
export const DEMO_RESET_KEPT_TABLES: readonly string[] = [
  ...DEMO_MARKET_TABLES,
  "fx_daily_bid_ask",
  "fx_daily_yahoo_rejected",
  "live_market_quotes",
];

const SPLITS_TABLE = "equity_splits";

/**
 * The tables this restore leaves alone: `keep`, unless a stock split was recorded since the copy. A
 * split rescales the prices and writes the holders' share movements together, so keeping the prices
 * while the movements go back would value the old share count at the new price; then all go back.
 */
function keptTables(database: SqliteHandle, schema: ResetSchema, keep: readonly string[]): ReadonlySet<string> {
  if (keep.length === 0) return new Set();
  for (const t of [...keep, SPLITS_TABLE]) {
    if (!schema.columns.has(t)) throw new Error(`demo reset: kept table ${t} does not exist`);
  }
  return diffTable(database, schema, SPLITS_TABLE) == null ? new Set(keep) : new Set();
}

function diffTable(database: SqliteHandle, schema: ResetSchema, table: string): TableRestore | null {
  if (table === CHANGE_LOG_TABLE) return null;
  if (schema.withoutRowid.has(table)) return { table, all: true };
  const q = quoteIdent(table);
  const cols = schema.columns.get(table);
  if (cols == null) throw new Error(`demo reset: no columns read for ${table}`);
  const differing = (from: string, other: string) =>
    database
      .prepare(`SELECT r FROM (SELECT rowid AS r, ${cols} FROM ${from}.${q} EXCEPT SELECT rowid, ${cols} FROM ${other}.${q})`)
      .pluck()
      .all() as number[];
  const deleteRowids = differing("main", "pristine");
  const insertRowids = differing("pristine", "main");
  return deleteRowids.length === 0 && insertRowids.length === 0 ? null : { table, deleteRowids, insertRowids };
}

/**
 * Writes the restore in one transaction (foreign keys off, as the FK-off migrations run) and
 * returns the rows it deleted or inserted. Only the rows that differ are written: a wake and a few
 * edits change some hundred rows of ~150 000, and rewriting every table held the hosted demo's
 * event loop 5–12 s on its disk.
 */
function applyRestore(
  database: SqliteHandle,
  schema: ResetSchema,
  restores: readonly TableRestore[],
  kept: ReadonlySet<string>
): number {
  // The change log's ids must keep climbing across the reset: this process remembers the last
  // id it applied (markInputChanges.ts), so a row numbered below it would never reach the caches.
  // A kept table's sequence stays with its rows.
  const keptSequences = schema.hasSequence
    ? (database.prepare(`SELECT name, seq FROM main.sqlite_sequence`).all() as { name: string; seq: number }[]).filter(
        (r) => r.name === CHANGE_LOG_TABLE || kept.has(r.name)
      )
    : [];
  // The refill is a copy, not a write: no trigger may fire on it. A delete trigger (a movement's
  // `flow_movements_ad`) would otherwise remove rows of a table refilled before it — every
  // movement's evidence and the flows it held — and an insert trigger would add rows the copy
  // already has. The triggers are dropped for the refill and recreated as stored.
  const triggers = database
    .prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY rowid`)
    .all() as { name: string; sql: string }[];
  let rowsWritten = 0;
  database.pragma("foreign_keys = OFF");
  try {
    database.transaction(() => {
      for (const t of triggers) database.exec(`DROP TRIGGER main.${quoteIdent(t.name)}`);
      for (const r of restores) {
        const q = quoteIdent(r.table);
        const cols = schema.columns.get(r.table);
        if (cols == null) throw new Error(`demo reset: no columns read for ${r.table}`);
        if ("all" in r) {
          rowsWritten += database.prepare(`DELETE FROM main.${q}`).run().changes;
          rowsWritten += database.prepare(`INSERT INTO main.${q} (${cols}) SELECT ${cols} FROM pristine.${q}`).run().changes;
          continue;
        }
        if (r.deleteRowids.length > 0) {
          rowsWritten += database
            .prepare(`DELETE FROM main.${q} WHERE rowid IN (SELECT value FROM json_each(?))`)
            .run(JSON.stringify(r.deleteRowids)).changes;
        }
        if (r.insertRowids.length > 0) {
          rowsWritten += database
            .prepare(
              `INSERT INTO main.${q} (rowid, ${cols}) SELECT rowid, ${cols} FROM pristine.${q}
                WHERE rowid IN (SELECT value FROM json_each(?))`
            )
            .run(JSON.stringify(r.insertRowids)).changes;
        }
      }
      if (schema.hasSequence) {
        database.exec(`DELETE FROM main.sqlite_sequence`);
        database.exec(`INSERT INTO main.sqlite_sequence SELECT * FROM pristine.sqlite_sequence`);
        for (const k of keptSequences) {
          database.prepare(`DELETE FROM main.sqlite_sequence WHERE name = ?`).run(k.name);
          database.prepare(`INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)`).run(k.name, k.seq);
        }
      }
      // The change log describes writes since the copy; every cache is dropped after the reset, so
      // it describes nothing worth trimming.
      if (schema.columns.has(CHANGE_LOG_TABLE)) database.exec(`DELETE FROM main.${CHANGE_LOG_TABLE}`);
      for (const t of triggers) database.exec(t.sql);
    })();
  } finally {
    database.pragma("foreign_keys = ON");
  }
  return rowsWritten;
}

type ResetResult = { rowsWritten: number; ms: number };

function withPristineAttached<T>(database: SqliteHandle, pristine: string, fn: () => T): T {
  if (!fs.existsSync(pristine)) throw new Error(`demo reset: no pristine copy at ${pristine}`);
  database.prepare(`ATTACH DATABASE ? AS pristine`).run(pristine);
  try {
    return fn();
  } finally {
    database.prepare(`DETACH DATABASE pristine`).run();
  }
}

function finishReset(startedAt: number, rowsWritten: number): ResetResult {
  writtenSinceReset = false;
  clearAggregationCache();
  return { rowsWritten, ms: performance.now() - startedAt };
}

/** The whole restore in one go. */
function restoreInOneGo(database: SqliteHandle, keep: readonly string[]): number {
  const schema = readResetSchema(database);
  const kept = keptTables(database, schema, keep);
  const restores = schema.tables
    .filter((t) => !kept.has(t))
    .map((t) => diffTable(database, schema, t))
    .filter((r) => r != null);
  return applyRestore(database, schema, restores, kept);
}

/**
 * Restore every table from the pristine copy in one synchronous transaction, then drop the change
 * log and every cache. Returns null (and does nothing) when nothing was written since the last
 * reset, unless `force`; else the rows it deleted or inserted and its duration. The generator uses
 * it, the market included (its passes record splits); the server's scheduler uses
 * {@link resetDemoDatabaseToPristineInPieces}.
 */
export function resetDemoDatabaseToPristine(
  opts: { force?: boolean; pristinePath?: string; database?: SqliteHandle } = {}
): ResetResult | null {
  if (!opts.force && !writtenSinceReset) return null;
  const database = opts.database ?? (db as unknown as SqliteHandle);
  const startedAt = performance.now();
  const rows = withPristineAttached(database, opts.pristinePath ?? demoPristineDbPath(), () => restoreInOneGo(database, []));
  noteWorkEnded("demo reset", startedAt);
  return finishReset(startedAt, rows);
}

/** How many times the read-only diff is redone when a write lands in its gaps, before one go. */
const RESET_DIFF_TRIES = 3;

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * The same restore without holding the event loop: the rows that differ are found table by table,
 * read-only, giving the loop back after each table (the largest, ~36 000 rows, is ~50 ms on a
 * laptop); then only those rows are written in one short transaction, so no request ever reads a
 * half-restored database. A write in the gaps (this connection's write count moved; every demo
 * write is this process's) finds the diff again, after {@link RESET_DIFF_TRIES} tries in one go.
 * `keep` names the tables left as they are (see {@link keptTables}).
 */
export async function resetDemoDatabaseToPristineInPieces(
  opts: {
    force?: boolean;
    pristinePath?: string;
    database?: SqliteHandle;
    writeCount?: () => number;
    keep?: readonly string[];
  } = {}
): Promise<ResetResult | null> {
  if (!opts.force && !writtenSinceReset) return null;
  const database = opts.database ?? (db as unknown as SqliteHandle);
  const writeCount = opts.writeCount ?? dbWriteCount;
  const keep = opts.keep ?? [];
  const pristine = opts.pristinePath ?? demoPristineDbPath();
  const startedAt = performance.now();
  if (!fs.existsSync(pristine)) throw new Error(`demo reset: no pristine copy at ${pristine}`);
  database.prepare(`ATTACH DATABASE ? AS pristine`).run(pristine);
  let rows: number;
  try {
    rows = await (async () => {
      for (let attempt = 0; attempt < RESET_DIFF_TRIES; attempt++) {
        const writesBefore = writeCount();
        const schema = readResetSchema(database);
        const kept = keptTables(database, schema, keep);
        const restores: TableRestore[] = [];
        for (const table of schema.tables) {
          if (kept.has(table)) continue;
          await yieldToLoop();
          const stepAt = performance.now();
          const r = diffTable(database, schema, table);
          if (performance.now() - stepAt >= 20) noteWorkEnded(`demo reset diff ${table}`, stepAt);
          if (r) restores.push(r);
        }
        await yieldToLoop();
        if (writeCount() === writesBefore) {
          const writeAt = performance.now();
          const written = applyRestore(database, schema, restores, kept);
          noteWorkEnded("demo reset write", writeAt);
          return written;
        }
      }
      return restoreInOneGo(database, keep);
    })();
  } finally {
    database.prepare(`DETACH DATABASE pristine`).run();
  }
  return finishReset(startedAt, rows);
}

/** Nightly-reset bookkeeping: the Chile day whose 04:00 reset already ran (or was skipped). */
let nightlyResetDoneFor: string | null = null;

/** Pure decision for one check: reset now? */
export function demoResetDue(input: {
  written: boolean;
  awake: boolean;
  chileYmd: string;
  chileHour: number;
  nightlyDoneFor: string | null;
}): { reset: boolean; nightly: boolean } {
  const nightly = input.chileHour >= DEMO_NIGHTLY_RESET_HOUR_CHILE && input.nightlyDoneFor !== input.chileYmd;
  if (!input.written) return { reset: false, nightly };
  return { reset: nightly || !input.awake, nightly };
}

/** Checks once a minute; idle = the demo-market idle (30 min after the last real request). */
export function startDemoResetScheduler(): void {
  if (!demoModeEnabled()) return;
  // Today's 04:00 counts as done at boot: a fresh deploy is already the generated state.
  nightlyResetDoneFor = chileWallClockAt(new Date()).ymd;
  let resetRunning = false;
  const tick = () => {
    if (resetRunning) return;
    const clock = chileWallClockAt(new Date());
    const due = demoResetDue({
      written: writtenSinceReset,
      awake: demoMarketAwake(),
      chileYmd: clock.ymd,
      chileHour: clock.hour,
      nightlyDoneFor: nightlyResetDoneFor,
    });
    if (due.nightly) nightlyResetDoneFor = clock.ymd;
    if (!due.reset) return;
    resetRunning = true;
    resetDemoDatabaseToPristineInPieces({ keep: DEMO_RESET_KEPT_TABLES })
      .then((done) => {
        console.log(
          `demo: database reset to the generated state (${due.nightly ? "nightly" : "idle"}; ` +
            `${done ? `${done.rowsWritten} rows in ${done.ms.toFixed(0)} ms` : "nothing to do"})`
        );
      })
      .catch((e: unknown) => {
        console.error(`demo: reset failed: ${e instanceof Error ? e.message : e}`);
      })
      .finally(() => {
        resetRunning = false;
      });
  };
  setInterval(tick, RESET_CHECK_INTERVAL_MS).unref();
}

/** Tests: forget writes, quota and nightly state. */
export function resetDemoWritableStateForTest(): void {
  writtenSinceReset = false;
  writesByVisitorDay.clear();
  quotaDay = null;
  nightlyResetDoneFor = null;
}

