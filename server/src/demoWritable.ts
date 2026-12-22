import fs from "node:fs";
import type { RequestHandler } from "express";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { demoVisitorForRequest } from "./demoAnalytics.js";
import { demoMarketAwake } from "./demoMarketActivity.js";
import { demoModeEnabled } from "./demoModeFlag.js";
import {
  applyRestore,
  DEMO_RESET_KEPT_TABLES,
  diffTable,
  keptTables,
  readResetSchema,
  restoreInOneGo,
  withPristineAttached,
  type SqliteHandle,
  type TableRestore,
} from "./demoRestore.js";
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
/** After hours on both sides all year: 20:00–22:00 in California, 04:00–07:00 from London to Berlin. */
export const DEMO_NIGHTLY_RESET_HOUR_CHILE = 1;
const RESET_CHECK_INTERVAL_MS = 60_000;

/** The generated state, saved beside the demo DB (the build's `rm -f …demo.db*` removes it too). */
export function demoPristineDbPath(): string {
  const file = (db as unknown as { name: string }).name;
  if (!file || file === ":memory:") throw new Error("the demo pristine copy needs a file-backed database");
  return `${file}.pristine`;
}

/** Save the current database as the generated state (VACUUM INTO, a consistent copy), replaced whole or not at all. */
export function saveDemoPristineCopy(
  target: string = demoPristineDbPath(),
  database: SqliteHandle = db as unknown as SqliteHandle
): void {
  const next = `${target}.next`;
  fs.rmSync(next, { force: true });
  database.prepare(`VACUUM INTO ?`).run(next);
  fs.renameSync(next, target);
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

type ResetResult = { rowsWritten: number; ms: number };

function finishReset(startedAt: number, rowsWritten: number): ResetResult {
  writtenSinceReset = false;
  clearAggregationCache();
  return { rowsWritten, ms: performance.now() - startedAt };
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

/** Nightly-reset bookkeeping: the Chile day whose nightly reset already ran (or was skipped). */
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
  // Today's nightly reset counts as done at boot: a fresh deploy is already the generated state.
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

