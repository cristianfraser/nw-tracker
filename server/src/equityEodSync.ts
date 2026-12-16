import { upsertEquityDailySeries } from "./brokerageEquityMtm.js";
import {
  listWatchlistCryptoTickersForEodSync,
  listWatchlistLondonTickersForEodSync,
  listWatchlistNyseTickersForEodSync,
  listWatchlistSantiagoTickersForEodSync,
} from "./watchlist.js";
import {
  chileCalendarAddDays,
  chileWallClockAt,
  dateAtTimeZoneWallClock,
  type ChileWallClock,
} from "./chileDate.js";
import { db } from "./db.js";
import { equityMarketKind } from "./equityQuote.js";
import { insertEquityDividendsIfMissing } from "./equityDividends.js";
import { COINGECKO_CRYPTO_TICKERS, fetchCoinGeckoRecentDailyCloses } from "./equityCoinGeckoEod.js";
import {
  fetchYahooNyseEodForSync,
  fetchYahooRecentDailyCloses,
  fetchYahooRecentDailyClosesWithDividends,
  fetchYahooRecentDailyClosesWithMeta,
  type EodCloseSeries,
} from "./equityYahooEod.js";
import { recordYahooSplits } from "./equitySplitsSync.js";
import { checkYahooSeriesCurrency } from "./priceProviders/yahoo.js";
import { isChileBusinessDay, priorChileBusinessDayYmd } from "./marketHolidays.js";
import { clearEquityLiveQuoteCache } from "./equityQuote.js";
import { NYSE, type WallClock, isAfterMarketClose, isMarketTradingDay, marketSessionYmd, marketWallClock, priorMarketSessionYmd, utcTodayYmd } from "./marketSession.js";

/** Evening crypto EOD sync window (America/Santiago). */
export const CRYPTO_EOD_SYNC_AFTER_HOUR_CHILE = 23;
export const CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE = 55;

const stmtLatestEodTradeDate = db.prepare(
  `SELECT trade_date FROM equity_daily WHERE ticker = ? ORDER BY trade_date DESC LIMIT 1`
);

/** The coins the crypto EOD source prices (CoinGecko's adapter knows them by their Yahoo-style ticker). */
export const EQUITY_CRYPTO_TICKERS: readonly string[] = COINGECKO_CRYPTO_TICKERS;

export function latestEquityEodTradeDate(ticker: string): string | null {
  const row = stmtLatestEodTradeDate.get(ticker) as { trade_date: string } | undefined;
  const d = row?.trade_date?.trim();
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

/** All NYSE account tickers have `equity_daily` through `sessionYmd`. */
export function equityNyseEodCaughtUp(sessionYmd: string): boolean {
  const tickers = listWatchlistNyseTickersForEodSync();
  if (tickers.length === 0) return true;
  return tickers.every((ticker) => {
    const latest = latestEquityEodTradeDate(ticker);
    return latest != null && latest >= sessionYmd;
  });
}

/** All Bolsa de Santiago account tickers have `equity_daily` through `chileYmd`. */
export function equitySantiagoEodCaughtUp(chileYmd: string): boolean {
  const tickers = listWatchlistSantiagoTickersForEodSync();
  if (tickers.length === 0) return true;
  return tickers.every((ticker) => {
    const latest = latestEquityEodTradeDate(ticker);
    return latest != null && latest >= chileYmd;
  });
}

/** All London Stock Exchange account tickers have `equity_daily` through `londonYmd`. */
export function equityLondonEodCaughtUp(londonYmd: string): boolean {
  const tickers = listWatchlistLondonTickersForEodSync();
  if (tickers.length === 0) return true;
  return tickers.every((ticker) => {
    const latest = latestEquityEodTradeDate(ticker);
    return latest != null && latest >= londonYmd;
  });
}

/** All crypto import tickers have `equity_daily` through `utcYmd`. */
export function equityCryptoEodCaughtUp(utcYmd: string): boolean {
  return listWatchlistCryptoTickersForEodSync().every((ticker) => {
    const latest = latestEquityEodTradeDate(ticker);
    return latest != null && latest >= utcYmd;
  });
}

/**
 * NYSE session whose EOD bar must be in DB now (null before 16:05 ET or on NYSE holidays/weekends).
 */
export function equityEodNyseSyncDue(now: Date = new Date()): string | null {
  const ny = marketWallClock(NYSE, now);
  if (!isMarketTradingDay(NYSE, ny.ymd)) return null;
  if (!isAfterMarketClose(NYSE, now)) return null;
  return marketSessionYmd(NYSE, now);
}

/**
 * The NYSE session whose close a `stocks_nyse` run reads: today's from 16:05 New York, otherwise
 * the last closed session (carry-over — before the close, overnight, a weekend or a holiday). A
 * session's close is not settled when the row first lands (`equityNyseEodSettledSessionYmd`), so a
 * run after midnight New York still asks about the evening's session.
 */
export function equityEodNyseDueSessionYmd(now: Date = new Date()): string {
  const due = equityEodNyseSyncDue(now);
  if (due != null) return due;
  const ny = marketWallClock(NYSE, now);
  if (!isMarketTradingDay(NYSE, ny.ymd)) return marketSessionYmd(NYSE, now);
  const prior = priorMarketSessionYmd(NYSE, ny.ymd);
  if (prior == null) throw new Error(`No NYSE session before ${ny.ymd}`);
  return prior;
}

/**
 * Bolsa de Santiago EOD sync window (America/Santiago). The `.SN` live window in
 * `equityQuote.ts` ends at 17:05 and the resolver then reads the stored bar, so the day's bar
 * is due right after it.
 */
export const SANTIAGO_EOD_SYNC_AFTER_HOUR_CHILE = 17;
export const SANTIAGO_EOD_SYNC_AFTER_MINUTE_CHILE = 10;

export function isSantiagoEodSyncWindow(cl: ChileWallClock): boolean {
  return (
    cl.hour > SANTIAGO_EOD_SYNC_AFTER_HOUR_CHILE ||
    (cl.hour === SANTIAGO_EOD_SYNC_AFTER_HOUR_CHILE && cl.minute >= SANTIAGO_EOD_SYNC_AFTER_MINUTE_CHILE)
  );
}

/**
 * Chile business day whose Bolsa de Santiago EOD bar must be in `equity_daily` now: today from
 * 17:10 Chile, otherwise the last closed Chile session (carry-over — a missed evening stays due
 * through the night and across weekends / Chilean holidays until the bar lands). The NYSE
 * calendar plays no part: while `.SN` rode the `stocks_nyse` source, a US holiday that is a
 * Chilean business day (2026-09-07, Labor Day) left the day's close unsynced until the next
 * NYSE session, so the position sat on Friday's bar with a zero day change.
 */
export function equityEodSantiagoSyncDue(now: Date = new Date()): string | null {
  const cl = chileWallClockAt(now);
  if (isChileBusinessDay(cl.ymd) && isSantiagoEodSyncWindow(cl)) return cl.ymd;
  return priorChileBusinessDayYmd(cl.ymd);
}

/**
 * London Stock Exchange EOD sync window (Europe/London). The `.L` live window ends at 16:30
 * (the `london` row of `markets`) and the held print carries the close until the bar lands, so the day's
 * bar is due ten minutes after the close.
 */
export const LONDON_EOD_SYNC_AFTER_HOUR_LONDON = 16;
export const LONDON_EOD_SYNC_AFTER_MINUTE_LONDON = 40;

export function isLondonEodSyncWindow(lon: WallClock): boolean {
  return (
    lon.hour > LONDON_EOD_SYNC_AFTER_HOUR_LONDON ||
    (lon.hour === LONDON_EOD_SYNC_AFTER_HOUR_LONDON && lon.minute >= LONDON_EOD_SYNC_AFTER_MINUTE_LONDON)
  );
}

/**
 * LSE trading day whose EOD bar must be in `equity_daily` now: London today from 16:40 London,
 * otherwise the last closed LSE session (carry-over — a missed evening stays due through the
 * night and across weekends / UK bank holidays until the bar lands). The Chile and NYSE
 * calendars play no part: a UK bank holiday that is a business day everywhere else is not due,
 * and a Chilean holiday the LSE trades on is.
 */
export function equityEodLondonSyncDue(now: Date = new Date()): string | null {
  const lon = marketWallClock("london", now);
  if (isMarketTradingDay("london", lon.ymd) && isLondonEodSyncWindow(lon)) return lon.ymd;
  return priorMarketSessionYmd("london", lon.ymd);
}

export function isCryptoEodSyncWindow(cl: ChileWallClock): boolean {
  return (
    cl.hour > CRYPTO_EOD_SYNC_AFTER_HOUR_CHILE ||
    (cl.hour === CRYPTO_EOD_SYNC_AFTER_HOUR_CHILE && cl.minute >= CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE)
  );
}

/** UTC calendar day at a Chile wall-clock instant (not the due EOD close for that evening). */
export function utcYmdAtChileWallClock(chileYmd: string, hour: number, minute: number): string {
  const at = dateAtTimeZoneWallClock(chileYmd, hour, minute, "America/Santiago");
  return utcTodayYmd(at);
}

/** Last completed UTC calendar day relative to `now` (in-progress UTC day excluded). */
export function cryptoCompletedUtcYmd(now: Date = new Date()): string {
  return chileCalendarAddDays(utcTodayYmd(now), -1);
}

/**
 * UTC day whose crypto EOD must be in `equity_daily` now, or null if not due.
 * Due is always the last **completed** UTC day; never the in-progress UTC calendar day.
 */
export function cryptoEodDueUtcYmd(cl: ChileWallClock, now: Date = new Date()): string | null {
  if (isCryptoEodSyncWindow(cl)) return cryptoCompletedUtcYmd(now);
  const nowMins = cl.hour * 60 + cl.minute;
  const dueMins = CRYPTO_EOD_SYNC_AFTER_HOUR_CHILE * 60 + CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE;
  if (nowMins >= dueMins) return null;
  const prevChile = chileCalendarAddDays(cl.ymd, -1);
  const dueUtc = chileCalendarAddDays(
    utcYmdAtChileWallClock(prevChile, CRYPTO_EOD_SYNC_AFTER_HOUR_CHILE, CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE),
    -1
  );
  return equityCryptoEodCaughtUp(dueUtc) ? null : dueUtc;
}

/** Sync-log dates for crypto EOD: due bar and its UTC predecessor. */
export function cryptoEodChangeLogDates(dueUtcYmd: string): { oldDate: string; newDate: string } {
  return { oldDate: chileCalendarAddDays(dueUtcYmd, -1), newDate: dueUtcYmd };
}

/** Drop bars dated after `maxTradeDate` — an in-progress session must never be stored as a close. */
export function capEodSeriesToMaxTradeDate(series: EodCloseSeries, maxTradeDate: string): EodCloseSeries {
  const dates: string[] = [];
  const closes: number[] = [];
  for (let i = 0; i < series.dates.length; i++) {
    const d = series.dates[i]!;
    if (d > maxTradeDate) continue;
    dates.push(d);
    closes.push(series.closes[i]!);
  }
  return { dates, closes };
}

export type EquityEodSyncResult = {
  ticker: string;
  rows: number;
  skipped?: string;
  /** NYSE: last trade date returned by Yahoo (after meta enrichment). */
  yahooLatestDate?: string | null;
  /** NYSE: session whose EOD bar must be in DB. */
  dueSessionYmd?: string | null;
  /** NYSE: latest trade date in DB after upsert. */
  dbLatestDate?: string | null;
  /** NYSE: the due session's row came from chart meta (the bar has no close yet). */
  usedMetaClose?: boolean;
  /**
   * NYSE: Yahoo's daily bar for the due session carries its own close, so the stored row is the
   * settled close. Until then the row holds Yahoo's chart meta price, which right after the bell
   * can be a print from before the closing auction (SPY 721.19 vs the official 721.14 on
   * 2026-12-07, revised at ~16:35 New York; the bar filled overnight).
   */
  dueSessionSettled?: boolean;
  /** NYSE: due session still missing from DB after upsert. */
  stillMissingDueSession?: boolean;
  /** NYSE / London: a fetched dividend disagreed with the stored one (`equity_dividends` is write-once). */
  dividendError?: string;
};

/** Sync-log note when NYSE EOD fetch did not fully catch up. */
export function describeEquityNyseEodSyncNote(r: EquityEodSyncResult): string | null {
  if (r.skipped) return `${r.ticker}: skip (${r.skipped})`;
  if (r.dividendError) return `${r.ticker}: dividends (${r.dividendError})`;
  if (r.usedMetaClose && r.dueSessionYmd) {
    return `${r.ticker}: ${r.dueSessionYmd} close not settled yet (Yahoo's daily bar has no close; stored the chart meta price)`;
  }
  if (r.stillMissingDueSession && r.dueSessionYmd) {
    const yahoo = r.yahooLatestDate ?? "—";
    const db = r.dbLatestDate ?? "—";
    return `${r.ticker}: still missing ${r.dueSessionYmd} (Yahoo ${yahoo}, DB ${db})`;
  }
  return null;
}

/** Drop in-progress UTC day bars from a daily series before crypto EOD upsert. */
export function capCryptoEodSeriesToCompletedUtcDay(series: EodCloseSeries, now: Date = new Date()): EodCloseSeries {
  return capEodSeriesToMaxTradeDate(series, cryptoCompletedUtcYmd(now));
}

/**
 * Upsert recent Yahoo daily closes into `equity_daily` for the given tickers.
 * NYSE tickers: bars through the session `equityEodNyseDueSessionYmd` names (today's from 16:05
 * New York, else the last closed one); the due session's row comes from the chart meta while its
 * bar has no close, and the result says whether the bar's own close was there (`dueSessionSettled`).
 * Santiago tickers: bars through the due Chile session (`equityEodSantiagoSyncDue`) — Yahoo's
 * daily series carries the in-progress bar during the session, so a forced run before the close
 * must not store it as that day's close.
 * London tickers: the same capped shape on the LSE session (`equityEodLondonSyncDue`), with
 * Yahoo's dividends and splits written as for NYSE, after the quote-currency check.
 */
export async function syncEquityEodFromYahoo(
  tickers: readonly string[],
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  const now = opts?.now ?? new Date();
  const dryRun = opts?.dryRun ?? false;
  const out: EquityEodSyncResult[] = [];

  for (const ticker of tickers) {
    const kind = equityMarketKind(ticker);
    if (kind === "nyse") {
      const dueSessionYmd = equityEodNyseDueSessionYmd(now);
      try {
        const fetch = await fetchYahooNyseEodForSync(ticker, { dueSessionYmd, now, days: 21 });
        // A split first: the bars below are post-split, and the stored ones must be too.
        if (!dryRun) recordYahooSplits(ticker, fetch.splits, now);
        // Before the close (a carry-over run) Yahoo's series ends on today's in-progress bar.
        const series = capEodSeriesToMaxTradeDate(fetch.series, dueSessionYmd);
        const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
        let dividendError: string | undefined;
        if (!dryRun) {
          try {
            insertEquityDividendsIfMissing(ticker, fetch.dividends);
          } catch (e) {
            dividendError = (e instanceof Error ? e.message : String(e)).slice(0, 160);
          }
        }
        const dbLatestDate = latestEquityEodTradeDate(ticker);
        out.push({
          ticker,
          rows,
          ...(dividendError ? { dividendError } : {}),
          yahooLatestDate: series.dates[series.dates.length - 1] ?? null,
          dueSessionYmd,
          usedMetaClose: fetch.usedMetaClose,
          dueSessionSettled: fetch.dueSessionBarClosed,
          dbLatestDate,
          stillMissingDueSession: dbLatestDate == null || dbLatestDate < dueSessionYmd,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        out.push({
          ticker,
          rows: 0,
          skipped: msg.slice(0, 120),
          dueSessionYmd,
          dueSessionSettled: false,
          dbLatestDate: latestEquityEodTradeDate(ticker),
        });
      }
      continue;
    }

    if (kind === "santiago") {
      const dueSessionYmd = equityEodSantiagoSyncDue(now);
      if (dueSessionYmd == null) {
        out.push({ ticker, rows: 0, skipped: "santiago_session_not_due" });
        continue;
      }
      try {
        const fetched = await fetchYahooRecentDailyClosesWithMeta(ticker, 21);
        if (!dryRun) recordYahooSplits(ticker, fetched.splits, now);
        const series = capEodSeriesToMaxTradeDate(fetched.series, dueSessionYmd);
        const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
        const dbLatestDate = latestEquityEodTradeDate(ticker);
        out.push({
          ticker,
          rows,
          yahooLatestDate: series.dates[series.dates.length - 1] ?? null,
          dueSessionYmd,
          dbLatestDate,
          stillMissingDueSession: dbLatestDate == null || dbLatestDate < dueSessionYmd,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        out.push({
          ticker,
          rows: 0,
          skipped: msg.slice(0, 120),
          dueSessionYmd,
          dbLatestDate: latestEquityEodTradeDate(ticker),
        });
      }
      continue;
    }

    if (kind === "london") {
      const dueSessionYmd = equityEodLondonSyncDue(now);
      if (dueSessionYmd == null) {
        out.push({ ticker, rows: 0, skipped: "london_session_not_due" });
        continue;
      }
      try {
        const fetched = await fetchYahooRecentDailyClosesWithDividends(ticker, 21);
        checkYahooSeriesCurrency(ticker, fetched.meta);
        if (!dryRun) recordYahooSplits(ticker, fetched.splits, now);
        const series = capEodSeriesToMaxTradeDate(fetched.series, dueSessionYmd);
        const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
        let dividendError: string | undefined;
        if (!dryRun) {
          try {
            insertEquityDividendsIfMissing(ticker, fetched.dividends);
          } catch (e) {
            dividendError = (e instanceof Error ? e.message : String(e)).slice(0, 160);
          }
        }
        const dbLatestDate = latestEquityEodTradeDate(ticker);
        out.push({
          ticker,
          rows,
          ...(dividendError ? { dividendError } : {}),
          yahooLatestDate: series.dates[series.dates.length - 1] ?? null,
          dueSessionYmd,
          dbLatestDate,
          stillMissingDueSession: dbLatestDate == null || dbLatestDate < dueSessionYmd,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        out.push({
          ticker,
          rows: 0,
          skipped: msg.slice(0, 120),
          dueSessionYmd,
          dbLatestDate: latestEquityEodTradeDate(ticker),
        });
      }
      continue;
    }

    if (kind !== "crypto24") throw new Error(`no end-of-day route for the market ${kind}`);
    try {
      const series = capCryptoEodSeriesToCompletedUtcDay(await fetchYahooRecentDailyCloses(ticker, 21), now);
      const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
      out.push({ ticker, rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.push({ ticker, rows: 0, skipped: msg.slice(0, 120) });
    }
  }

  if (!dryRun) clearEquityLiveQuoteCache();
  return out;
}

/** `stocks_nyse` source: NYSE-listed account tickers only (`.SN` has its own source below). */
export function syncStocksNyseFromYahoo(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  return syncEquityEodFromYahoo(listWatchlistNyseTickersForEodSync(), opts);
}

/** `stocks_santiago` source: Bolsa de Santiago tickers on the Chile calendar (`equityEodSantiagoSyncDue`). */
export function syncStocksSantiagoFromYahoo(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  return syncEquityEodFromYahoo(listWatchlistSantiagoTickersForEodSync(), opts);
}

/** `stocks_london` source: London Stock Exchange tickers on the LSE calendar (`equityEodLondonSyncDue`). */
export function syncStocksLondonFromYahoo(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  return syncEquityEodFromYahoo(listWatchlistLondonTickersForEodSync(), opts);
}

/** Upsert recent CoinGecko daily USD closes into `equity_daily` for BTC-USD / ETH-USD. */
export async function syncCryptoEodFromCoinGecko(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  const now = opts?.now ?? new Date();
  const dryRun = opts?.dryRun ?? false;
  const out: EquityEodSyncResult[] = [];

  for (const ticker of listWatchlistCryptoTickersForEodSync()) {
    try {
      let series = await fetchCoinGeckoRecentDailyCloses(ticker, 30);
      series = capCryptoEodSeriesToCompletedUtcDay(series, now);
      const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
      out.push({ ticker, rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.push({ ticker, rows: 0, skipped: msg.slice(0, 120) });
    }
  }

  if (!dryRun) clearEquityLiveQuoteCache();
  return out;
}

/** Persisted NYSE session marker: only when all NYSE account tickers are caught up through that session. */
export function equityEodNyseStateYmd(now = new Date()): string | null {
  const due = equityEodNyseSyncDue(now);
  if (due != null) return equityNyseEodCaughtUp(due) ? due : null;
  const last = marketSessionYmd(NYSE, now);
  return equityNyseEodCaughtUp(last) ? last : null;
}

/**
 * Persisted NYSE settled marker: the session every NYSE ticker's result read from Yahoo's own
 * daily bar (not the chart meta), or null when any is not settled. No NYSE ticker: the due
 * session.
 */
export function equityNyseEodSettledSessionYmd(results: readonly EquityEodSyncResult[], now = new Date()): string | null {
  const due = equityEodNyseDueSessionYmd(now);
  const nyse = results.filter((r) => equityMarketKind(r.ticker) === "nyse");
  if (listWatchlistNyseTickersForEodSync().some((t) => !nyse.some((r) => r.ticker === t))) return null;
  for (const r of nyse) {
    if (r.dueSessionYmd !== due || r.dueSessionSettled !== true || r.stillMissingDueSession !== false) return null;
  }
  return due;
}

/** Persisted crypto UTC-day marker: only when BTC/ETH data are caught up through last completed UTC day. */
export function equityEodCryptoStateYmd(now = new Date()): string | null {
  const completed = cryptoCompletedUtcYmd(now);
  return equityCryptoEodCaughtUp(completed) ? completed : null;
}
