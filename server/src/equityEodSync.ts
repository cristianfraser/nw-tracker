import { upsertEquityDailySeries } from "./brokerageEquityMtm.js";
import {
  listWatchlistCryptoTickersForEodSync,
  listWatchlistMarketTickersForEodSync,
  listWatchlistNyseTickersForEodSync,
} from "./watchlist.js";
import {
  chileCalendarAddDays,
  dateAtTimeZoneWallClock,
  type ChileWallClock,
} from "./chileDate.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";
import { db } from "./db.js";
import { equityEodLookbackDays } from "./equityPriceHistory.js";
import { equityMarketKind } from "./equityQuote.js";
import { insertEquityDividendsIfMissing } from "./equityDividends.js";
import { COINGECKO_CRYPTO_TICKERS, fetchCoinGeckoRecentDailyCloses } from "./equityCoinGeckoEod.js";
import {
  fetchYahooNyseEodForSync,
  fetchYahooRecentDailyCloses,
  enrichEodSeriesFromMeta,
  fetchYahooRecentDailyClosesWithDividends,
  fetchYahooRecentDailyClosesWithMeta,
  type EodCloseSeries,
} from "./equityYahooEod.js";
import { recordYahooSplits } from "./equitySplitsSync.js";
import { checkYahooSeriesCurrency } from "./priceProviders/yahoo.js";
import { isAfterMarketClose, isAroundTheClockMarket, isMarketTradingDay, marketEodDueMinutes, marketSessionYmd, marketWallClock, NYSE, priorMarketSessionYmd, requireMarket, utcTodayYmd, type MarketId, type WallClock } from "./marketSession.js";
import { marketEodSourceOf } from "./syncSourceIds.js";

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

/** Every watched ticker of a per-market EOD source's market has `equity_daily` through `ymd` (the market's day). */
export function equityMarketEodCaughtUp(market: MarketId, ymd: string): boolean {
  const tickers = listWatchlistMarketTickersForEodSync(market);
  if (tickers.length === 0) return true;
  return tickers.every((ticker) => {
    const latest = latestEquityEodTradeDate(ticker);
    return latest != null && latest >= ymd;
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
 * A per-market EOD source's window on the market's own day: from the session's close plus the
 * market's EOD lag (`marketEodDueMinutes`: Santiago 17:10 Chile, London 16:40 — 12:40 on a half
 * day). The live window ends at the close and the held print carries it until the bar lands.
 */
export function isMarketEodSyncWindow(market: MarketId, local: Pick<WallClock, "ymd" | "hour" | "minute">): boolean {
  const due = marketEodDueMinutes(market, local.ymd);
  return due != null && local.hour * 60 + local.minute >= due;
}

/**
 * The session of a per-market EOD source whose bar must be in `equity_daily` now: the market's
 * today once its EOD is due, else its last closed session (carry-over — a missed evening stays due
 * through the night and across its weekends and holidays until the bar lands). Only the market's
 * own calendar plays a part: while `.SN` rode the `stocks_nyse` source, a US holiday that is a
 * Chilean business day (2026-09-07, Labor Day) left the day's close unsynced until the next NYSE
 * session; a UK bank holiday is not due in London, and a Chilean holiday the LSE trades on is.
 */
export function equityEodMarketSyncDue(market: MarketId, now: Date = new Date()): string | null {
  const local = marketWallClock(market, now);
  if (isMarketTradingDay(market, local.ymd) && isMarketEodSyncWindow(market, local)) return local.ymd;
  return priorMarketSessionYmd(market, local.ymd);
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
 * A per-market EOD source's tickers (Santiago, London, …): bars through the market's due session
 * (`equityEodMarketSyncDue`) — Yahoo's daily series carries the in-progress bar during the session,
 * so a forced run before the close must not store it as that day's close; dividends where the
 * market reads them (`eod_dividends`), after the quote-currency check where it asks for one
 * (`eod_currency_check`).
 */
export async function syncEquityEodFromYahoo(
  tickers: readonly string[],
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodSyncResult[]> {
  return (await fetchEquityEodSync(tickers, opts))();
}

/** The write half of an EOD source: stores what its fetch half read and returns each ticker's result. */
export type EquityEodWrite = () => EquityEodSyncResult[];

/** The fetches of {@link syncEquityEodFromYahoo}; the returned function writes the closes. */
async function fetchEquityEodSync(
  tickers: readonly string[],
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodWrite> {
  const now = opts?.now ?? new Date();
  const dryRun = opts?.dryRun ?? false;
  const slots: EodSlot[] = [];

  // Every ticker is fetched first and written after (`writeEodSlots`): one write, one cache drop.
  for (const ticker of tickers) {
    const kind = equityMarketKind(ticker);
    if (kind === NYSE) {
      const dueSessionYmd = equityEodNyseDueSessionYmd(now);
      const failed = (e: unknown): EquityEodSyncResult => ({
        ticker,
        rows: 0,
        skipped: errorText(e).slice(0, 120),
        dueSessionYmd,
        dueSessionSettled: false,
        dbLatestDate: latestEquityEodTradeDate(ticker),
      });
      try {
        // A position older than every stored close of its ticker has its whole stretch read (`equityPriceHistory.ts`).
        const fetch = await fetchYahooNyseEodForSync(ticker, { dueSessionYmd, now, days: equityEodLookbackDays(ticker, now) });
        // Before the close (a carry-over run) Yahoo's series ends on today's in-progress bar.
        const series = capEodSeriesToMaxTradeDate(fetch.series, dueSessionYmd);
        slots.push({
          failed,
          // A split first: the bars below are post-split, and the stored ones must be too.
          splits: () => recordYahooSplits(ticker, fetch.splits, now),
          write: () => {
            const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
            const dividendError = dryRun ? undefined : insertDividendsNoted(ticker, fetch.dividends);
            const dbLatestDate = latestEquityEodTradeDate(ticker);
            return {
              ticker,
              rows,
              ...(dividendError ? { dividendError } : {}),
              yahooLatestDate: series.dates[series.dates.length - 1] ?? null,
              dueSessionYmd,
              usedMetaClose: fetch.usedMetaClose,
              dueSessionSettled: fetch.dueSessionBarClosed,
              dbLatestDate,
              stillMissingDueSession: dbLatestDate == null || dbLatestDate < dueSessionYmd,
            };
          },
        });
      } catch (e) {
        slots.push({ result: failed(e) });
      }
      continue;
    }

    if (marketEodSourceOf(kind) != null) {
      const dueSessionYmd = equityEodMarketSyncDue(kind, now);
      if (dueSessionYmd == null) {
        slots.push({ result: { ticker, rows: 0, skipped: `${kind}_session_not_due` } });
        continue;
      }
      const flags = requireMarket(kind);
      const failed = (e: unknown): EquityEodSyncResult => ({
        ticker,
        rows: 0,
        skipped: errorText(e).slice(0, 120),
        dueSessionYmd,
        dbLatestDate: latestEquityEodTradeDate(ticker),
      });
      try {
        // Dividends are read where the market declares them (London); the fetch then also asks
        // Yahoo for its splits and dividend events.
        const fetched = flags.eod_dividends
          ? await fetchYahooRecentDailyClosesWithDividends(ticker, 21)
          : { ...(await fetchYahooRecentDailyClosesWithMeta(ticker, 21)), dividends: null };
        if (flags.eod_currency_check) checkYahooSeriesCurrency(ticker, fetched.meta);
        slots.push({
          failed,
          splits: () => recordYahooSplits(ticker, fetched.splits, now),
          write: () => {
            // Where the market's bar stays null for hours after the close (`eod_meta_close`), the
            // closing print stands in until it fills; a later run's bar replaces it.
            const enriched = flags.eod_meta_close
              ? enrichEodSeriesFromMeta(kind, ticker, fetched.series, fetched.meta, dueSessionYmd)
              : { series: fetched.series, usedMetaClose: false };
            const series = capEodSeriesToMaxTradeDate(enriched.series, dueSessionYmd);
            const rows = dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series);
            const dividendError =
              dryRun || fetched.dividends == null ? undefined : insertDividendsNoted(ticker, fetched.dividends);
            const dbLatestDate = latestEquityEodTradeDate(ticker);
            return {
              ticker,
              rows,
              ...(dividendError ? { dividendError } : {}),
              yahooLatestDate: series.dates[series.dates.length - 1] ?? null,
              dueSessionYmd,
              usedMetaClose: enriched.usedMetaClose,
              dbLatestDate,
              stillMissingDueSession: dbLatestDate == null || dbLatestDate < dueSessionYmd,
            };
          },
        });
      } catch (e) {
        slots.push({ result: failed(e) });
      }
      continue;
    }

    if (!isAroundTheClockMarket(kind)) throw new Error(`no end-of-day route for the market ${kind}`);
    const failed = (e: unknown): EquityEodSyncResult => ({ ticker, rows: 0, skipped: errorText(e).slice(0, 120) });
    try {
      const series = capCryptoEodSeriesToCompletedUtcDay(await fetchYahooRecentDailyCloses(ticker, 21), now);
      slots.push({
        failed,
        write: () => ({ ticker, rows: dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series) }),
      });
    } catch (e) {
      slots.push({ result: failed(e) });
    }
  }

  return () => writeEodSlots(slots, dryRun);
}

/** One ticker of an EOD run: its result already (a skip, a failed fetch), or the write still to do. */
type EodSlot =
  | { result: EquityEodSyncResult; write?: undefined; failed?: undefined; splits?: undefined }
  | {
      result?: undefined;
      /** Yahoo's splits, recorded before the closes and kept even when the closes are refused. */
      splits?: () => void;
      write: () => EquityEodSyncResult;
      failed: (e: unknown) => EquityEodSyncResult;
    };

/**
 * The run's writes in one transaction, each ticker's splits and then its closes in savepoints of
 * their own: a ticker whose closes throw (an unrecorded split) is rolled back and skipped alone, its
 * recorded splits kept, as before. Written row by row between
 * fetches, every row's reads applied the change log and dropped the caches again (a demo wake
 * dropped them ~25 times in one sync, under a visitor's cold requests); now the run's rows reach
 * the caches once, when the transaction ends.
 */
function writeEodSlots(slots: readonly EodSlot[], dryRun: boolean): EquityEodSyncResult[] {
  const writeOne = (slot: EodSlot): EquityEodSyncResult => {
    if (slot.result) return slot.result;
    try {
      if (dryRun) return slot.write();
      if (slot.splits) db.transaction(slot.splits)();
      return db.transaction(slot.write)();
    } catch (e) {
      if (!dryRun) forgetRolledBackSavepoint();
      return slot.failed(e);
    }
  };
  if (dryRun || !slots.some((s) => s.write)) return slots.map(writeOne);
  return db.transaction(() => slots.map(writeOne))();
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Store the dividends Yahoo listed; a failure is the result's note, never the ticker's failure. */
function insertDividendsNoted(ticker: string, dividends: Parameters<typeof insertEquityDividendsIfMissing>[1]): string | undefined {
  try {
    insertEquityDividendsIfMissing(ticker, dividends);
    return undefined;
  } catch (e) {
    return errorText(e).slice(0, 160);
  }
}

/** `stocks_nyse` source: NYSE-listed account tickers only (`.SN` has its own source below). */
export function fetchStocksNyseSync(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodWrite> {
  return fetchEquityEodSync(listWatchlistNyseTickersForEodSync(), opts);
}

/** A per-market EOD source (`stocks_<market>`, `MARKET_EOD_SOURCES`): the market's watched tickers on its own calendar (`equityEodMarketSyncDue`). */
export function fetchStocksMarketSync(
  market: MarketId,
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodWrite> {
  return fetchEquityEodSync(listWatchlistMarketTickersForEodSync(market), opts);
}

/** Fetch recent CoinGecko daily USD closes of BTC-USD / ETH-USD; the returned function upserts them into `equity_daily`. */
export async function fetchCryptoEodSync(
  opts?: { dryRun?: boolean; now?: Date }
): Promise<EquityEodWrite> {
  const now = opts?.now ?? new Date();
  const dryRun = opts?.dryRun ?? false;
  const slots: EodSlot[] = [];
  for (const ticker of listWatchlistCryptoTickersForEodSync()) {
    const failed = (e: unknown): EquityEodSyncResult => ({ ticker, rows: 0, skipped: errorText(e).slice(0, 120) });
    try {
      const series = capCryptoEodSeriesToCompletedUtcDay(await fetchCoinGeckoRecentDailyCloses(ticker, 30), now);
      slots.push({
        failed,
        write: () => ({ ticker, rows: dryRun ? series.dates.length : upsertEquityDailySeries(ticker, series) }),
      });
    } catch (e) {
      slots.push({ result: failed(e) });
    }
  }

  return () => writeEodSlots(slots, dryRun);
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
  const nyse = results.filter((r) => equityMarketKind(r.ticker) === NYSE);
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
