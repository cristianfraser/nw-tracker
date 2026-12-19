/**
 * The price of one unit of an instrument an account holds (`holdings.ts`), in the instrument's
 * quote currency (`docs/holdings-currency-plan.md`). Currencies have no price: they are
 * converted (`valueConvert.ts`).
 *
 * - A day before Chile today: the stored observation on or before it — the `equity_daily`
 *   close of a stock or a coin's price series, a fund's valor cuota in its display frame (the
 *   Risky Norris proxy on a day the per-date hold covers). Kept per (instrument, day) in the
 *   history tier: every price table is a mark input, so a write drops it.
 * - Today: the choice today's valuation has always made — the live quote in session, the
 *   session's held print after the close, the display session's bar, the newest bar; a fund's
 *   live proxy while it applies. Every gate reports the live input it would read
 *   (`cacheDependencies.ts`).
 */
import { historyTierMemo, historyTrimByDay } from "./cacheRegistry.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { roundToCurrency } from "./displayUnits.js";
import {
  equityCloseEod,
  equityDisplaySessionYmd,
  equityHeldSessionQuote,
  equityOffHoursTodayQuote,
  equitySessionYmdForTicker,
  getLiveEquityQuoteFromDb,
  shouldUseLiveEquityQuote,
} from "./equityQuote.js";
import type { OffHoursSession } from "./offHoursPrices.js";
import { equityAsTradedClose } from "./equitySplits.js";
import { assertFundSeriesClp, fundUnitRowOnOrBeforeForDisplay } from "./fundUnitDaily.js";
import type { Holding } from "./holdings.js";
import { optionIntrinsicPerShare } from "./optionContracts.js";
import type { CurrencyCode } from "./rates.js";
import {
  isRiskyNorrisProxyMtmSeries,
  riskyNorrisProxyAppliesOnYmd,
  riskyNorrisProxyCuotaForMtm,
  shouldUseRiskyNorrisProxyMtm,
} from "./riskyNorrisProxyMtm.js";
import { rnOffHoursLegPrice, rnTodayOffHours } from "./rnProxyOffHours.js";
import { NYSE, marketWallClock } from "./marketSession.js";

export type HoldingPrice = {
  price: number;
  currency: CurrencyCode;
  as_of: string;
  /** Set when the price is the Risky Norris basket's estimate of a fund's cuota, not a published one. */
  source?: "proxy";
  /** Set when today's price is an off-hours trade (`equityOffHoursTodayQuote`), with its time. */
  session?: OffHoursSession;
  traded_at?: string;
};

export type InstrumentHolding = Exclude<Holding, { kind: "currency" } | { kind: "card" }>;

/**
 * The value of `qty` units of an instrument at `price` per unit, in the price's currency — the
 * ONE rule the mark and the daily quantity series share: a fund's value is rounded to its quote
 * currency's coin (`roundToCurrency`), a contract is `multiplier` shares at the per-share price, signed
 * (a short position is negative; `+ 0` folds a −0 into 0).
 */
export function instrumentNativeValue(h: InstrumentHolding, qty: number, price: number): number {
  const raw = h.kind === "option" ? qty * price * h.multiplier : qty * price;
  return (h.kind === "fund" ? roundToCurrency(raw, h.quote) : raw) + 0;
}

/** The key a quantity series stores its instrument under (one per price source). */
export function instrumentPriceKey(h: InstrumentHolding): string {
  if (h.kind === "stock") return `stock:${h.ticker}`;
  if (h.kind === "coin") return `coin:${h.priceTicker}`;
  if (h.kind === "option") return `option:${h.occSymbol}`;
  return `fund:${h.seriesKey}`;
}

const stmtMaxEqDate = db.prepare(`SELECT max(trade_date) AS md FROM equity_daily WHERE ticker = ?`);

function tickerOf(h: InstrumentHolding): string | null {
  if (h.kind === "stock") return h.ticker;
  if (h.kind === "coin") return h.priceTicker;
  return null;
}

function validPrice(p: number | null | undefined): p is number {
  return p != null && Number.isFinite(p) && p > 0;
}

/**
 * A fund's valor cuota on a day, in its series' currency (`fund_unit_daily.currency`): the proxy
 * on a held day (a Fintual peso fund only), else the display-frame row.
 */
function fundPriceAt(seriesKey: string, ymd: string, isToday: boolean, now: Date): HoldingPrice | null {
  // A day after today (the current month's month-end point) reads the newest stored row like
  // any later day: its session has not happened, so it holds no proxy value and no observado
  // frame (2026-12-01: the 12-31 point asked for a frame 31 days past the series and threw).
  const future = !isToday && ymd > chileWallClockAt(now).ymd;
  const proxyApplies =
    isRiskyNorrisProxyMtmSeries(seriesKey) &&
    !future &&
    (isToday ? shouldUseRiskyNorrisProxyMtm(seriesKey, now) : riskyNorrisProxyAppliesOnYmd(seriesKey, ymd));
  // Today, outside the session with the off-hours setting on: the basket's off-hours trades
  // move the held proxy or the official cuota, by the rule the position meta uses.
  const offHours = isToday && isRiskyNorrisProxyMtmSeries(seriesKey) ? rnTodayOffHours(now, proxyApplies) : null;
  const flags = offHours != null ? { session: offHours.legs.session, traded_at: offHours.legs.traded_at } : {};
  if (proxyApplies) {
    // The basket proxy is built in pesos (the observado frame): only for a peso series.
    assertFundSeriesClp(seriesKey, "holdingPrices (Risky Norris proxy)");
    const px = riskyNorrisProxyCuotaForMtm(
      seriesKey,
      now,
      isToday ? undefined : ymd,
      offHours?.kind === "proxy" ? rnOffHoursLegPrice(offHours.legs) : undefined
    );
    return validPrice(px) ? { price: px, currency: "clp", as_of: ymd, source: "proxy", ...flags } : null;
  }
  const fu = fundUnitRowOnOrBeforeForDisplay(seriesKey, ymd);
  if (!fu || !validPrice(fu.unit_value)) return null;
  const price = offHours?.kind === "official" ? fu.unit_value * offHours.ratio : fu.unit_value;
  return { price, currency: fu.currency, as_of: fu.day, ...flags };
}

type OptionHolding = Extract<InstrumentHolding, { kind: "option" }>;

/**
 * One share of an option contract on `ymd`: its intrinsic value from the underlying's close — the
 * as-traded close of a past day, today's price today — while unexpired, 0 on and after the expiry
 * (`optionIntrinsicPerShare`). Time value is not priced (no history source exists for a contract).
 * A missing underlying close is an error, never a book mark: the contract is valued from the
 * underlying's series only.
 */
function optionPriceAt(h: OptionHolding, ymd: string, underlyingClose: () => number | null): HoldingPrice {
  if (ymd >= h.expiry) return { price: 0, currency: h.quote, as_of: ymd };
  const close = underlyingClose();
  if (!validPrice(close)) {
    throw new Error(
      `option ${h.occSymbol}: cannot mark ${ymd} (no ${h.underlying} close on or before ${ymd}); a contract is valued at intrinsic value from its underlying's series only`
    );
  }
  return { price: optionIntrinsicPerShare(h, close, ymd), currency: h.quote, as_of: ymd };
}

/** A stored day's price (no live input). */
function pastPriceUncached(h: InstrumentHolding, ymd: string, now: Date = new Date()): HoldingPrice | null {
  if (h.kind === "fund") return fundPriceAt(h.seriesKey, ymd, false, now);
  // The contracts held on `ymd` are worth the underlying's intrinsic value as traded that day.
  if (h.kind === "option") return optionPriceAt(h, ymd, () => equityAsTradedClose(h.underlying, ymd));
  const ticker = tickerOf(h)!;
  // A stock's shares on `ymd` are counted as held then: its price as traded then
  // (`equitySplits.ts`). Today's price needs none — no split is recorded before its ex-date.
  const close = h.kind === "stock" ? equityAsTradedClose(ticker, ymd) : equityCloseEod(ticker, ymd);
  return validPrice(close) ? { price: close, currency: h.quote, as_of: ymd } : null;
}

/**
 * A stock's price today: the off-hours trade when the setting picks it (`equityOffHoursTodayQuote`,
 * dated the New York day it traded), live in session, the held print after the close, else the
 * bars. `offHours: false` reads the official rule only (an option's intrinsic value).
 */
function stockTodayPrice(ticker: string, quote: CurrencyCode, now: Date, offHours = true): HoldingPrice | null {
  if (offHours) {
    const oh = equityOffHoursTodayQuote(ticker, now);
    if (oh && validPrice(oh.price)) {
      return {
        price: oh.price,
        currency: quote,
        as_of: marketWallClock(NYSE, new Date(oh.traded_at)).ymd,
        session: oh.session,
        traded_at: oh.traded_at,
      };
    }
  }
  const session = equitySessionYmdForTicker(ticker, now);
  if (shouldUseLiveEquityQuote(ticker, session, now)) {
    const live = getLiveEquityQuoteFromDb(ticker);
    if (live && validPrice(live.price)) return { price: live.price, currency: quote, as_of: session };
    const bar = equityCloseEod(ticker, session);
    if (validPrice(bar)) return { price: bar, currency: quote, as_of: session };
  }
  // Post-close, pre-sync: the session's last stored print (= the close), not the previous bar.
  const held = equityHeldSessionQuote(ticker, now);
  if (held && validPrice(held.price)) return { price: held.price, currency: quote, as_of: session };
  const displayYmd = equityDisplaySessionYmd(ticker, now);
  const fromDisplay = equityCloseEod(ticker, displayYmd);
  if (validPrice(fromDisplay)) return { price: fromDisplay, currency: quote, as_of: displayYmd };
  const md = (stmtMaxEqDate.get(ticker) as { md: string | null } | undefined)?.md ?? null;
  if (md) {
    const fromEod = equityCloseEod(ticker, md);
    if (validPrice(fromEod)) return { price: fromEod, currency: quote, as_of: md };
  }
  return null;
}

/**
 * A coin's price today: the live quote of its UTC session while fresh (crypto trades all day),
 * else the newest close on or before Chile today.
 */
function coinTodayPrice(priceTicker: string, now: Date): HoldingPrice | null {
  const session = equitySessionYmdForTicker(priceTicker, now);
  if (shouldUseLiveEquityQuote(priceTicker, session, now)) {
    const live = getLiveEquityQuoteFromDb(priceTicker);
    if (live && validPrice(live.price)) return { price: live.price, currency: "usd", as_of: session };
  }
  const today = chileWallClockAt(now).ymd;
  const close = equityCloseEod(priceTicker, today);
  return validPrice(close) ? { price: close, currency: "usd", as_of: today } : null;
}

/**
 * A past day's price reads evidence on or before the day. What reaches back — a split (logged as
 * its holders' whole history), a late fund cuota (10 days) or a new proxy basket (30 days) — is
 * already in the change's `from` (`markInputTriggers.ts`).
 */
const PRICE_BY_DAY = historyTrimByDay<string, HoldingPrice | null>((ymd) => ymd);

/**
 * One unit of `h` on `ymd`, in its quote currency. A day before Chile today reads the stored
 * observation on or before it; today reads today's price; a later day (the current month's
 * month-end point) the newest stored observation, as a historical day would. Null when none is
 * on file.
 */
export function holdingPriceAt(
  h: InstrumentHolding,
  ymd: string,
  opts?: { now?: Date; settled?: boolean }
): HoldingPrice | null {
  const now = opts?.now ?? new Date();
  const today = opts?.now ? chileWallClockAt(opts.now).ymd : chileCalendarTodayYmd();
  // `settled`: the day as stored (its bar on or before it), never a live price, even for today —
  // a live day anchor dated Chile today (a session that opened in the Chile evening, decision B1).
  if (opts?.settled && ymd >= today) return pastPriceUncached(h, ymd, now);
  if (ymd === today) {
    if (h.kind === "stock") return stockTodayPrice(h.ticker, h.quote, now);
    if (h.kind === "coin") return coinTodayPrice(h.priceTicker, now);
    // Today's intrinsic value reads the underlying's official today price (live in session, the
    // held print after the close, else its newest bar): options trade in the regular session only.
    if (h.kind === "option") return optionPriceAt(h, ymd, () => stockTodayPrice(h.underlying, h.quote, now, false)?.price ?? null);
    return fundPriceAt(h.seriesKey, ymd, true, now);
  }
  if (ymd > today || opts?.now !== undefined) return pastPriceUncached(h, ymd, now);
  const memo = historyTierMemo<string, HoldingPrice | null>(`holding_price|${instrumentPriceKey(h)}`, PRICE_BY_DAY);
  let p = memo.get(ymd);
  if (p === undefined) {
    p = pastPriceUncached(h, ymd);
    memo.set(ymd, p);
  }
  return p;
}

/**
 * {@link holdingPriceAt} for many days before Chile today (the daily quantity series): the same
 * history-tier memo, looked up once. Throws for today or later.
 */
export function pastHoldingPriceLookup(h: InstrumentHolding): (ymd: string) => HoldingPrice | null {
  const today = chileCalendarTodayYmd();
  const memo = historyTierMemo<string, HoldingPrice | null>(`holding_price|${instrumentPriceKey(h)}`, PRICE_BY_DAY);
  return (ymd) => {
    if (ymd >= today) throw new Error(`pastHoldingPriceLookup: ${ymd} is not before Chile today`);
    let p = memo.get(ymd);
    if (p === undefined) {
      p = pastPriceUncached(h, ymd);
      memo.set(ymd, p);
    }
    return p;
  };
}

export type UnitPricePoint = { date: string; price: number };

const stmtEquityCloses = db.prepare(
  `SELECT trade_date AS date, close AS price FROM equity_daily
   WHERE ticker = ? AND trade_date < ? AND close > 0 ORDER BY trade_date`
);
const stmtFundUnits = db.prepare(
  `SELECT day AS date, unit_value AS price FROM fund_unit_daily
   WHERE series_key = ? AND day < ? AND unit_value > 0 AND cert_scratch = 0
   ORDER BY day`
);

/**
 * Every stored price of one unit of `h` strictly before `beforeYmd`, ascending, in its quote
 * currency — the series a position's sparkline and highest price read: a stock's split-adjusted
 * `equity_daily` closes (today's share terms), a coin's price series closes, a fund's valor cuota
 * rows in their display frame (certificate scratch rows left out). An option has no stored series.
 */
export function unitPriceSeries(h: InstrumentHolding, beforeYmd: string): UnitPricePoint[] {
  if (h.kind === "option") throw new Error(`unitPriceSeries: option ${h.occSymbol} has no stored price series`);
  if (h.kind === "fund") {
    return stmtFundUnits.all(h.seriesKey, beforeYmd) as UnitPricePoint[];
  }
  return stmtEquityCloses.all(tickerOf(h)!, beforeYmd) as UnitPricePoint[];
}
