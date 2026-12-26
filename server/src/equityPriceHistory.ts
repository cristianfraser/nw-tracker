/**
 * Whether a stock position's price history reaches back to its first movement. A position the
 * broker's mail just created (or one whose earlier shares a person stated with their purchase day)
 * can start before every stored close of its ticker: for a New York stock the whole stretch is then
 * read at the next live-quotes tick (`equityPositionHistoryFetch.ts`), and by any end-of-day run
 * ({@link equityEodLookbackDays}); another market's is not read back by any sync (Santiago:
 * `npm run backfill:bolsa-santiago-eod`). Until then the position holds money on days with no price.
 * That is a state, not bad data: the daily series leaves those days unvalued and the position's row
 * says so ({@link equityPriceHistoryMissingFrom}).
 */
import { equityTickerForAccount } from "./accountEquityTicker.js";
import { db } from "./db.js";

/** The sync's ordinary reach back from today, in calendar days. */
export const EQUITY_EOD_RECENT_DAYS = 21;
/** Days asked for before the first movement, so its own day has a close even on a holiday. */
const EQUITY_EOD_HISTORY_MARGIN_DAYS = 7;

export function firstMovementDayOfTicker(ticker: string): string | null {
  const row = db
    .prepare(
      `SELECT MIN(substr(m.occurred_on, 1, 10)) AS day
       FROM accounts a
       JOIN movements m ON a.id IN (m.account_id, m.from_account_id, m.to_account_id)
       WHERE a.equity_ticker = ?`
    )
    .get(ticker) as { day: string | null };
  return row.day;
}

function hasCloseOnOrBefore(ticker: string, day: string): boolean {
  return db.prepare(`SELECT 1 FROM equity_daily WHERE ticker = ? AND trade_date <= ? LIMIT 1`).get(ticker, day) !== undefined;
}

/**
 * The calendar days the end-of-day sync reads for `ticker`: the recent ones, or back to a week
 * before the first movement of a position that holds it while no stored close is that old.
 */
export function equityEodLookbackDays(ticker: string, now: Date): number {
  const first = firstMovementDayOfTicker(ticker);
  if (first == null || hasCloseOnOrBefore(ticker, first)) return EQUITY_EOD_RECENT_DAYS;
  const sinceFirst = Math.ceil((now.getTime() - Date.parse(`${first}T00:00:00Z`)) / 86_400_000);
  return Math.max(EQUITY_EOD_RECENT_DAYS, sinceFirst + EQUITY_EOD_HISTORY_MARGIN_DAYS);
}

/**
 * The first movement day of a stock position whose ticker has no stored close that old: its price
 * history has not been loaded that far yet. Null for a position whose history covers it, and for
 * any account that is not a stock.
 */
export function equityPriceHistoryMissingFrom(accountId: number): string | null {
  const ticker = equityTickerForAccount(accountId);
  if (ticker == null) return null;
  const first = firstMovementDayOfTicker(ticker);
  return first == null || hasCloseOnOrBefore(ticker, first) ? null : first;
}
