/**
 * The table of the one pair that keeps buy and sell rates on file: USD/CLP (`fx_daily_bid_ask`).
 * Readers ask `rates.ts` by pair (`pairBidAskOnOrBefore`, `pairKeepsBidAsk`); this module is the
 * table's rows, its writers and the inference from the mid.
 */
import { db, dbInTransaction } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { requireAt } from "./requireAt.js";

export type FxBidAskRow = {
  date: string;
  buy_clp_per_usd: number;
  sell_clp_per_usd: number;
  source: string;
};

/** Total CLP spread between buy and sell when inferring from Yahoo mid. */
export const FX_BID_ASK_SPREAD_CLP = 4;

const stmtExactDate = db.prepare(
  `SELECT date, buy_clp_per_usd, sell_clp_per_usd, source
   FROM fx_daily_bid_ask WHERE date = ?`
);

const stmtMidOnOrBefore = db.prepare(
  `SELECT clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`
);

const stmtBuyOnOrBefore = db.prepare(
  `SELECT date, buy_clp_per_usd, sell_clp_per_usd, source
   FROM fx_daily_bid_ask WHERE date <= ? ORDER BY date DESC LIMIT 1`
);


const stmtMidRowOnOrBefore = db.prepare(
  `SELECT date, clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`
);

/**
 * Latest bid/ask row on or before `date`. `mid_spread_inferred` rows are just cached
 * `fx_daily` mids ± spread, so when `fx_daily` has a row at the same date or newer, the
 * lookup re-infers from that fresher mid (transiently — nothing is persisted) instead of
 * serving the stale materialized value. Without this, a row materialized weeks ago (or
 * future-dated, e.g. a projected vencimiento) freezes every later conversion at that old
 * rate. Real observed rows (`movement_compra_usd`, manual) are always served as stored.
 */
export function fxBidAskRowOnOrBefore(date: string | null): FxBidAskRow | null {
  if (!date) return null;
  const { row, midRow } = storedRowsOnOrBefore(date);
  const canInferFromMid =
    midRow != null && Number.isFinite(midRow.clp_per_usd) && midRow.clp_per_usd > 0;
  if (row && row.source === "mid_spread_inferred" && canInferFromMid && midRow.date >= row.date) {
    return { date: midRow.date, ...inferBidAskFromMid(midRow.clp_per_usd), source: "mid_spread_inferred" };
  }
  if (!row && canInferFromMid) {
    return { date: midRow.date, ...inferBidAskFromMid(midRow.clp_per_usd), source: "mid_spread_inferred" };
  }
  return row;
}

type MidRow = { date: string; clp_per_usd: number };

/**
 * How many lookups after a write ask for their two rows before the whole tables are read. Every
 * write drops those arrays, so a write path that converts between its writes would read years of
 * rates again for each value (30 times for one imported card line).
 */
export const FX_POINT_LOOKUPS_AFTER_WRITE = 64;

let lookupsAtWriteCount = -1;
let lookupsSinceWrite = 0;

/** This lookup is one of the first since this connection last wrote. */
function fewLookupsSinceWrite(): boolean {
  const writes = dbWriteCount();
  if (writes !== lookupsAtWriteCount) {
    lookupsAtWriteCount = writes;
    lookupsSinceWrite = 0;
  }
  lookupsSinceWrite += 1;
  return lookupsSinceWrite <= FX_POINT_LOOKUPS_AFTER_WRITE;
}

/**
 * The newest stored bid/ask row and the newest mid on or before `date`. Inside a transaction, and
 * for the first lookups after a write, the two rows are asked for, as the statements above; past
 * that both tables are read once per database state, ascending, and searched (every flow converts
 * at its own day's buy rate: thousands of days a build). Dates are ISO days, so text order is day
 * order, as in SQLite.
 */
function storedRowsOnOrBefore(date: string): { row: FxBidAskRow | null; midRow: MidRow | undefined } {
  if (dbInTransaction() || fewLookupsSinceWrite()) {
    return {
      row: (stmtBuyOnOrBefore.get(date) as FxBidAskRow | undefined) ?? null,
      midRow: stmtMidRowOnOrBefore.get(date) as MidRow | undefined,
    };
  }
  const bidAsk = dbStateMemo("fx.bid_ask_rows_asc", 0, () =>
    db.prepare(`SELECT date, buy_clp_per_usd, sell_clp_per_usd, source FROM fx_daily_bid_ask ORDER BY date`).all() as FxBidAskRow[]
  );
  const mids = dbStateMemo("fx.usd_mid_rows_asc", 0, () => db.prepare(`SELECT date, clp_per_usd FROM fx_daily ORDER BY date`).all() as MidRow[]);
  return { row: lastOnOrBefore(bidAsk, date) ?? null, midRow: lastOnOrBefore(mids, date) };
}

/** The last of `rows` (ascending by date) dated on or before `date`. */
function lastOnOrBefore<R extends { date: string }>(rows: readonly R[], date: string): R | undefined {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (requireAt(rows, mid, "rate rows").date <= date) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? rows[lo - 1] : undefined;
}

export function upsertFxBidAskRow(row: FxBidAskRow): void {
  if (row.buy_clp_per_usd < row.sell_clp_per_usd) {
    throw new Error(
      `fx_daily_bid_ask ${row.date}: buy ${row.buy_clp_per_usd} < sell ${row.sell_clp_per_usd}`
    );
  }
  db.prepare(
    `INSERT INTO fx_daily_bid_ask (date, buy_clp_per_usd, sell_clp_per_usd, source)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       buy_clp_per_usd = excluded.buy_clp_per_usd,
       sell_clp_per_usd = excluded.sell_clp_per_usd,
       source = excluded.source`
  ).run(row.date, row.buy_clp_per_usd, row.sell_clp_per_usd, row.source);
}

export function fxBidAskRowOnDate(date: string): FxBidAskRow | null {
  return (stmtExactDate.get(date) as FxBidAskRow | undefined) ?? null;
}

export function midClpPerUsdOnOrBefore(date: string): number | null {
  const row = stmtMidOnOrBefore.get(date) as { clp_per_usd: number } | undefined;
  const v = row?.clp_per_usd;
  return v != null && Number.isFinite(v) && v > 0 ? v : null;
}

/** Buy/sell CLP per USD from Yahoo mid ± half spread (buy > sell). */
export function inferBidAskFromMid(mid: number): { buy_clp_per_usd: number; sell_clp_per_usd: number } {
  if (!Number.isFinite(mid) || mid <= 0) {
    throw new Error(`inferBidAskFromMid: invalid mid ${mid}`);
  }
  const half = FX_BID_ASK_SPREAD_CLP / 2;
  const buy_clp_per_usd = mid + half;
  const sell_clp_per_usd = mid - half;
  if (buy_clp_per_usd < sell_clp_per_usd) {
    throw new Error(`inferBidAskFromMid: buy ${buy_clp_per_usd} < sell ${sell_clp_per_usd}`);
  }
  return { buy_clp_per_usd, sell_clp_per_usd };
}

/** Upsert `mid_spread_inferred` row when no buy rate exists on or before `date`. */
export function materializeInferredBidAskForDate(date: string): FxBidAskRow | null {
  const existing = fxBidAskRowOnDate(date);
  if (existing) return existing;
  const mid = midClpPerUsdOnOrBefore(date);
  if (mid == null) return null;
  const inferred = inferBidAskFromMid(mid);
  const row: FxBidAskRow = {
    date,
    ...inferred,
    source: "mid_spread_inferred",
  };
  upsertFxBidAskRow(row);
  return row;
}
