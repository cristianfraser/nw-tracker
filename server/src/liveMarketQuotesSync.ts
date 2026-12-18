import { listWatchlistEquitySeriesKeys, syncWatchlistFromApp } from "./watchlist.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { equityMarketKind, marketQuoteCurrency } from "./equityQuote.js";
import { fetchYahooLiveQuote, yahooBarYmdFromUnix } from "./equityYahooEod.js";
import {
  fetchYahooLivePairRate,
  fetchYahooLiveUsdClpPerUsd,
  liveFxPairForYahooSymbol,
  liveFxPairs,
  shouldUseLivePairQuote,
  type LiveFxPair,
} from "./fxLive.js";
import { fxDayDueYmd } from "./forexDay.js";
import { printEntersInterbankWindow } from "./fxObservadoFrame.js";
import { syncYahooFxUsdFromYahoo, yahooFxUsdSyncDue } from "./fxYahooEodSync.js";
import { dropKeyVariantAffected, publishLiveInputChange } from "./cacheRegistry.js";
import { recordYahooSplits } from "./equitySplitsSync.js";
import { listEquitySplits, splitLikeMoveError } from "./equitySplits.js";
import { OFF_HOURS_KEY_SUFFIX, offHoursLiveInputKey, offHoursPricesEnabled, type OffHoursSession } from "./offHoursPrices.js";
import {
  getLatestLiveEquityQuoteRow,
  getLatestOffHoursEquityQuoteRow,
  getLatestLiveFxQuoteRow,
  getLatestLivePairQuoteRow,
  insertLiveMarketQuote,
  pruneLiveMarketQuotes,
} from "./liveMarketQuotesDb.js";
import { LIVE_FX_SYMBOL } from "./liveMarketQuotesConfig.js";
import { maxFxDateOnOrBefore } from "./sbifSyncDb.js";
import { storedPairRate } from "./rates.js";
import {
  clearMarketSymbolFetchError,
  recordMarketSymbolFetchError,
} from "./marketSymbols.js";
import { noteLiveQuoteFailure, noteLiveQuoteSuccess, settleLiveQuoteConditions } from "./liveQuoteConditions.js";
import { priorMarketSessionYmd, requireMarket } from "./marketSession.js";
import { reportRuntimeError } from "./runtimeErrors.js";

const stmtEodPrior = db.prepare(
  `SELECT close FROM equity_daily WHERE ticker = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`
);
const stmtEodOnDate = db.prepare(
  `SELECT close FROM equity_daily WHERE ticker = ? AND trade_date = ?`
);

export type LiveQuoteSyncTickerResult = {
  ticker: string;
  ok: boolean;
  /** True when this poll changed the effective quote (new value, or no fresh row existed). */
  changed?: boolean;
  error?: string;
};

export type LiveFxSyncResult = { ok: boolean; rows: number; changed: boolean; error?: string };

export type LiveMarketQuotesSyncResult = {
  equities: LiveQuoteSyncTickerResult[];
  /** USD/CLP (the live dollar, with its `fx_daily` close and mirror). */
  fx: LiveFxSyncResult;
  /** Every other live pair (EUR/USD), by pair key (`EUR_USD`). */
  fx_pairs: ({ pair: string; wrote_close: boolean } & LiveFxSyncResult)[];
  pruned: number;
  /** True when any quote/fx value changed — dashboard aggregation caches were invalidated. */
  values_changed: boolean;
};

/** Effective-quote change: no fresh prior row (readers were on EOD fallback) or a new value. */
function quoteValueChanged(prev: { value: number } | null, nextValue: number): boolean {
  return prev == null || prev.value !== nextValue;
}

function equityTickersForLiveSync(): string[] {
  syncWatchlistFromApp();
  return listWatchlistEquitySeriesKeys();
}

/**
 * The previous close of a market with a session calendar (NYSE, London): the source's figure,
 * else the stored bar of the prior session, else the last stored bar before the session.
 */
function priorCloseForLiveSession(
  ticker: string,
  sessionYmd: string,
  yahooPrior: number | null,
  priorSessionYmd: (ymd: string) => string | null
): number | null {
  if (yahooPrior != null && Number.isFinite(yahooPrior) && yahooPrior > 0) {
    return yahooPrior;
  }
  const priorYmd = priorSessionYmd(sessionYmd);
  if (priorYmd == null) return null;
  const row = stmtEodOnDate.get(ticker, priorYmd) as { close: number } | undefined;
  if (row != null && Number.isFinite(row.close)) return row.close;
  return (stmtEodPrior.get(ticker, sessionYmd) as { close: number } | undefined)?.close ?? null;
}

function priorCloseForLiveNonSession(
  ticker: string,
  sessionYmd: string,
  yahooPrior: number | null
): number | null {
  if (yahooPrior != null && Number.isFinite(yahooPrior) && yahooPrior > 0) {
    return yahooPrior;
  }
  return (stmtEodPrior.get(ticker, sessionYmd) as { close: number } | undefined)?.close ?? null;
}

type LiveEquityObservation = {
  price: number;
  /** The source's previous close, or null to read it from the stored closes. */
  previous_close: number | null;
  session_ymd: string;
  /** When the price traded (ISO UTC). */
  traded_at: string;
};

const stmtEodPriorRow = db.prepare(
  `SELECT trade_date, close FROM equity_daily WHERE ticker = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`
);

/**
 * Stores one equity observation; true when it changed the effective quote. A price that moves
 * like a split nobody recorded (×1.6 or more from the previous stored close, which is
 * split-adjusted) throws instead: valued against the old share count it would read as a crash
 * (SOXX 2026-11-05, a 3-for-1 Yahoo did not list). The readers keep the previous close.
 */
function writeEquityLiveQuote(ticker: string, live: LiveEquityObservation, fetchedAt: string): boolean {
  const kind = equityMarketKind(ticker);
  assertNoUnrecordedSplit(ticker, live.session_ymd, live.price);
  // On a split's ex-date the source's previous close may still be pre-split: read the stored one.
  const yahooPrior = listEquitySplits(ticker).some((s) => s.ex_date === live.session_ymd) ? null : live.previous_close;
  // A market labelled by session reads the prior session's close; one labelled by calendar day the prior stored close.
  const prior =
    requireMarket(kind).day_basis === "session"
      ? priorCloseForLiveSession(ticker, live.session_ymd, yahooPrior, (d) => priorMarketSessionYmd(kind, d))
      : priorCloseForLiveNonSession(ticker, live.session_ymd, yahooPrior);
  const changed = quoteValueChanged(getLatestLiveEquityQuoteRow(ticker), live.price);
  insertLiveMarketQuote({
    symbol: ticker.toUpperCase(),
    kind: "equity",
    value: live.price,
    currency: marketQuoteCurrency(ticker),
    session_ymd: live.session_ymd,
    previous_value: prior,
    fetched_at: fetchedAt,
    price_session: "regular",
    traded_at: live.traded_at,
  });
  clearMarketSymbolFetchError(ticker, "live");
  noteLiveQuoteSuccess({ kind: "equity", symbol: ticker });
  return changed;
}

/** A price that moves like a split nobody recorded (see {@link writeEquityLiveQuote}) throws. */
function assertNoUnrecordedSplit(ticker: string, sessionYmd: string, price: number): void {
  const ref = stmtEodPriorRow.get(ticker, sessionYmd) as { trade_date: string; close: number } | undefined;
  if (ref) {
    const err = splitLikeMoveError(ticker, sessionYmd, price, { ymd: ref.trade_date, close: ref.close });
    if (err) throw new Error(err);
  }
}

type FetchedEquityLiveQuote =
  | { ticker: string; live: Awaited<ReturnType<typeof fetchYahooLiveQuote>> }
  | { ticker: string; error: string };

/** A live fetch or write of an equity failed: its stored error, and its streak (`liveQuoteConditions.ts`). */
function recordEquityLiveFailure(ticker: string, msg: string, at: Date): void {
  recordMarketSymbolFetchError(ticker, "live", msg, at);
  noteLiveQuoteFailure({ kind: "equity", symbol: ticker }, at, msg);
}

function equityLiveQuoteFailure(ticker: string, e: unknown, at: Date): LiveQuoteSyncTickerResult {
  const msg = e instanceof Error ? e.message : String(e);
  recordEquityLiveFailure(ticker, msg, at);
  return { ticker, ok: false, error: msg.slice(0, 200) };
}

/** One ticker's live quote from Yahoo; nothing is written yet (see {@link writeEquityLiveQuotes}). */
async function fetchOneEquityLiveQuote(ticker: string, now: Date): Promise<FetchedEquityLiveQuote> {
  try {
    return { ticker, live: await fetchYahooLiveQuote(ticker) };
  } catch (e) {
    const failed = equityLiveQuoteFailure(ticker, e, now);
    return { ticker, error: failed.error! };
  }
}

/**
 * Writes the fetched quotes and drops what read a moved one in one synchronous step: a request
 * served in between would otherwise read the new rows beside caches built on the old ones (the
 * value map then disagreed with the bucket cards, 2026-11-18).
 */
function writeEquityLiveQuotes(fetched: readonly FetchedEquityLiveQuote[], fetchedAt: string): LiveQuoteSyncTickerResult[] {
  const results = fetched.map((f): LiveQuoteSyncTickerResult => {
    if ("error" in f) return { ticker: f.ticker, ok: false, error: f.error };
    try {
      recordYahooSplits(f.ticker, f.live.splits);
      return { ticker: f.ticker, ok: true, changed: writeEquityLiveQuote(f.ticker, f.live, fetchedAt) };
    } catch (e) {
      return equityLiveQuoteFailure(f.ticker, e, new Date(fetchedAt));
    }
  });
  const moved = results.filter((r) => r.changed === true).map((r) => r.ticker);
  if (moved.length > 0) publishLiveQuoteChanges(fetchedAt, moved, [], false);
  return results;
}

function priorFxDailyClpPerUsd(beforeDate: string): number | null {
  return (
    db
      .prepare(`SELECT clp_per_usd FROM fx_daily WHERE date < ? ORDER BY date DESC LIMIT 1`)
      .get(beforeDate) as { clp_per_usd: number } | undefined
  )?.clp_per_usd ?? null;
}

/** The stored `fx_daily` close (fx day ended, or weekend) mirrored into the live table. */
function mirrorFxDailyToLiveQuotes(fetchedAt: string): { rows: number; changed: boolean } {
  const today = chileCalendarTodayYmd();
  const fx = storedPairRate("usd", "clp", today);
  if (fx == null) {
    return { rows: 0, changed: false };
  }
  const prior = priorFxDailyClpPerUsd(fx.date);
  const changed = quoteValueChanged(getLatestLiveFxQuoteRow(), fx.mid);
  insertLiveMarketQuote({
    symbol: LIVE_FX_SYMBOL,
    kind: "fx",
    value: fx.mid,
    currency: null,
    session_ymd: fx.date,
    previous_value: prior,
    fetched_at: fetchedAt,
  });
  return { rows: 1, changed };
}

/**
 * First closed tick after the fx day end writes the day's close (`fx_daily`, write-once) from the
 * same quote the open ticks were storing — so the value readers froze on is the value history keeps.
 */
async function catchUpFxDailyIfMissingDueSession(now: Date): Promise<{ rows: number; error?: string }> {
  const due = yahooFxUsdSyncDue(now);
  const latest = maxFxDateOnOrBefore(due);
  if (latest != null && latest >= due) return { rows: 0 };

  try {
    const result = await syncYahooFxUsdFromYahoo({ now });
    return { rows: result.rows, error: result.skipped };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { rows: 0, error: msg.slice(0, 200) };
  }
}

type FxSyncOutcome = {
  rows: number;
  changed: boolean;
  /** `fx_daily` rows were written (the day's close): not a live-only change. */
  wroteFxDaily?: boolean;
  error?: string;
};

async function mirrorFxDailyWithCatchUp(now: Date, fetchedAt: string): Promise<FxSyncOutcome> {
  const catchUp = await catchUpFxDailyIfMissingDueSession(now);
  // New fx_daily rows shift EOD conversions even when the mirrored live value is unchanged.
  const catchUpChanged = catchUp.rows > 0;
  try {
    const mirror = mirrorFxDailyToLiveQuotes(fetchedAt);
    if (mirror.changed || catchUpChanged) {
      publishLiveQuoteChanges(fetchedAt, [], [LIVE_FX_SYMBOL], catchUpChanged);
    }
    return {
      rows: mirror.rows,
      changed: mirror.changed || catchUpChanged,
      wroteFxDaily: catchUpChanged,
      error: catchUp.error,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (catchUpChanged) publishLiveQuoteChanges(fetchedAt, [], [LIVE_FX_SYMBOL], true);
    return { rows: catchUp.rows, changed: catchUpChanged, wroteFxDaily: catchUpChanged, error: msg.slice(0, 200) };
  }
}

/** Stores one live USD/CLP observation; true when it changed the effective rate. */
function writeLiveFxQuote(
  live: { clp_per_usd: number; session_ymd: string; previous_clp_per_usd: number | null },
  fetchedAt: string
): boolean {
  const prior =
    live.previous_clp_per_usd ??
    priorFxDailyClpPerUsd(live.session_ymd) ??
    storedPairRate("usd", "clp", live.session_ymd)?.mid ??
    null;
  const changed = quoteValueChanged(getLatestLiveFxQuoteRow(), live.clp_per_usd);
  insertLiveMarketQuote({
    symbol: LIVE_FX_SYMBOL,
    kind: "fx",
    value: live.clp_per_usd,
    currency: null,
    session_ymd: live.session_ymd,
    previous_value: prior,
    fetched_at: fetchedAt,
  });
  noteLiveQuoteSuccess({ kind: "fx", pair: LIVE_FX_SYMBOL });
  // Inside the interbank window every print (a re-stamp too) moves the day's running average,
  // which the Risky Norris proxy reads as its fx leg: report it, or caches split across it.
  return changed || printEntersInterbankWindow(new Date(fetchedAt));
}

async function syncLiveFxQuote(now: Date, fetchedAt: string, skipLiveFetch: boolean): Promise<FxSyncOutcome> {
  if (shouldUseLivePairQuote(LIVE_FX_SYMBOL, now)) {
    // The price stream carries the live rate: nothing to fetch (the stream keeps its row fresh).
    if (skipLiveFetch) return { rows: 0, changed: false };
    try {
      const live = await fetchYahooLiveUsdClpPerUsd(now);
      const changed = writeLiveFxQuote(live, fetchedAt);
      if (changed) publishLiveQuoteChanges(fetchedAt, [], [LIVE_FX_SYMBOL], false);
      return { rows: 1, changed };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      noteLiveQuoteFailure({ kind: "fx", pair: LIVE_FX_SYMBOL }, now, msg);
      console.warn(`live-quotes:sync — Yahoo CLP=X failed (${msg}); falling back to fx_daily EOD`);
      const fallback = await mirrorFxDailyWithCatchUp(now, fetchedAt);
      return { ...fallback, error: msg.slice(0, 200) };
    }
  }

  return mirrorFxDailyWithCatchUp(now, fetchedAt);
}

/**
 * A write moved a price: publish the change for the client's stamp and drop the aggregates that
 * read it (`publishLiveInputChange`): `live_market_quotes` is not in the change log, so cached
 * aggregations that baked today's live marks (bucket totals, overview live point, current-month
 * perf rows) would keep serving the old price.
 * `live_tail`: only `live_market_quotes` was written, which no historical mark reads, so the
 * cached per-account daily mark series survive — a rebuilt daily view re-prices just today.
 * Only the aggregates that read a moved price go (`cacheDependencies.ts`): a crypto move at
 * night leaves the card ledger, the mortgage and the liabilities' consolidation cached. A write
 * of the day's `fx_daily` close drops everything a tick can reach.
 */
function publishLiveQuoteChanges(
  fetchedAt: string,
  changedTickers: readonly string[],
  fxChanged: readonly string[],
  wroteStoredClose: boolean
): void {
  publishLiveInputChange(fetchedAt, wroteStoredClose ? { all: true } : { tickers: changedTickers, fx: fxChanged });
}

const stmtFxRatePrior = db.prepare(
  `SELECT mid FROM fx_rates WHERE base = ? AND quote = ? AND date < ? ORDER BY date DESC LIMIT 1`
);
const stmtFxRateOnDate = db.prepare(`SELECT 1 FROM fx_rates WHERE base = ? AND quote = ? AND date = ?`);
const stmtLatestPairRowAnyAge = db.prepare(
  `SELECT value, session_ymd FROM live_market_quotes WHERE symbol = ? AND kind = 'fx' ORDER BY fetched_at DESC LIMIT 1`
);
const insFxRateIfMissing = db.prepare(
  `INSERT OR IGNORE INTO fx_rates (base, quote, date, mid, source) VALUES (?, ?, ?, ?, ?)`
);

/** Stores one live observation of a pair other than USD/CLP; true when it changed the effective rate. */
function writeLivePairQuote(
  pair: LiveFxPair,
  live: { rate: number; session_ymd: string; previous_rate: number | null },
  fetchedAt: string
): boolean {
  const prior =
    live.previous_rate ??
    (stmtFxRatePrior.get(pair.base, pair.quote, live.session_ymd) as { mid: number } | undefined)?.mid ??
    null;
  const changed = quoteValueChanged(getLatestLivePairQuoteRow(pair.key), live.rate);
  insertLiveMarketQuote({
    symbol: pair.key,
    kind: "fx",
    value: live.rate,
    currency: null,
    session_ymd: live.session_ymd,
    previous_value: prior,
    fetched_at: fetchedAt,
  });
  noteLiveQuoteSuccess({ kind: "fx", pair: pair.key });
  return changed;
}

/**
 * The first tick after a pair's fx day end writes the day's close into `fx_rates` (write-once,
 * like `fx_daily`): the last live rate of that session, the value readers froze on. A session
 * with no live row (the machine asleep at the day end) is left to the daily Yahoo bar
 * (`fxPairsSync.ts`), which never revises a stored day either. Returns whether a row was written.
 */
export function writeLivePairDayCloseIfMissing(pair: LiveFxPair, now: Date): boolean {
  const due = fxDayDueYmd(now);
  if (stmtFxRateOnDate.get(pair.base, pair.quote, due) != null) return false;
  const last = stmtLatestPairRowAnyAge.get(pair.key) as { value: number; session_ymd: string } | undefined;
  if (last == null || last.session_ymd !== due || !(last.value > 0)) return false;
  return insFxRateIfMissing.run(pair.base, pair.quote, due, last.value, `live:${pair.yahooSymbol}`).changes > 0;
}

/** One pair other than USD/CLP: its live rate while the fx day is open, else its day close. */
async function syncLivePairQuote(
  pair: LiveFxPair,
  now: Date,
  fetchedAt: string,
  skipLiveFetch: boolean
): Promise<{ pair: string; wrote_close: boolean } & LiveFxSyncResult> {
  const liveDay = shouldUseLivePairQuote(pair.key, now);
  try {
    if (liveDay) {
      // The price stream carries it: nothing to fetch (the stream keeps its row fresh).
      if (skipLiveFetch) return { pair: pair.key, ok: true, rows: 0, changed: false, wrote_close: false };
      const live = await fetchYahooLivePairRate(pair, now);
      const changed = writeLivePairQuote(pair, live, fetchedAt);
      if (changed) publishLiveQuoteChanges(fetchedAt, [], [pair.key], false);
      return { pair: pair.key, ok: true, rows: 1, changed, wrote_close: false };
    }
    const wrote = writeLivePairDayCloseIfMissing(pair, now);
    if (wrote) publishLiveQuoteChanges(fetchedAt, [], [pair.key], true);
    return { pair: pair.key, ok: true, rows: wrote ? 1 : 0, changed: wrote, wrote_close: wrote };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Only a live fetch counts toward `live-quote:<pair>`; a day close that could not be written is not one.
    if (liveDay) noteLiveQuoteFailure({ kind: "fx", pair: pair.key }, now, msg);
    console.warn(`live-quotes:sync — Yahoo ${pair.yahooSymbol} failed (${msg}); readers keep its stored close`);
    return { pair: pair.key, ok: false, rows: 0, changed: false, wrote_close: false, error: msg.slice(0, 200) };
  }
}

/** One price from the stream (`yahooPriceStream.ts`), already in its session. */
export type StreamQuote = {
  symbol: string;
  price: number;
  timeMs: number;
  previousClose: number | null;
};

/**
 * Writes prices the stream delivered — the same rows, change test and invalidation as a poll.
 * A quote equal to the stored one only refreshes its row (it stays live for readers) and
 * invalidates nothing. A pair's Yahoo symbol (`CLP=X`, `EURUSD=X`) is its live rate.
 */
export function writeStreamQuotes(
  quotes: readonly StreamQuote[],
  now = new Date()
): { changedTickers: string[]; fxChanged: string[] } {
  const fetchedAt = now.toISOString();
  const changedTickers: string[] = [];
  const fxChanged = new Set<string>();
  for (const q of quotes) {
    const pair = liveFxPairForYahooSymbol(q.symbol);
    if (pair != null) {
      // A poll dates a live rate by the Chile day it was read on (`fetchYahooLivePairRate`).
      const sessionYmd = chileWallClockAt(now).ymd;
      const changed =
        pair.key === LIVE_FX_SYMBOL
          ? writeLiveFxQuote(
              { clp_per_usd: q.price, session_ymd: sessionYmd, previous_clp_per_usd: q.previousClose },
              fetchedAt
            )
          : writeLivePairQuote(pair, { rate: q.price, session_ymd: sessionYmd, previous_rate: q.previousClose }, fetchedAt);
      if (changed) fxChanged.add(pair.key);
      continue;
    }
    let changed: boolean;
    try {
      changed = writeEquityLiveQuote(
        q.symbol,
        {
          price: q.price,
          previous_close: q.previousClose,
          session_ymd: yahooBarYmdFromUnix(q.symbol, Math.floor(q.timeMs / 1000)),
          traded_at: new Date(q.timeMs).toISOString(),
        },
        fetchedAt
      );
    } catch (e) {
      recordEquityLiveFailure(q.symbol, e instanceof Error ? e.message : String(e), now);
      continue;
    }
    if (changed) changedTickers.push(q.symbol);
  }
  if (changedTickers.length > 0 || fxChanged.size > 0) {
    publishLiveQuoteChanges(fetchedAt, changedTickers, [...fxChanged], false);
  }
  return { changedTickers, fxChanged: [...fxChanged] };
}

/** One off-hours trade from the stream: a NYSE stock in its pre, post or overnight window. */
export type StreamOffHoursQuote = StreamQuote & {
  session: OffHoursSession;
  /** The trade date it counts toward: its own day pre / post, the next trading day overnight. */
  sessionYmd: string;
};

/**
 * Writes off-hours trades as their own rows (`price_session`, `traded_at`), apart from the
 * regular session's: no regular reader sees them. A moved price is announced as the ticker's
 * off-hours input (`SPY@OH`), never the ticker, so only figures built by the setting-on price
 * rule are dropped. The previous close is left to the readers (the stored official close): the
 * stream's change is measured against a close the off-hours sessions do not agree on.
 */
export function writeStreamOffHoursQuotes(quotes: readonly StreamOffHoursQuote[], now = new Date()): { changedTickers: string[] } {
  const fetchedAt = now.toISOString();
  const changedTickers: string[] = [];
  for (const q of quotes) {
    try {
      if (requireMarket(equityMarketKind(q.symbol)).off_hours_quotes !== 1) throw new Error(`off-hours price for ${q.symbol}, not on a market whose off-hours trades are kept`);
      assertNoUnrecordedSplit(q.symbol, q.sessionYmd, q.price);
      const prev = getLatestOffHoursEquityQuoteRow(q.symbol);
      insertLiveMarketQuote({
        symbol: q.symbol.toUpperCase(),
        kind: "equity",
        value: q.price,
        currency: marketQuoteCurrency(q.symbol),
        session_ymd: q.sessionYmd,
        previous_value: null,
        fetched_at: fetchedAt,
        price_session: q.session,
        traded_at: new Date(q.timeMs).toISOString(),
      });
      if (prev == null || prev.value !== q.price) changedTickers.push(q.symbol);
    } catch (e) {
      recordMarketSymbolFetchError(q.symbol, "live", e instanceof Error ? e.message : String(e));
    }
  }
  if (changedTickers.length > 0) {
    const keys = changedTickers.map(offHoursLiveInputKey);
    // With the setting off nothing a response shows read these rows, so a published move would
    // only drop entries of unknown inputs and refetch input-less queries: the trades are announced
    // to nobody, and only the setting-on copy the warmer's slow lane keeps drops what read them
    // (else a switch serves rows priced on older trades beside a headline on the newest).
    if (offHoursPricesEnabled()) {
      publishLiveInputChange(fetchedAt, { tickers: keys, fx: [] });
    } else {
      dropKeyVariantAffected(OFF_HOURS_KEY_SUFFIX, { tickers: new Set(keys), fx: new Set(), syncDimming: false, mode: false });
    }
  }
  return { changedTickers };
}

export type LiveMarketQuotesSyncOptions = {
  /** Tickers the price stream covers right now: not fetched (`yahooPriceStream.ts`). */
  skipTickers?: ReadonlySet<string>;
  /** Live pairs (keys: `USD_CLP`, `EUR_USD`) the stream covers: not fetched while the fx day is open. */
  skipLiveFxPairs?: ReadonlySet<string>;
};

/**
 * Fetch Yahoo live quotes for all equity/crypto symbols, catch up Yahoo FX EOD if needed, mirror FX, prune old rows.
 * Only the scheduler and `npm run live-quotes:sync` should call this.
 */
export async function syncAllLiveMarketQuotes(
  now = new Date(),
  options: LiveMarketQuotesSyncOptions = {}
): Promise<LiveMarketQuotesSyncResult> {
  const fetchedAt = now.toISOString();
  const allTickers = equityTickersForLiveSync();
  const tickers = allTickers.filter((t) => !options.skipTickers?.has(t.toUpperCase()));
  const streamed = allTickers.length - tickers.length;
  // Every write below drops what read it in the same synchronous step (no await between a
  // row and its invalidation), so a request served while the poll awaits a fetch never reads
  // new rows beside caches built on the old ones.
  const fetched: FetchedEquityLiveQuote[] = [];
  for (const ticker of tickers) fetched.push(await fetchOneEquityLiveQuote(ticker, now));
  const equities = writeEquityLiveQuotes(fetched, fetchedAt);

  const fxSync = await syncLiveFxQuote(now, fetchedAt, options.skipLiveFxPairs?.has(LIVE_FX_SYMBOL) === true);
  const otherPairs: LiveMarketQuotesSyncResult["fx_pairs"] = [];
  for (const pair of liveFxPairs()) {
    if (pair.key === LIVE_FX_SYMBOL) continue;
    otherPairs.push(await syncLivePairQuote(pair, now, fetchedAt, options.skipLiveFxPairs?.has(pair.key) === true));
  }
  const fxRows = fxSync.rows;
  const fxError = fxSync.error;

  const pruned = pruneLiveMarketQuotes();
  const failed = equities.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.warn(
      `live-quotes:sync — ${failed.length}/${equities.length} ticker(s) failed: ${failed.map((f) => `${f.ticker} (${f.error})`).join("; ")}`
    );
  }
  const okCount = equities.filter((r) => r.ok).length;

  const fxChanged = [...(fxSync.changed ? [LIVE_FX_SYMBOL] : []), ...otherPairs.filter((p) => p.changed).map((p) => p.pair)];
  // Already published, each where it was written.
  const valuesChanged = equities.some((r) => r.changed === true) || fxChanged.length > 0;

  console.log(
    `live-quotes:sync — equities ${okCount}/${equities.length}${streamed > 0 ? ` (${streamed} on the stream)` : ""}, fx ${fxRows} row(s)${shouldUseLivePairQuote(LIVE_FX_SYMBOL, now) ? (options.skipLiveFxPairs?.has(LIVE_FX_SYMBOL) ? " (on the stream)" : " (Yahoo CLP=X)") : " (Yahoo EOD fx_daily)"}, ${otherPairs.map((p) => `, ${p.pair} ${p.rows} row(s)${p.wrote_close ? " (day close)" : ""}`).join("")}, pruned ${pruned}${valuesChanged ? ", aggregations invalidated" : ""}`
  );

  // What this poll watches: every live-synced ticker (held or watchlisted) and every live pair.
  try {
    settleLiveQuoteConditions(now, new Set([...allTickers.map((t) => t.toUpperCase()), ...liveFxPairs().map((p) => p.key)]));
  } catch (e) {
    reportRuntimeError("live-quote:settle", e);
  }

  return {
    equities,
    fx: { ok: !fxError, rows: fxRows, changed: fxSync.changed, error: fxError },
    fx_pairs: otherPairs,
    pruned,
    values_changed: valuesChanged,
  };
}
