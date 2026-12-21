/**
 * Off-hours trades on the Risky Norris / APV proxy (docs/history/off-hours-proxy-plan.md).
 *
 * With the off-hours variant active (`offHoursVariantActive`: the setting on, NYSE outside its
 * regular session), today's cuota of a Risky Norris or APV series moves with the basket's
 * off-hours trades, the dollar held flat (Fintual values a cuota at the Banco Central observado,
 * which has no overnight value):
 * - while the app shows its own held proxy (close → cuota, a pending hold), the basket is valued
 *   with each leg's latest off-hours trade, the untraded legs reading what they read anyway;
 * - while it shows Fintual's official cuota, the cuota is multiplied by basket(off-hours legs) ÷
 *   basket(the closes the cuota embeds: those of the last NYSE session on or before the held
 *   valuation day).
 * Today only: history, stored rows and the per-date hold are untouched.
 */
import {
  equityCloseOnDate,
  equityHeldSessionQuote,
  equityOffHoursTodayQuote,
} from "./equityQuote.js";
import { type OffHoursSession } from "./offHoursPrices.js";
import { heldProxyValuationDayYmd } from "./rnProxyValuationDay.js";
import {
  basketReturnForHoldings,
  type BasketLegPrice,
  listCompositeConstituentTickers,
  loadCompositeHoldings,
  loadCompositeMeta,
  RISKY_NORRIS_PROXY_BUCKET,
} from "./watchlistComposite.js";
import { NYSE, isMarketTradingDay, priorMarketSessionYmd } from "./marketSession.js";

export type RnOffHoursLegs = {
  /** Each traded leg's latest off-hours trade (USD); untraded legs are absent. */
  prices: ReadonlyMap<string, number>;
  /** The session and time of the latest trade under the basket. */
  session: OffHoursSession;
  traded_at: string;
};

/**
 * The basket legs' off-hours trades made after the latest official close, or null when the
 * variant is inactive or no leg traded. Reads every leg whatever it decides, so whatever is built
 * on it notes the setting (`$mode`) and, while active, each leg's off-hours input.
 */
export function rnBasketOffHoursLegs(now: Date): RnOffHoursLegs | null {
  const prices = new Map<string, number>();
  let latest: { session: OffHoursSession; traded_at: string; ms: number } | null = null;
  for (const ticker of listCompositeConstituentTickers(RISKY_NORRIS_PROXY_BUCKET)) {
    const q = equityOffHoursTodayQuote(ticker, now);
    if (q == null) continue;
    if (!Number.isFinite(q.price) || q.price <= 0) {
      throw new Error(`Risky Norris off-hours leg ${ticker}: invalid price ${q.price}`);
    }
    prices.set(ticker, q.price);
    const ms = Date.parse(q.traded_at);
    if (latest == null || ms > latest.ms) latest = { session: q.session, traded_at: q.traded_at, ms };
  }
  if (latest == null) return null;
  return { prices, session: latest.session, traded_at: latest.traded_at };
}

export function rnOffHoursLegPrice(legs: RnOffHoursLegs): BasketLegPrice {
  return (ticker) => legs.prices.get(ticker.toUpperCase()) ?? null;
}

/**
 * The close of `ticker` in session `sessionYmd` that an official cuota of that session embeds:
 * its bar, else the session's held print (its bar not synced yet). Throws without either: never
 * a ratio against another session's close.
 */
function sessionClose(ticker: string, sessionYmd: string, now: Date): number {
  const bar = equityCloseOnDate(ticker, sessionYmd);
  if (bar != null && bar > 0) return bar;
  const held = equityHeldSessionQuote(ticker, now);
  if (held != null && held.trade_date === sessionYmd && held.price > 0) return held.price;
  throw new Error(`Risky Norris off-hours overlay: no ${ticker} close for the session ${sessionYmd}`);
}

/**
 * basket(off-hours legs) ÷ basket(the closes of the session an official cuota reflects), both
 * over the same weights and anchor. The session is the last NYSE one on or before the held
 * valuation day (on a US holiday Chile works the day itself has no bar: the cuota carries the
 * closes before it).
 */
export function rnOfficialCuotaOffHoursRatio(legs: RnOffHoursLegs, now: Date): number {
  const meta = loadCompositeMeta(RISKY_NORRIS_PROXY_BUCKET);
  const holdings = loadCompositeHoldings(RISKY_NORRIS_PROXY_BUCKET);
  if (meta == null || holdings.length === 0) {
    throw new Error("Risky Norris off-hours overlay: missing composite meta or holdings");
  }
  const held = heldProxyValuationDayYmd(now);
  const session = held == null ? null : isMarketTradingDay(NYSE, held) ? held : priorMarketSessionYmd(NYSE, held);
  if (session == null) {
    throw new Error(`Risky Norris off-hours overlay: no NYSE session before ${now.toISOString()}`);
  }
  const closes = new Map<string, number>();
  const closeOf = (ticker: string): number => {
    let c = closes.get(ticker);
    if (c == null) {
      c = sessionClose(ticker, session, now);
      closes.set(ticker, c);
    }
    return c;
  };
  const off = rnOffHoursLegPrice(legs);
  const base = basketReturnForHoldings(holdings, meta.composition_date, session, { now, legPrice: closeOf });
  const moved = basketReturnForHoldings(holdings, meta.composition_date, session, {
    now,
    legPrice: (t) => off(t) ?? closeOf(t),
  });
  const ratio = moved / base;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new Error(`Risky Norris off-hours overlay: invalid ratio ${ratio}`);
  }
  return ratio;
}

export type RnTodayOffHours =
  | { kind: "proxy"; legs: RnOffHoursLegs }
  | { kind: "official"; ratio: number; legs: RnOffHoursLegs };

/**
 * What today's cuota of a Risky Norris / APV series takes from the off-hours trades: the legs
 * for the held proxy (`proxyApplies`), the ratio for the official cuota, or null (the variant is
 * inactive, or no leg traded). The one rule `fintualCertPositionMeta` and `fundPriceAt` share.
 */
export function rnTodayOffHours(now: Date, proxyApplies: boolean): RnTodayOffHours | null {
  const legs = rnBasketOffHoursLegs(now);
  if (legs == null) return null;
  return proxyApplies ? { kind: "proxy", legs } : { kind: "official", ratio: rnOfficialCuotaOffHoursRatio(legs, now), legs };
}
