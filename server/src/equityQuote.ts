import { db } from "./db.js";
import { chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { isChileBusinessDay, isNyseTradingDay, priorChileBusinessDayYmd, priorLondonSessionYmd, priorNyseSessionYmd } from "./marketHolidays.js";
import {
  isAfterLondonRegularClose,
  isLondonRegularSessionOpen,
  londonDisplaySessionYmd,
  londonSessionYmd,
} from "./londonSession.js";
import {
  isAfterNyseRegularClose,
  isNyseRegularSessionOpen,
  nyseDisplaySessionYmd,
  nyseSessionYmd,
  nyseWallClock,
  utcTodayYmd,
} from "./nyseSession.js";
import { noteLiveTickerRead, noteOffHoursModeRead } from "./cacheDependencies.js";
import {
  getLatestLiveEquityQuoteRow,
  getLatestOffHoursEquityQuoteRow,
  type LiveMarketQuoteRow,
} from "./liveMarketQuotesDb.js";
import { offHoursVariantActive, type OffHoursSession } from "./offHoursPrices.js";
import { liveQuotesMaxAgeMs } from "./liveMarketQuotesConfig.js";
import { quoteCurrencyLabel, requireMarketSymbol, type MarketQuoteCurrency } from "./marketSymbols.js";

export type EquityMarketKind = "nyse" | "santiago" | "london" | "crypto24";

/** Throws at a `kind` no branch handles: every per-market branch ends here, never in a default. */
export function unknownEquityMarketKind(kind: never): never {
  throw new Error(`Unhandled equity market kind ${String(kind)}`);
}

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

function resolveNyseEodQuote(ticker: string, now: Date): ResolvedEquityQuote | null {
  const displayYmd = nyseDisplaySessionYmd(now);
  const priorYmd = priorNyseSessionYmd(displayYmd);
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

/** The market kind's regular session is open at `now` (crypto trades around the clock). */
export function isEquityRegularSessionOpen(kind: EquityMarketKind, now: Date): boolean {
  switch (kind) {
    case "crypto24":
      return true;
    case "santiago":
      return isSantiagoRegularSessionOpen(now);
    case "london":
      return isLondonRegularSessionOpen(now);
    case "nyse":
      return isNyseRegularSessionOpen(now);
    default:
      return unknownEquityMarketKind(kind);
  }
}

/**
 * Bolsa de Santiago regular session ≈ 09:30–17:05 Chile wall clock on Chile business days
 * (weekdays minus `CHILE_CLOSED_YMD`; the NYSE calendar plays no part).
 * Approximate on purpose: live rows are additionally freshness-gated by `liveQuotesMaxAgeMs`.
 */
export function isSantiagoRegularSessionOpen(now: Date): boolean {
  const cl = chileWallClockAt(now);
  if (!isChileBusinessDay(cl.ymd)) return false;
  const mins = cl.hour * 60 + cl.minute;
  return mins >= 9 * 60 + 30 && mins <= 17 * 60 + 5;
}

/**
 * The Bolsa de Santiago session a live day reads (`liveDayAnchor.ts`): today's from its open
 * (09:30 Chile) on, before it the previous Chile business day's, on a closed day the last one.
 * For the live day only: which bar a Santiago price reads stays `equityDisplaySessionYmd`'s.
 */
export function santiagoDisplaySessionYmd(now: Date = new Date()): string {
  const cl = chileWallClockAt(now);
  if (isChileBusinessDay(cl.ymd) && cl.hour * 60 + cl.minute >= 9 * 60 + 30) return cl.ymd;
  const prior = priorChileBusinessDayYmd(cl.ymd);
  if (prior == null) throw new Error(`no Chile business day before ${cl.ymd}`);
  return prior;
}

/** Bolsa de Santiago session of Chile today has ended (after 17:05 Chile on a Chile business day). */
function isAfterSantiagoRegularClose(now: Date): boolean {
  const cl = chileWallClockAt(now);
  if (!isChileBusinessDay(cl.ymd)) return false;
  return cl.hour * 60 + cl.minute > 17 * 60 + 5;
}

/**
 * The ticker's session for today has already closed (NYSE after 16:05 New York, Santiago after
 * 17:05 Chile, London after 16:30 London, each on its own trading days). Never true before the
 * open, on the exchange's closed days, or for crypto (24/7 — its live window never ends).
 */
export function equitySessionClosedForDay(ticker: string, now = new Date()): boolean {
  const kind = equityMarketKind(ticker);
  switch (kind) {
    case "crypto24":
      return false;
    case "santiago":
      return isAfterSantiagoRegularClose(now);
    case "london":
      return isAfterLondonRegularClose(now);
    case "nyse":
      return isAfterNyseRegularClose(now);
    default:
      return unknownEquityMarketKind(kind);
  }
}

/**
 * Santiago EOD display: latest `equity_daily` bar ≤ Chile today (on-or-before absorbs
 * Chilean holidays), prior = previous stored bar.
 */
function resolveSantiagoEodQuote(ticker: string, now: Date): ResolvedEquityQuote | null {
  return eodQuote(ticker, chileWallClockAt(now).ymd);
}

/** London EOD display: the LSE display session's bar against the prior LSE session's (the NYSE shape). */
function resolveLondonEodQuote(ticker: string, now: Date): ResolvedEquityQuote | null {
  const displayYmd = londonDisplaySessionYmd(now);
  const priorYmd = priorLondonSessionYmd(displayYmd);
  return sessionPairEodQuote(ticker, displayYmd, priorYmd);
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
 * Null before the open, on closed days, for crypto, once the session's bar is stored, or
 * when the last stored print belongs to another session. Freshness is not required: after
 * the close the scheduler keeps re-writing the same close, and a stale print of TODAY's
 * session is still the best evidence there is.
 */
export function equityHeldSessionQuote(ticker: string, now = new Date()): ResolvedEquityQuote | null {
  noteLiveTickerRead(ticker);
  if (!equitySessionClosedForDay(ticker, now)) return null;
  const session = equitySessionYmdForTicker(ticker, now);
  if (eodCloseOnDate(ticker, session) != null) return null;
  const row = getLatestLiveEquityQuoteRow(ticker, Number.POSITIVE_INFINITY);
  if (!row || row.session_ymd !== session) return null;
  return liveRowToQuote(ticker, row);
}

/** The instant of the latest official NYSE close at or before `now` (16:00 New York of the last session that has closed). */
function latestNyseCloseInstantMs(now: Date): number {
  const ny = nyseWallClock(now);
  const closed = isNyseTradingDay(ny.ymd) && ny.hour * 60 + ny.minute >= 16 * 60;
  const day = closed ? ny.ymd : priorNyseSessionYmd(ny.ymd);
  if (day == null) throw new Error(`no NYSE session found before ${ny.ymd}`);
  return dateAtTimeZoneWallClock(day, 16, 0, "America/New_York").getTime();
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
  if (equityMarketKind(ticker) !== "nyse") return null;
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
  const officialYmd = row.price_session === "post" ? row.session_ymd : priorNyseSessionYmd(row.session_ymd);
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
  const kind = equityMarketKind(ticker);
  switch (kind) {
    case "crypto24":
      return asOfYmd >= utcTodayYmd(now);
    case "santiago":
      if (asOfYmd < chileWallClockAt(now).ymd) return false;
      return isSantiagoRegularSessionOpen(now);
    case "london":
      if (asOfYmd < londonSessionYmd(now)) return false;
      return isLondonRegularSessionOpen(now);
    case "nyse":
      if (asOfYmd < nyseSessionYmd(now)) return false;
      return isNyseRegularSessionOpen(now);
    default:
      return unknownEquityMarketKind(kind);
  }
}

/**
 * Session date used for “today” pricing (NYSE session, Chile calendar day for Santiago, the LSE
 * session for London, UTC day for crypto).
 */
export function equitySessionYmdForTicker(ticker: string, now = new Date()): string {
  const kind = equityMarketKind(ticker);
  switch (kind) {
    case "crypto24":
      return utcTodayYmd(now);
    case "santiago":
      return chileWallClockAt(now).ymd;
    case "london":
      return londonSessionYmd(now);
    case "nyse":
      return nyseSessionYmd(now);
    default:
      return unknownEquityMarketKind(kind);
  }
}

/**
 * EOD display day per market kind. NYSE uses its display session (prior close before open,
 * same-day close after close) — but that is New York's calendar: a Santiago ticker must use
 * the Chile calendar day, otherwise just after midnight Chile (NY still on yesterday) the
 * display day lags and same-day units/marks are missed.
 */
export function equityDisplaySessionYmd(ticker: string, now = new Date()): string {
  const kind = equityMarketKind(ticker);
  switch (kind) {
    case "crypto24":
      return cryptoDisplaySessionYmd(ticker, now);
    case "santiago":
      return chileWallClockAt(now).ymd;
    case "london":
      return londonDisplaySessionYmd(now);
    case "nyse":
      return nyseDisplaySessionYmd(now);
    default:
      return unknownEquityMarketKind(kind);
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

  const kind = equityMarketKind(ticker);
  switch (kind) {
    case "crypto24":
      return resolveCryptoEodQuote(ticker, now);
    case "santiago":
      return resolveSantiagoEodQuote(ticker, now);
    case "london":
      return resolveLondonEodQuote(ticker, now);
    case "nyse":
      return resolveNyseEodQuote(ticker, now);
    default:
      return unknownEquityMarketKind(kind);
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
