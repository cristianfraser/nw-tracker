/**
 * The reach-back of a New York position older than every stored close of its ticker
 * (`equityPriceHistory.ts`), run beside the watchlist's history backfill. The `stocks_nyse` source
 * reads the same stretch, but runs only while the latest close is missing or unsettled: a position
 * the mail creates once it is caught up would otherwise wait for the next session's close.
 */
import { invalidateMarketDataAggregations } from "./cacheRegistry.js";
import { chileWallClockAt } from "./chileDate.js";
import { syncEquityEodFromYahoo } from "./equityEodSync.js";
import { EQUITY_EOD_RECENT_DAYS, equityEodLookbackDays, firstMovementDayOfTicker } from "./equityPriceHistory.js";
import { clearMarketSymbolFetchError, recordMarketSymbolFetchError } from "./marketSymbols.js";
import { listWatchlistNyseTickersForEodSync } from "./watchlist.js";

/**
 * One attempt per ticker, first movement and Chile day: a provider with nothing that old (a ticker
 * listed after the movement) must not be asked at every tick, and an earlier movement arriving
 * later the same day is a new question.
 */
const attempted = new Set<string>();

/** Returns how many tickers had their history read. */
export async function ensurePositionEquityHistory(
  now: Date = new Date(),
  tickers: readonly string[] = listWatchlistNyseTickersForEodSync()
): Promise<number> {
  const today = chileWallClockAt(now).ymd;
  const due = tickers.filter((ticker) => {
    if (equityEodLookbackDays(ticker, now) <= EQUITY_EOD_RECENT_DAYS) return false;
    const key = `${today}|${ticker}|${firstMovementDayOfTicker(ticker)}`;
    if (attempted.has(key)) return false;
    attempted.add(key);
    return true;
  });
  if (due.length === 0) return 0;
  // The end-of-day sync's own read and write: splits before closes, all in one transaction.
  const results = await syncEquityEodFromYahoo(due, { now });
  let read = 0;
  for (const r of results) {
    if (r.skipped) {
      recordMarketSymbolFetchError(r.ticker, "history", r.skipped);
      continue;
    }
    // The closes are in, so no later read asks this far back again: a dividend refused here is said now.
    if (r.dividendError) recordMarketSymbolFetchError(r.ticker, "history", `dividends (${r.dividendError})`);
    else clearMarketSymbolFetchError(r.ticker, "history");
    read++;
  }
  if (read > 0) invalidateMarketDataAggregations();
  return read;
}
