/**
 * Runs once per Vitest worker before test files (after `db` is initialized).
 * `NW_TRACKER_TEST_DB` must be set before any import of `db` (see `vitest.config.ts` + `npm run test`).
 */
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { ensureVitestCreditCardFixtures } from "./test/vitestDbSeed.js";
import { ensureVitestInstrumentFixtures } from "./test/instrumentFixtures.js";
import { ensureVitestFintualGoalFixtures } from "./test/fintualGoalFixtures.js";
import { ensureVitestSourceSwitches } from "./test/sourceSwitchFixtures.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { SECURITY_ITEM_NOT_FOUND, useSecurityRun } from "./serverKeychain.js";

ensureVitestCreditCardFixtures();
ensureVitestInstrumentFixtures();
ensureVitestFintualGoalFixtures();
ensureVitestSourceSwitches();
// An empty Keychain: whether a test machine has an account set up must not decide what a test sees.
useSecurityRun(() => ({ status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" }));

/**
 * One deterministic fast-check configuration for every property test: the suite is a deploy gate,
 * so a run must never fail by chance. A fixed seed replays the same cases every run.
 *   NW_FC_SEED=<integer>   another fixed seed; `random` draws a fresh one (printed, to replay it)
 *   NW_FC_RUNS=<integer>   cases per property (default 100)
 */
const FC_DEFAULT_SEED = 20261209;
const FC_DEFAULT_RUNS = 100;

function fcIntegerEnv(name: string, text: string): number {
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} must be an integer, got «${text}»`);
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} is out of range: «${text}»`);
  return n;
}

function fcConfiguredSeed(): number {
  const text = process.env.NW_FC_SEED;
  if (text === undefined || text === "") return FC_DEFAULT_SEED;
  if (text === "random") {
    const seed = Math.floor(Math.random() * 2 ** 31);
    console.info(`[fast-check] NW_FC_SEED=random drew seed ${seed} (replay with NW_FC_SEED=${seed})`);
    return seed;
  }
  return fcIntegerEnv("NW_FC_SEED", text);
}

function fcConfiguredRuns(): number {
  const text = process.env.NW_FC_RUNS;
  if (text === undefined || text === "") return FC_DEFAULT_RUNS;
  const runs = fcIntegerEnv("NW_FC_RUNS", text);
  if (runs < 1) throw new Error(`NW_FC_RUNS must be at least 1, got «${text}»`);
  return runs;
}

fc.configureGlobal({ seed: fcConfiguredSeed(), numRuns: fcConfiguredRuns() });

/**
 * The card-line funnel registers its frame when it loads, so a test that writes card lines through
 * a lower-level writer (the merge, a reconcile) still finishes through it. Loaded once the test
 * file's own imports (and its `vi.mock`s) are in: a static import here would load half the server
 * ahead of a test's mocks.
 *
 * The expense deposit-link sync rebuilds every expense line of the database after each write
 * (`expenseLinkSync.ts`); test fixtures write partial card ledgers that are no expense lines'
 * business. Tests about the links run the sync themselves (`syncExpenseLinksNow`) — the write the
 * page's reads used to hide.
 */
beforeAll(async () => {
  const { CARD_LINE_WRITE_FRAME } = await import("./cards/lineWrites.js");
  const { registerCardLineWriteFrame } = await import("./cards/lineWriteSession.js");
  // Re-registered every file: in the shared project (`isolate: false`, vitest.config.ts) the
  // module loaded once per fork, and an earlier file may have swapped in a spy frame.
  registerCardLineWriteFrame(CARD_LINE_WRITE_FRAME);
  registerExpenseLinkSync(() => undefined);
});

/**
 * Per-file reset for the shared project, where files of one fork share the process and its loaded
 * modules (AGENTS.md «Server Vitest (SQLite)»): the environment is put back as this file found it,
 * and fake timers, spies and stubbed globals/env are undone. This setup file itself runs again
 * before every file, so the snapshot below is taken per file.
 */
const envOnArrival = { ...process.env };
/** A file that assigns `globalThis.fetch` instead of `vi.stubGlobal` would hand its stub to the next file. */
const fetchOnArrival = globalThis.fetch;

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  globalThis.fetch = fetchOnArrival;
  for (const key of Object.keys(process.env)) if (!(key in envOnArrival)) delete process.env[key];
  for (const [key, value] of Object.entries(envOnArrival)) if (process.env[key] !== value) process.env[key] = value;
});

/**
 * One turn of the event loop before each test. Vitest awaits only microtasks between synchronous tests, so a file
 * of them never reads the runner's replies: past 60 s each report waiting for one fails as «Timeout calling
 * "onTaskUpdate"», and the run with it, though every test passed. The function is taken here, before a test fakes timers.
 */
const realSetImmediate = globalThis.setImmediate;
beforeEach(() => new Promise<void>((resolve) => void realSetImmediate(resolve)));

/**
 * In-process derived-state caches survive across tests within a file (and across files
 * sharing a fork). Tests that write movements/valuations without going through the
 * invalidation hooks leave stale aggregates behind, making a handful of reconciliation
 * tests order-dependent (pass in isolation, fail in the full run). Start every test cold.
 */
beforeEach(() => {
  clearAggregationCache();
});

/**
 * Derived state of the accounts a test file found on arrival (the Vitest person's, the fixture
 * card): stored marks, the owed walk's anchors and the card billing snapshots. A file that writes
 * through the card funnel leaves them changed for every later file — the credit-card group's Total
 * then read anchors and marks for months its cards no longer agreed on, and passed or failed by
 * file order. Each file gets them back as it found them; a file that changed them is named, so the
 * leak can be fixed where it happens.
 */
const DERIVED_ACCOUNT_TABLES = ["valuations", "cc_owed_anchors", "cc_billing_month_metrics"] as const;

type DerivedSnapshot = { accountIds: number[]; rows: Map<string, Record<string, unknown>[]>; sourceRows: string };

/** The documents those accounts carry (card lines, movements): a file must not change them either. */
function sourceRowFingerprint(accountIds: readonly number[]): string {
  const ids = accountIds.length ? accountIds.join(",") : "NULL";
  const lines = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(l.id), 0) AS ids FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id IN (${ids})`
    )
    .get() as { n: number; ids: number };
  const movements = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(id), 0) AS ids FROM movements
       WHERE account_id IN (${ids}) OR from_account_id IN (${ids}) OR to_account_id IN (${ids})`
    )
    .get() as { n: number; ids: number };
  return `${lines.n}:${lines.ids}|${movements.n}:${movements.ids}`;
}

function readDerivedRows(accountIds: readonly number[]): Map<string, Record<string, unknown>[]> {
  const ids = accountIds.length ? accountIds.join(",") : "NULL";
  return new Map(
    DERIVED_ACCOUNT_TABLES.map((t) => [
      t,
      db.prepare(`SELECT * FROM ${t} WHERE account_id IN (${ids}) ORDER BY rowid`).all() as Record<string, unknown>[],
    ])
  );
}

let arrival: DerivedSnapshot | null = null;

beforeAll(() => {
  const accountIds = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
  arrival = { accountIds, rows: readDerivedRows(accountIds), sourceRows: sourceRowFingerprint(accountIds) };
});

afterAll(() => {
  if (!arrival) return;
  const { accountIds, rows, sourceRows } = arrival;
  if (sourceRowFingerprint(accountIds) !== sourceRows) {
    console.warn(
      `[vitest.setup] ${expect.getState().testPath ?? "a test file"} left card lines or movements of accounts it did not create changed`
    );
  }
  const now = readDerivedRows(accountIds);
  const changed = DERIVED_ACCOUNT_TABLES.filter((t) => JSON.stringify(now.get(t)) !== JSON.stringify(rows.get(t)));
  if (changed.length === 0) return;
  console.warn(`[vitest.setup] ${expect.getState().testPath ?? "a test file"} changed ${changed.join(", ")} of accounts it did not create; restored`);
  const ids = accountIds.join(",");
  db.transaction(() => {
    for (const t of changed) {
      db.prepare(`DELETE FROM ${t} WHERE account_id IN (${ids})`).run();
      const list = rows.get(t)!;
      if (list.length === 0) continue;
      const cols = Object.keys(list[0]!);
      const insert = db.prepare(`INSERT INTO ${t} (${cols.join(", ")}) VALUES (${cols.map((c) => `@${c}`).join(", ")})`);
      for (const r of list) insert.run(r);
    }
  })();
  clearAggregationCache();
});
