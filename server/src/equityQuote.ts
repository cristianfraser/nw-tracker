import { db } from "./db.js";
import { noteLiveTickerRead, noteOffHoursModeRead } from "./cacheDependencies.js";
import {
  getLatestLiveEquityQuoteRow,
  getLatestOffHoursEquityQuoteRow,
  type LiveMarketQuoteRow,
} from "./liveMarketQuotesDb.js";
import { offHoursVariantActive, type OffHoursSession } from "./offHoursPrices.js";
import { liveQuotesMaxAgeMs } from "./liveMarketQuotesConfig.js";
import { quoteCurrencyLabel, requireMarketSymbol, type MarketQuoteCurrency } from "./marketSymbols.js";
import { isAfterMarketClose, isMarketSessionOpen, marketPhase, marketDisplaySessionYmd, marketLocalInstant, marketPriceDayYmd, marketSessionTimes, marketWallClock, NYSE, priorMarketSessionYmd, requireMarket, utcTodayYmd, type MarketId } from "./marketSession.js";

/** A ticker's market: an id of the `markets` table (`marketSession.ts`). */
export type EquityMarketKind = MarketId;

/** The currency a held instrument is priced in: a code of `currencies` (never an index). */
export type EquityQuoteCurrency = string;

/**
 * The currency `ticker`'s price is quoted in — or null for an index level — as the instrument
 * registry states it (`market_symbols`); an unregistered ticker throws, whatever its spelling.
 * Single source of truth: sync writers stamp this into `equity_daily.currency` /
 * `live_market_quotes.currency`, and readers fail fast on a stored mismatch.
 */
export function marketQuoteCurrency(ticker: string): MarketQuoteCurrency {
  return requireMarketSymbol(ticker).quote_currency;
}

/**
 * {@link marketQuoteCurrency} for a price that is money — a holding, a trade, a dividend, a
 * composite constituent. An index has no currency to value it in, so it throws.
 */
export function equityQuoteCurrency(ticker: string): EquityQuoteCurrency {
  const currency = marketQuoteCurrency(ticker);
  if (currency == null) {
    throw new Error(`${ticker} is an index (its level has no currency), not something that can be held or priced in money`);
  }
  return currency;
}

export type EquityQuoteSource = "live" | "eod";

export type ResolvedEquityQuote = {
  price: number;
  currency: MarketQuoteCurrency;
  trade_date: string;
  source: EquityQuoteSource;
  previous_close: number | null;
  delta_pct: number | null;
  /** Set when the price is an off-hours trade (`equityOffHoursTodayQuote`); absent otherwise. */
  session?: OffHoursSession;
  /** The off-hours trade's time (ISO), with `session`. */
  traded_at?: string;
  /** With `session`: the session whose official close `previous_close` is. */
  official_session_ymd?: string;
};

const stmtEodClose = db.prepare(
  `SELECT trade_date, close, currency FROM equity_daily WHERE ticker = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT 1`
);
const stmtEodCloseOnDate = db.prepare(
  `SELECT trade_date, close, currency FROM equity_daily WHERE ticker = ? AND trade_date = ?`
);
const stmtEodPrior = db.prepare(
  `SELECT close FROM equity_daily WHERE ticker = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`
);

function percentChange(live: number, prior: number | null | undefined): number | null {
  if (prior == null || !Number.isFinite(prior) || prior === 0 || !Number.isFinite(live)) return null;
  return ((live - prior) / prior) * 100;
}

function utcCalendarPrevYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! - 1)).toISOString().slice(0, 10);
}

function requireStoredQuoteCurrency(ticker: string, stored: string | null): MarketQuoteCurrency {
  const expected = marketQuoteCurrency(ticker);
  if (stored !== expected) {
    throw new Error(
      `equity quote currency mismatch for ${ticker}: stored '${quoteCurrencyLabel(stored)}', expected '${quoteCurrencyLabel(expected)}' (fix equity_daily/live_market_quotes rows)`
    );
  }
  return expected;
}

function eodCloseOnDate(ticker: string, tradeDate: string): number | null {
  const row = stmtEodCloseOnDate.get(ticker, tradeDate) as
    | { trade_date: string; close: number; currency: string | null }
    | undefined;
  if (row == null || !Number.isFinite(row.close)) return null;
  requireStoredQuoteCurrency(ticker, row.currency);
  return row.close;
}

function eodQuote(ticker: string, asOfYmd: string): ResolvedEquityQuote | null {
  const row = stmtEodClose.get(ticker, asOfYmd) as
    | { trade_date: string; close: number; currency: string | null }
    | undefined;
  if (row == null || !Number.isFinite(row.close)) return null;
  const currency = requireStoredQuoteCurrency(ticker, row.currency);
  const prior = (stmtEodPrior.get(ticker, row.trade_date) as { close: number } | undefined)
    ?.close;
  return {
    price: row.close,
    currency,
    trade_date: row.trade_date,
    source: "eod",
    previous_close: prior ?? null,
    delta_pct: percentChange(row.close, prior),
  };
}

function sessionPairEodQuote(
  ticker: string,
  displayYmd: string,
  priorYmd: string | null
): ResolvedEquityQuote | null {
  let price = eodCloseOnDate(ticker, displayYmd);
  let tradeDate = displayYmd;
  if (price == null) {
    const fallback = eodQuote(ticker, displayYmd);
    if (fallback == null) return null;
    price = fallback.price;
    tradeDate = fallback.trade_date;
  }
  const priorClose = priorYmd != null ? eodCloseOnDate(ticker, priorYmd) : null;
  // Fall back to the last bar strictly before the resolved trade_date when the exact prior session
  // has no stored bar (holiday-adjacent gap, thin history, or the demo's weekly cadence) — so the
  // day change is always the change vs the previous available session, never null when a prior exists.
  const priorFromStmt =
    priorClose ??
    (stmtEodPrior.get(ticker, tradeDate) as { close: number } | undefined)?.close ??
    null;
  return {
    price,
    currency: marketQuoteCurrency(ticker),
    trade_date: tradeDate,
    source: "eod",
    previous_close: priorFromStmt ?? null,
    delta_pct: percentChange(price, priorFromStmt),
  };
}

/** A session market's EOD display: its display session's bar against the prior session's. */
function resolveSessionEodQuote(ticker: string, market: MarketId, now: Date): ResolvedEquityQuote | null {
  const displayYmd = marketDisplaySessionYmd(market, now);
  const priorYmd = priorMarketSessionYmd(market, displayYmd);
  return sessionPairEodQuote(ticker, displayYmd, priorYmd);
}

/** UTC display session for crypto when not using live (latest completed UTC day in DB). */
export function cryptoDisplaySessionYmd(ticker: string, now = new Date()): string {
  const completedUtc = utcCalendarPrevYmd(utcTodayYmd(now));
  const row = stmtEodClose.get(ticker, completedUtc) as { trade_date: string } | undefined;
  return row?.trade_date ?? completedUtc;
}

function priorCryptoSessionYmd(ticker: string, displayYmd: string): string | null {
  let cur = utcCalendarPrevYmd(displayYmd);
  for (let i = 0; i < 14; i++) {
    if (eodCloseOnDate(ticker, cur) != null) return cur;
    cur = utcCalendarPrevYmd(cur);
  }
  return null;
}

function resolveCryptoEodQuote(ticker: string, now: Date): ResolvedEquityQuote | null {
  const displayYmd = cryptoDisplaySessionYmd(ticker, now);
  const priorYmd = priorCryptoSessionYmd(ticker, displayYmd);
  return sessionPairEodQuote(ticker, displayYmd, priorYmd);
}

/**
 * The market whose calendar a ticker trades on, as the instrument registry states it
 * (`market_symbols`); an unregistered ticker throws, whatever its spelling — `XYZ.PA` is not
 * Paris until a provider or a declaration says so.
 */
export function equityMarketKind(ticker: string): EquityMarketKind {
  return requireMarketSymbol(ticker).market_kind;
}

/** The market's regular session is open at `now` (a 24/7 market always is). */
export function isEquityRegularSessionOpen(kind: EquityMarketKind, now: Date): boolean {
  return isMarketSessionOpen(kind, now);
}




/**
 * The ticker's session for today has already closed (from its close + grace, `marketSession.ts`:
 * NYSE 16:05 New York, Santiago 17:06 Chile, London 16:31 London). Never true before the open, on
 * the exchange's closed days, or for a 24/7 market (its live window never ends).
 */
export function equitySessionClosedForDay(ticker: string, now = new Date()): boolean {
  return isAfterMarketClose(equityMarketKind(ticker), now);
}



function liveRowToQuote(ticker: string, row: LiveMarketQuoteRow): ResolvedEquityQuote {
  // A NULL currency is an index level: it must be an instrument registered as one.
  const currency = requireStoredQuoteCurrency(ticker, row.currency);
  return {
    price: row.value,
    currency,
    trade_date: row.session_ymd,
    source: "live",
    previous_close: row.previous_value,
    delta_pct: percentChange(row.value, row.previous_value),
  };
}

/** Latest scheduler-persisted live quote (no Yahoo on HTTP paths). */
export function getLiveEquityQuoteFromDb(
  ticker: string,
  maxAgeMs = liveQuotesMaxAgeMs()
): ResolvedEquityQuote | null {
  const row = getLatestLiveEquityQuoteRow(ticker, maxAgeMs);
  if (!row) return null;
  return liveRowToQuote(ticker, row);
}

/**
 * Post-close hold (2026-09-21): between a session's close and the EOD sync landing its bar,
 * today's quote is the session's last stored live print — Yahoo's `regularMarketPrice`
 * re-serves the official close once the session ends, so that print IS the close until the
 * bar exists. Without it the live gate turned off at the close and every reader fell back to
 * the PREVIOUS bar (IPSA read a 0 day P/L from 17:05 until the 17:10 Santiago sync landed;
 * NYSE tickers had the same gap for the minutes between 16:05 and the `stocks_nyse` run).
 * Also held through a lunch break, from the morning's last print. Null before the open, on closed days, for crypto, once the session's bar is stored, or
 * when the last stored print belongs to another session. Freshness is not required: after
 * the close the scheduler keeps re-writing the same close, and a stale print of TODAY's
 * session is still the best evidence there is.
 */
export function equityHeldSessionQuote(ticker: string, now = new Date()): ResolvedEquityQuote | null {
  noteLiveTickerRead(ticker);
  // A lunch break (Tokyo, Hong Kong) holds the morning's last print the same way until the
  // afternoon opens: the live gate is off and no bar exists, so the day would read 0.
  const phase = marketPhase(equityMarketKind(ticker), now);
  if (phase !== "after_close" && phase !== "break") return null;
  const session = equitySessionYmdForTicker(ticker, now);
  if (eodCloseOnDate(ticker, session) != null) return null;
  const row = getLatestLiveEquityQuoteRow(ticker, Number.POSITIVE_INFINITY);
  if (!row || row.session_ymd !== session) return null;
  return liveRowToQuote(ticker, row);
}

/** The instant of the latest official NYSE close at or before `now` (the close of the last session that has closed: 16:00 New York, 13:00 on an early close). */
function latestNyseCloseInstantMs(now: Date): number {
  const ny = marketWallClock(NYSE, now);
  const today = marketSessionTimes(NYSE, ny.ymd);
  const day = today != null && ny.hour * 60 + ny.minute >= today.close ? ny.ymd : priorMarketSessionYmd(NYSE, ny.ymd);
  if (day == null) throw new Error(`no NYSE session found before ${ny.ymd}`);
  const times = marketSessionTimes(NYSE, day);
  if (times == null) throw new Error(`NYSE ${day}: a prior session with no times`);
  return marketLocalInstant(NYSE, day, times.close).getTime();
}

/**
 * Today's off-hours price of a NYSE stock (docs/off-hours-prices-plan.md Phase 3), or null when
 * the official rule applies: the setting is off, the regular session is open
 * (`offHoursVariantActive`), the ticker is not a NYSE one, or no off-hours trade was made after
 * the latest official close. The latest such trade is held through the weekend and a holiday,
 * flagged with its session. `previous_close` is the latest official close before the trade —
 * the trade's own session for a post-market trade, else the session before the trade's
 * (`session_ymd`; overnight counts toward the next trading day) — from its bar, else that
 * session's last regular print (its bar not synced yet), else null; `official_session_ymd` names
 * that session. Its change is then the off-hours move alone, beside the regular session's.
 *
 * The gate reports what it would read whatever it decides: the setting (`$mode`) for every NYSE
 * ticker, and the off-hours trade (`<TICKER>@OH`) while the off-hours variant is active.
 */
export function equityOffHoursTodayQuote(
  ticker: string,
  now = new Date()
): (ResolvedEquityQuote & Required<Pick<ResolvedEquityQuote, "session" | "traded_at" | "official_session_ymd">>) | null {
  if (requireMarket(equityMarketKind(ticker)).off_hours_quotes !== 1) return null;
  noteOffHoursModeRead();
  if (!offHoursVariantActive(now)) return null;
  // The regular price too, whatever this returns: an entry built on an off-hours trade must go
  // when the session's first regular tick moves the price (the edge job drops it at 09:30 too).
  noteLiveTickerRead(ticker);
  const row = getLatestOffHoursEquityQuoteRow(ticker);
  if (!row) return null;
  const tradedMs = Date.parse(row.traded_at);
  if (!Number.isFinite(tradedMs)) throw new Error(`off-hours quote of ${ticker}: unreadable traded_at ${row.traded_at}`);
  if (tradedMs <= latestNyseCloseInstantMs(now)) return null;
  const currency = requireStoredQuoteCurrency(ticker, row.currency);
  const officialYmd = row.price_session === "post" ? row.session_ymd : priorMarketSessionYmd(NYSE, row.session_ymd);
  if (officialYmd == null) throw new Error(`off-hours quote of ${ticker}: no NYSE session before ${row.session_ymd}`);
  let previous: number | null = eodCloseOnDate(ticker, officialYmd);
  if (previous == null) {
    const regular = getLatestLiveEquityQuoteRow(ticker, Number.POSITIVE_INFINITY);
    if (regular && regular.session_ymd === officialYmd) previous = regular.value;
  }
  return {
    price: row.value,
    currency,
    trade_date: row.session_ymd,
    source: "live",
    previous_close: previous,
    delta_pct: percentChange(row.value, previous),
    session: row.price_session,
    traded_at: row.traded_at,
    official_session_ymd: officialYmd,
  };
}

/** Whether `asOfYmd` is the active session and we should prefer stored live quotes over DB EOD. */
export function shouldUseLiveEquityQuote(ticker: string, asOfYmd: string, now = new Date()): boolean {
  // The gate reports the ticker whatever it decides: a cached figure that read the stored close
  // before the open must go when the session's first tick moves the price (`cacheDependencies.ts`).
  noteLiveTickerRead(ticker);
  const market = equityMarketKind(ticker);
  if (asOfYmd < marketPriceDayYmd(market, now)) return false;
  return isMarketSessionOpen(market, now);
}

/**
 * The day a "today" price of the ticker is labelled with (`marketPriceDayYmd`: the session label,
 * the Chile calendar day for Santiago, the UTC day for crypto).
 */
export function equitySessionYmdForTicker(ticker: string, now = new Date()): string {
  return marketPriceDayYmd(equityMarketKind(ticker), now);
}

/**
 * EOD display day by the market's `day_basis`: a session market's display session (the prior
 * close before the open, the same-day close after it); a Chile-calendar market the Chile day
 * (just after midnight Chile, New York's session still reads yesterday, and same-day units and
 * marks would be missed); a 24/7 market its latest completed UTC day on file.
 */
export function equityDisplaySessionYmd(ticker: string, now = new Date()): string {
  const market = equityMarketKind(ticker);
  switch (requireMarket(market).day_basis) {
    case "session":
      return marketDisplaySessionYmd(market, now);
    case "chile_calendar":
      return marketPriceDayYmd(market, now);
    case "utc":
      return cryptoDisplaySessionYmd(ticker, now);
  }
}

/**
 * Quote-currency price for MTM / marquee: stored live quote during session when requested
 * (after the close, the session's held print until its bar lands — `equityHeldSessionQuote`);
 * otherwise last EOD. With `offHours`, today's off-hours trade first (`equityOffHoursTodayQuote`).
 */
export function resolveEquityQuote(
  ticker: string,
  asOfYmd: string,
  opts?: { preferLive?: boolean; now?: Date; offHours?: boolean }
): ResolvedEquityQuote | null {
  const now = opts?.now ?? new Date();
  const preferLive = opts?.preferLive ?? false;
  // A reader that shows today's price as a holding does (the watchlist, the benchmark row) takes
  // the off-hours trade when the setting picks it; the Risky Norris proxy reads official closes (its off-hours overlay is `rnProxyOffHours.ts`).
  if (preferLive && opts?.offHours && asOfYmd >= equitySessionYmdForTicker(ticker, now)) {
    const offHours = equityOffHoursTodayQuote(ticker, now);
    if (offHours) return offHours;
  }
  const useLive = preferLive && shouldUseLiveEquityQuote(ticker, asOfYmd, now);

  if (useLive) {
    const live = getLiveEquityQuoteFromDb(ticker);
    if (live) return live;
  }
  if (preferLive && asOfYmd >= equitySessionYmdForTicker(ticker, now)) {
    const held = equityHeldSessionQuote(ticker, now);
    if (held) return held;
  }

  const market = equityMarketKind(ticker);
  switch (requireMarket(market).day_basis) {
    case "session":
      return resolveSessionEodQuote(ticker, market, now);
    case "chile_calendar":
      // The latest bar on or before the Chile day (on-or-before absorbs its holidays), against the bar before it.
      return eodQuote(ticker, marketPriceDayYmd(market, now));
    case "utc":
      return resolveCryptoEodQuote(ticker, now);
  }
}

/** Synchronous EOD-only close in the ticker's quote currency (historical month-ends). */
export function equityCloseEod(ticker: string, asOfYmd: string): number | null {
  return eodQuote(ticker, asOfYmd)?.price ?? null;
}

/** The official close dated exactly `tradeDate` (no earlier bar), or null. */
export function equityCloseOnDate(ticker: string, tradeDate: string): number | null {
  return eodCloseOnDate(ticker, tradeDate);
}

/** No-op: live quotes are persisted in `live_market_quotes` (cleared on EOD sync is unnecessary). */
export function clearEquityLiveQuoteCache(): void {
  /* retained for callers after equity EOD sync */
}
