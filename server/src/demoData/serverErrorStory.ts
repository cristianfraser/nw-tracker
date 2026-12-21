/**
 * The demo's server error (docs/demo-triage-plan.md, S4): one route failing a few times one
 * afternoon, recorded as `error:<hash>` and answered the next morning by the triage's stack rule
 * (`families/stackError.ts`) with a `code_bug` finding whose code pointers are the stack's frames in
 * this repository.
 *
 * The error is real: the generator asks the node-value series for a grid that skips a day, which
 * the per-account mark series refuses, and records what it throws through the real recorder
 * (`recordRuntimeError`; the demo's server records none, `runtimeErrorsRecorded`). Its stack keeps
 * the app's frames down to the series' entry point, with the checkout's path replaced by a neutral root, so the pointers
 * are the lines of the commit that built the demo and no machine path is stored.
 */
import { sqliteUtcText } from "../sqliteUtc.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "../chileDate.js";
import { db } from "../db.js";
import { nodeValueSeriesOnGrid } from "../nodeValue.js";
import { recordRuntimeError, runtimeErrorConditionKey, errorSignature } from "../runtimeErrors.js";
import type { Ymd } from "./person.js";
import type { Rng } from "./rng.js";

/** Where the error is told to have happened: the route whose builder asks for node-value series. */
export const DEMO_ERROR_SITE = "GET /api/dashboard/overview-daily";
/** The checkout's path in a stored stack. */
const NEUTRAL_ROOT = "/app";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The day the error is seen (its afternoon): the pick of the morning after answers it. */
export function demoErrorDay(today: Ymd): Ymd {
  return chileCalendarAddDays(today, -3);
}

/** The error the series throws on a grid with a gap, its stack cut to the app's frames. */
function seriesGapError(ymd: Ymd): Error {
  const grid = [chileCalendarAddDays(ymd, -2), ymd];
  const account = (db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1`).get() as { id: number } | undefined)?.id;
  if (account == null) throw new Error("demo server error: no account");
  let thrown: unknown = null;
  try {
    nodeValueSeriesOnGrid([{ account_id: account }], grid, "clp", { netsLinkedCards: false });
  } catch (e) {
    thrown = e;
  }
  if (!(thrown instanceof Error) || thrown.stack == null) throw new Error("demo server error: the node-value series took a grid with a gap");
  const [head, ...frames] = thrown.stack.split("\n");
  // The frames down to the series' entry point: below it is the generator's own context (its transaction, its loop).
  const entry = frames.findIndex((f) => f.includes(" nodeValueSeriesOnGrid ("));
  if (entry < 0) throw new Error("demo server error: the stack does not pass through nodeValueSeriesOnGrid");
  const kept = frames.slice(0, entry + 1).filter((f) => f.includes(repoRoot) && !f.includes("/node_modules/"));
  thrown.stack = [head, ...kept.map((f) => f.split(repoRoot).join(NEUTRAL_ROOT))].join("\n");
  return thrown;
}

/** Records the error's occurrences on the afternoon of {@link demoErrorDay}; returns its condition key. */
export function writeDemoServerError(today: Ymd, r: Rng): string {
  const ymd = demoErrorDay(today);
  const err = seriesGapError(ymd);
  const key = runtimeErrorConditionKey(errorSignature(DEMO_ERROR_SITE, err).hash);
  const before = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
  const first = dateAtTimeZoneWallClock(ymd, 15, r.int(0, 59), "America/Santiago");
  const times = r.int(3, 6);
  for (let i = 0; i < times; i++) {
    recordRuntimeError(DEMO_ERROR_SITE, err, { now: new Date(first.getTime() + i * r.int(2, 9) * 60_000), immediate: true });
  }
  const at = sqliteUtcText(first);
  db.prepare(`UPDATE app_messages SET created_at = ? WHERE id > ? AND condition_key = ?`).run(at, before, key);
  db.prepare(`UPDATE runtime_error_signatures SET notified_at = ? WHERE hash = ?`).run(at, key.slice("error:".length));
  return key;
}
