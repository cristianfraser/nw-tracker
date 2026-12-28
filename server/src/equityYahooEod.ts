/**
 * Yahoo Finance chart v8 (unofficial). Daily EOD + intraday quote for MTM / marquee.
 * Requires a normal browser User-Agent or Yahoo returns 401.
 */

import { equityMarketKind } from "./equityQuote.js";
import { BROWSER_USER_AGENT, fetchOutboundText } from "./outboundFetch.js";
import { isWeekendYmd } from "./marketHolidays.js";
import { yearMonthNumbers } from "./requireAt.js";
import { isMarketTradingDay, marketSessionTimes, marketWallClock, marketYmdFromUnix, NYSE, requireMarket, ymdInZoneFromUnix, type MarketId } from "./marketSession.js";

export type EodCloseSeries = { dates: string[]; closes: number[] };

export type YahooLiveQuote = {
  /** Price in the symbol's exchange quote currency (see `equityQuoteCurrency`). */
  price: number;
  /** Splits Yahoo lists in the quote's range (the session itself): an ex-date split shows here. */
  splits: YahooSplit[];
  previous_close: number | null;
  /** Exchange session date for the quote (America/New_York for US listings). */
  session_ymd: string;
  /** When the quoted price traded (`regularMarketTime`, ISO UTC). */
  traded_at: string;
};


export type YahooChartMeta = {
  regularMarketPrice?: number;
  previousClose?: number;
  chartPreviousClose?: number;
  regularMarketTime?: number;
  /** ISO code of the quote currency (`USD`, `CLP`, …); null on dead listings. */
  currency?: string | null;
  /** `EQUITY`, `ETF`, `INDEX`, `CRYPTOCURRENCY`, `FUTURE`, … */
  instrumentType?: string;
  exchangeTimezoneName?: string;
  /** Yahoo's short exchange code (`PCX`, `NMS`, `LSE`, `SGO`, …). */
  exchangeName?: string;
  fullExchangeName?: string;
  longName?: string;
  shortName?: string;
};

export type YahooChartResult = {
  meta?: YahooChartMeta;
  timestamp?: number[];
  indicators?: { quote?: Array<{ close?: (number | null)[] }> };
  /** Present when the query asks for `events=div` / `events=split`. */
  events?: {
    dividends?: Record<string, { amount?: number; date?: number }>;
    splits?: Record<string, { date?: number; numerator?: number; denominator?: number }>;
  };
};

/** A stock split as Yahoo lists it: every share became numerator / denominator shares on the ex-date. */
export type YahooSplit = { ex_date: string; numerator: number; denominator: number };

/** One cash dividend per share, keyed by its ex-date, in the symbol's quote currency. */
export type YahooDividend = { ex_date: string; amount: number };

export type YahooDailyCloseParse = {
  series: EodCloseSeries;
  /** Last trade date in the parsed daily series (null if empty). */
  yahooLatestDate: string | null;
};

export type YahooNyseEodFetch = {
  series: EodCloseSeries;
  dividends: YahooDividend[];
  splits: YahooSplit[];
  yahooLatestDate: string | null;
  dueSessionYmd: string;
  usedMetaClose: boolean;
  /** Yahoo's daily bar for the due session carries its own close: the settled close (see `dueSessionSettled`). */
  dueSessionBarClosed: boolean;
  stillMissingDueSession: boolean;
};

type YahooChartJson = {
  chart?: {
    result?: YahooChartResult[];
    error?: { code?: string; description?: string };
  };
};

/** Yahoo answered, and has nothing under that symbol. Any other failure means it could not be asked. */
export class YahooUnknownSymbolError extends Error {}

async function fetchYahooChart(symbol: string, query: string): Promise<YahooChartResult> {
  const sym = encodeURIComponent(symbol);
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${sym}?${query}`;
  const res = await fetchOutboundText({ label: `yahoo:${symbol}`, url, userAgent: BROWSER_USER_AGENT, accept: "application/json" });
  if (!res.ok) {
    const message = `Yahoo chart HTTP ${res.status} for ${symbol}`;
    throw res.status === 404 ? new YahooUnknownSymbolError(message) : new Error(message);
  }
  const j = JSON.parse(res.text) as YahooChartJson;
  const err = j.chart?.error;
  if (err) {
    const message = `Yahoo chart error (${symbol}): ${err.description ?? err.code ?? "no reason given"}`;
    throw err.code === "Not Found" ? new YahooUnknownSymbolError(message) : new Error(message);
  }
  const result = j.chart?.result?.[0];
  if (!result) throw new YahooUnknownSymbolError(`Yahoo chart empty result for ${symbol}`);
  return result;
}

/** The chart `meta` alone: what Yahoo says the symbol is, and its current quote. */
export async function fetchYahooChartMeta(symbol: string): Promise<YahooChartMeta> {
  return (await fetchYahooChart(symbol, "interval=1d&range=5d")).meta ?? {};
}

/** Intraday / regular-hours quote from chart `meta` (same API as EOD history). */
export async function fetchYahooLiveQuote(symbol: string): Promise<YahooLiveQuote> {
  const result = await fetchYahooChart(symbol, "interval=1d&range=1d&events=split");
  const meta = result.meta;
  const price = meta?.regularMarketPrice;
  if (price == null || !Number.isFinite(price) || price <= 0) {
    throw new Error(`Yahoo live price missing for ${symbol}`);
  }
  const prevRaw = meta?.chartPreviousClose ?? meta?.previousClose;
  const previous_close =
    prevRaw != null && Number.isFinite(prevRaw) && prevRaw > 0 ? prevRaw : null;
  const rt = meta?.regularMarketTime;
  if (rt == null || !Number.isFinite(rt)) throw new Error(`Yahoo live quote for ${symbol} has no regularMarketTime`);
  const outside = nyseRegularMarketTimeError(symbol, meta, rt);
  if (outside != null) throw new Error(outside);
  return {
    price,
    previous_close,
    session_ymd: yahooBarYmdFromUnix(symbol, rt),
    traded_at: new Date(rt * 1000).toISOString(),
    splits: parseYahooSplits(symbol, result),
  };
}

/**
 * Whether a chart reads a US stock or fund (`EQUITY`, `ETF`) on the New York calendar: its regular
 * price trades 09:30–16:00 New York and its daily bar is stamped inside that trading day. Indices
 * and round-the-clock instruments registered on the same calendar (`^GSPC` prints at 16:45, the
 * ICE dollar index `DX-Y.NYB` on Sunday night) are not held to it.
 */
function isNyseListedStock(symbol: string, meta: YahooChartMeta | undefined): boolean {
  if (meta?.instrumentType !== "EQUITY" && meta?.instrumentType !== "ETF") return false;
  return yahooSymbolCalendar(symbol).market === NYSE;
}

/** The close prints a second or two late (QQQ 16:00:01); a few minutes more for the auction. */
const NYSE_REGULAR_TIME_AFTER_CLOSE_MIN = 10;

/**
 * A NYSE stock's `regularMarketTime` outside its session (09:30 to ten minutes past the close,
 * 16:10 New York, 13:10 on an early close) is not a regular-session price (off-hours trading from
 * 2026-12-06): the message, or null when it is one.
 */
function nyseRegularMarketTimeError(symbol: string, meta: YahooChartMeta | undefined, rt: number): string | null {
  if (!isNyseListedStock(symbol, meta)) return null;
  const ny = marketWallClock(NYSE, new Date(rt * 1000));
  const minutes = ny.hour * 60 + ny.minute;
  const times = marketSessionTimes(NYSE, ny.ymd);
  if (times != null && minutes >= times.open && minutes <= times.close + NYSE_REGULAR_TIME_AFTER_CLOSE_MIN) return null;
  return `Yahoo regularMarketTime for ${symbol} is outside the regular session (${ny.ymd} ${String(ny.hour).padStart(2, "0")}:${String(ny.minute).padStart(2, "0")} New York)`;
}

/**
 * A NYSE stock's daily bar must be stamped inside its own trading day (Yahoo stamps 09:30 New
 * York). A bar stamped at an overnight session's start (20:00 the evening before) would be dated
 * the day before the session it closes — on a Monday, a Sunday the weekday filter drops — and
 * shift the history by a day: refused.
 */
function nyseBarStampError(symbol: string, sec: number): string | null {
  const ny = marketWallClock(NYSE, new Date(sec * 1000));
  const minutes = ny.hour * 60 + ny.minute;
  if (isMarketTradingDay(NYSE, ny.ymd) && minutes >= 4 * 60 && minutes < 20 * 60) return null;
  return `Yahoo daily bar for ${symbol} is stamped outside its trading day (${ny.ymd} ${String(ny.hour).padStart(2, "0")}:${String(ny.minute).padStart(2, "0")} New York)`;
}

/** Unix `period1` / `period2` for Yahoo chart (seconds), padded around [firstMk, lastMk]. */
export function yahooChartPeriodSeconds(firstMk: string, lastMk: string): { period1: number; period2: number } {
  const [y1, m1] = yearMonthNumbers(firstMk, "yahooChartPeriodSeconds");
  const [y2, m2] = yearMonthNumbers(lastMk, "yahooChartPeriodSeconds");
  const p1 = Math.floor((Date.UTC(y1, m1 - 1, 1) - 14 * 864e5) / 1000);
  const lastEndUtc = Date.UTC(y2, m2, 0);
  const p2 = Math.floor((lastEndUtc + 5 * 864e5) / 1000);
  return { period1: p1, period2: p2 };
}

/** Yahoo's USD/CLP pair: the live dollar and the `fx_daily` source, not an instrument the app holds. */
export const YAHOO_USD_CLP_SYMBOL = "CLP=X";

/** How a Yahoo chart's bars are dated: the zone a bar's instant is read in, and whether weekend bars are dropped. */
type YahooChartCalendar = { market: MarketId | null; timeZone: string; weekdaysOnly: boolean };

/**
 * The calendar a Yahoo chart is dated on: an instrument's registered market (`market_symbols`,
 * its zone; a session market drops weekend bars, a Chile-calendar or 24/7 one keeps them), or a
 * forex pair — the one kind of Yahoo symbol the app reads that is not in the instrument registry.
 * `CLP=X` prints at 17:00 New York on the day it labels (the fx-day convention `forexDay.ts`
 * builds on); other pairs (`EURUSD=X`) stamp their daily bar at 00:00 London — the previous evening
 * in New York, which would label Monday's bar a Sunday — so they are dated on the London clock.
 */
function yahooSymbolCalendar(symbol: string): YahooChartCalendar {
  if (symbol === YAHOO_USD_CLP_SYMBOL) return { market: null, timeZone: "America/New_York", weekdaysOnly: true };
  if (symbol.endsWith("=X")) return { market: null, timeZone: "Europe/London", weekdaysOnly: true };
  return marketChartCalendar(equityMarketKind(symbol));
}

function marketChartCalendar(market: MarketId): YahooChartCalendar {
  const row = requireMarket(market);
  return { market, timeZone: row.time_zone, weekdaysOnly: row.day_basis === "session" };
}

/**
 * Bar timestamp → calendar day in the chart's zone (crypto: UTC, Santiago: Chile, London:
 * Europe/London — Yahoo stamps an LSE daily bar at its 08:00 open —, NYSE and `CLP=X`: New York).
 */
export function yahooBarYmdFromUnix(symbol: string, sec: number): string {
  return ymdInZoneFromUnix(yahooSymbolCalendar(symbol).timeZone, sec);
}

/**
 * Parse daily OHLC series from a Yahoo chart result (drops bars with null close). A symbol on
 * a weekday calendar (a session market, a forex pair) never has a weekend bar: an instrument that trades nearly
 * around the clock (the ICE dollar index `DX-Y.NYB`) opens Sunday evening, and the in-progress
 * quote Yahoo appends then is dated Sunday — its own Sunday bars carry no close.
 */
export function parseYahooDailyCloseSeries(symbol: string, result: YahooChartResult, calendar: YahooChartCalendar = yahooSymbolCalendar(symbol)): YahooDailyCloseParse {
  const ts = result.timestamp;
  const close = result.indicators?.quote?.[0]?.close;
  if (!ts?.length || !close || close.length !== ts.length) {
    throw new Error(`Yahoo chart missing series for ${symbol}`);
  }
  const dates: string[] = [];
  const closes: number[] = [];
  const stock = calendar.market === NYSE && isNyseListedStock(symbol, result.meta);
  for (let i = 0; i < ts.length; i++) {
    const c = close[i];
    if (c == null || !Number.isFinite(c)) continue;
    if (stock) {
      const err = nyseBarStampError(symbol, ts[i]!);
      if (err != null) throw new Error(err);
    }
    const ymd = ymdInZoneFromUnix(calendar.timeZone, ts[i]!);
    if (calendar.weekdaysOnly && isWeekendYmd(ymd)) continue;
    const prev = dates[dates.length - 1];
    if (prev != null && ymd <= prev) {
      throw new Error(`Yahoo chart for ${symbol}: bar dates ${ymd === prev ? "repeat" : "go back"} (${prev} then ${ymd})`);
    }
    dates.push(ymd);
    closes.push(c);
  }
  if (dates.length === 0) throw new Error(`Yahoo chart empty closes for ${symbol}`);
  const yahooLatestDate = dates[dates.length - 1] ?? null;
  return { series: { dates, closes }, yahooLatestDate };
}

/** Dividends from a chart result fetched with `events=div` (ascending by ex-date). */
export function parseYahooDividends(symbol: string, result: YahooChartResult): YahooDividend[] {
  const raw = result.events?.dividends;
  if (raw == null) return [];
  const out: YahooDividend[] = [];
  for (const [key, d] of Object.entries(raw)) {
    const sec = d.date ?? Number(key);
    const amount = d.amount;
    if (!Number.isFinite(sec) || amount == null || !Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Yahoo dividend for ${symbol}: unreadable entry ${JSON.stringify({ key, d })}`);
    }
    out.push({ ex_date: yahooBarYmdFromUnix(symbol, sec), amount });
  }
  out.sort((a, b) => a.ex_date.localeCompare(b.ex_date));
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.ex_date === out[i - 1]!.ex_date) {
      throw new Error(`Yahoo dividends for ${symbol}: two on ${out[i]!.ex_date}`);
    }
  }
  return out;
}

/** Splits from a chart result fetched with `events=split` (ascending by ex-date). */
export function parseYahooSplits(symbol: string, result: YahooChartResult): YahooSplit[] {
  const raw = result.events?.splits;
  if (raw == null) return [];
  const out: YahooSplit[] = [];
  for (const [key, s] of Object.entries(raw)) {
    const sec = s.date ?? Number(key);
    const { numerator, denominator } = s;
    if (
      !Number.isFinite(sec) ||
      numerator == null ||
      denominator == null ||
      !(numerator > 0) ||
      !(denominator > 0) ||
      numerator === denominator
    ) {
      throw new Error(`Yahoo split for ${symbol}: unreadable entry ${JSON.stringify({ key, s })}`);
    }
    out.push({ ex_date: yahooBarYmdFromUnix(symbol, sec), numerator, denominator });
  }
  out.sort((a, b) => a.ex_date.localeCompare(b.ex_date));
  return out;
}

/** Daily closes and dividends over [period1, period2] in one chart request. */
export async function fetchYahooDailyClosesAndDividends(
  symbol: string,
  period1Sec: number,
  period2Sec: number
): Promise<{ series: EodCloseSeries; dividends: YahooDividend[] }> {
  const result = await fetchYahooChart(
    symbol,
    `interval=1d&events=div&period1=${period1Sec}&period2=${period2Sec}`
  );
  return {
    series: parseYahooDailyCloseSeries(symbol, result).series,
    dividends: parseYahooDividends(symbol, result),
  };
}

/**
 * When Yahoo's daily series omits a session's close (a null bar after the bell, hours on: Seoul,
 * Tokyo and Hong Kong fill it the next day), the chart's `meta.regularMarketPrice` stands in for
 * the due session when `regularMarketTime` is that session's. On NYSE a stock's meta time outside
 * the regular session throws (an off-hours price is never stored as the close), and the meta print
 * can precede the closing auction, so the NYSE source settles on the bar alone
 * (`dueSessionBarClosed`). On another market (`eod_meta_close`) the print counts only when it is
 * the closing print — stamped from the session's close through its grace (Seoul 15:30:08, Hong
 * Kong 16:08 after the closing auction); anything else leaves the series as it is.
 */
export function enrichEodSeriesFromMeta(
  market: MarketId,
  symbol: string,
  series: EodCloseSeries,
  meta: YahooChartMeta | undefined,
  dueSessionYmd: string
): { series: EodCloseSeries; usedMetaClose: boolean } {
  const latest = series.dates[series.dates.length - 1];
  if (latest != null && latest >= dueSessionYmd) {
    return { series, usedMetaClose: false };
  }
  const price = meta?.regularMarketPrice;
  if (price == null || !Number.isFinite(price) || price <= 0) {
    return { series, usedMetaClose: false };
  }
  const rt = meta?.regularMarketTime;
  if (rt == null || !Number.isFinite(rt)) throw new Error(`Yahoo chart meta has a price but no regularMarketTime (due ${dueSessionYmd})`);
  const sessionYmd = marketYmdFromUnix(market, rt);
  if (sessionYmd !== dueSessionYmd) {
    return { series, usedMetaClose: false };
  }
  if (market === NYSE) {
    const outside = nyseRegularMarketTimeError(symbol, meta, rt);
    if (outside != null) throw new Error(outside);
  } else if (!isClosingPrint(market, rt, dueSessionYmd)) {
    return { series, usedMetaClose: false };
  }
  return {
    series: {
      dates: [...series.dates, dueSessionYmd],
      closes: [...series.closes, price],
    },
    usedMetaClose: true,
  };
}

/** Whether `rt` is stamped from the session's close through its grace (the closing auction's print). */
function isClosingPrint(market: MarketId, rt: number, sessionYmd: string): boolean {
  const times = marketSessionTimes(market, sessionYmd);
  if (times == null) return false;
  const local = marketWallClock(market, new Date(rt * 1000));
  const minutes = local.hour * 60 + local.minute;
  return minutes >= times.close && minutes <= times.close + requireMarket(market).close_grace_minutes;
}

export async function fetchYahooDailyCloses(
  symbol: string,
  period1Sec: number,
  period2Sec: number
): Promise<EodCloseSeries> {
  return (await fetchYahooDailyClosesWithMeta(symbol, period1Sec, period2Sec)).series;
}

/** Daily closes over [period1, period2] plus the chart `meta` (the quote currency, among others). */
export async function fetchYahooDailyClosesWithMeta(
  symbol: string,
  period1Sec: number,
  period2Sec: number
): Promise<{ series: EodCloseSeries; meta: YahooChartMeta | undefined }> {
  const result = await fetchYahooChart(
    symbol,
    `interval=1d&period1=${period1Sec}&period2=${period2Sec}`
  );
  return { series: parseYahooDailyCloseSeries(symbol, result).series, meta: result.meta };
}

/**
 * NYSE EOD sync: one chart fetch, meta fallback when the due session bar has no daily close yet.
 * The meta price stands in until the bar fills; it is not the settled close (`dueSessionBarClosed`).
 */
export async function fetchYahooNyseEodForSync(
  symbol: string,
  opts: { dueSessionYmd: string; days?: number; now?: Date }
): Promise<YahooNyseEodFetch> {
  const days = opts.days ?? 21;
  const now = opts.now ?? new Date();
  const period2 = Math.floor(now.getTime() / 1000);
  const period1 = period2 - days * 86400;
  const result = await fetchYahooChart(
    symbol,
    `interval=1d&events=div,split&period1=${period1}&period2=${period2}`
  );
  const parsed = parseYahooDailyCloseSeries(symbol, result);
  const dividends = parseYahooDividends(symbol, result);
  const splits = parseYahooSplits(symbol, result);
  const enriched = enrichEodSeriesFromMeta(NYSE, symbol, parsed.series, result.meta, opts.dueSessionYmd);
  const yahooLatestDate = enriched.series.dates[enriched.series.dates.length - 1] ?? null;
  const stillMissingDueSession =
    yahooLatestDate == null || yahooLatestDate < opts.dueSessionYmd;
  return {
    series: enriched.series,
    dividends,
    splits,
    yahooLatestDate,
    dueSessionYmd: opts.dueSessionYmd,
    usedMetaClose: enriched.usedMetaClose,
    dueSessionBarClosed: parsed.series.dates.includes(opts.dueSessionYmd),
    stillMissingDueSession,
  };
}

/** Recent daily bars (for EOD sync). `days` calendar lookback from today. */
export async function fetchYahooRecentDailyCloses(symbol: string, days = 14): Promise<EodCloseSeries> {
  return (await fetchYahooRecentDailyClosesWithMeta(symbol, days)).series;
}

/** Daily bars of the last `days` of a symbol that need not be registered yet: `market` says whose days they are. */
export async function fetchYahooDailyClosesOfMarket(symbol: string, market: MarketId, days: number): Promise<EodCloseSeries> {
  const period2 = Math.floor(Date.now() / 1000);
  const result = await fetchYahooChart(symbol, `interval=1d&period1=${period2 - days * 86400}&period2=${period2}`);
  return parseYahooDailyCloseSeries(symbol, result, marketChartCalendar(market)).series;
}

/** Recent daily bars plus the chart `meta`, its dividends and its splits — one request (the London EOD sync). */
export async function fetchYahooRecentDailyClosesWithDividends(
  symbol: string,
  days = 14
): Promise<{ series: EodCloseSeries; meta: YahooChartMeta | undefined; splits: YahooSplit[]; dividends: YahooDividend[] }> {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - days * 86400;
  const result = await fetchYahooChart(symbol, `interval=1d&events=div,split&period1=${period1}&period2=${period2}`);
  return {
    series: parseYahooDailyCloseSeries(symbol, result).series,
    meta: result.meta,
    splits: parseYahooSplits(symbol, result),
    dividends: parseYahooDividends(symbol, result),
  };
}

/** Recent daily bars plus the chart `meta` (the current quote and its time) — one request. */
export async function fetchYahooRecentDailyClosesWithMeta(
  symbol: string,
  days = 14
): Promise<{ series: EodCloseSeries; meta: YahooChartMeta | undefined; splits: YahooSplit[] }> {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - days * 86400;
  const result = await fetchYahooChart(symbol, `interval=1d&events=split&period1=${period1}&period2=${period2}`);
  return {
    series: parseYahooDailyCloseSeries(symbol, result).series,
    meta: result.meta,
    splits: parseYahooSplits(symbol, result),
  };
}

