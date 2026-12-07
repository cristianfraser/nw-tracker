/**
 * Off-hours US stock prices (docs/off-hours-prices-plan.md): from 2026-12-06 US exchanges trade
 * 23 hours a day, five days a week. The official 16:00 close stays the day's close; off-hours
 * trades are kept apart (`live_market_quotes.price_session`, migration 421) and read only while
 * the off-hours setting is on.
 *
 * | ET          | Session                                              |
 * |-------------|------------------------------------------------------|
 * | 04:00–09:30 | pre-market (the trading day's own date)              |
 * | 09:30–16:00 | regular                                              |
 * | 16:00–20:00 | post-market (the trading day's own date)             |
 * | 20:00–21:00 | pause                                                |
 * | 21:00–04:00 | overnight, counts toward the NEXT trading day        |
 *
 * Friday 20:00 → Sunday 21:00 is closed. An overnight session runs only into a trading day that
 * starts the next calendar day (Sunday night into Monday, Thursday night into Friday); one into
 * a later day (Friday night, the night before a holiday) is not a session.
 */
import { noteLiveTickerRead } from "./cacheDependencies.js";
import { deploymentProfile } from "./config.js";
import { isNyseTradingDay, nextNyseSessionYmd } from "./marketHolidays.js";
import { nyseWallClock } from "./nyseSession.js";

export type OffHoursSession = "pre" | "post" | "overnight";
/** What a `live_market_quotes` row was traded in. */
export type PriceSession = "regular" | OffHoursSession;

export const OFF_HOURS_SESSIONS: readonly OffHoursSession[] = ["pre", "post", "overnight"];

/**
 * Whether today's NYSE prices read the latest off-hours trade. Phase 2 stores it in the unlogged
 * `display_settings` table; until then it is off. The demo is always off.
 */
export function offHoursPricesEnabled(): boolean {
  if (deploymentProfile().demo) return false;
  return false;
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

/**
 * The NYSE off-hours session an instant falls in, with the trade date it counts toward, or null
 * (the regular session, the pause, the weekend, a holiday). Pre- and post-market belong to their
 * own trading day; overnight to the next one.
 */
export function nyseOffHoursSessionAt(at: Date): { session: OffHoursSession; sessionYmd: string } | null {
  const ny = nyseWallClock(at);
  const minutes = ny.hour * 60 + ny.minute;
  if (minutes >= 21 * 60) {
    const next = nextNyseSessionYmd(ny.ymd);
    return next != null && next === addDaysYmd(ny.ymd, 1) ? { session: "overnight", sessionYmd: next } : null;
  }
  if (!isNyseTradingDay(ny.ymd)) return null;
  if (minutes < 4 * 60) return { session: "overnight", sessionYmd: ny.ymd };
  if (minutes < 9 * 60 + 30) return { session: "pre", sessionYmd: ny.ymd };
  if (minutes < 16 * 60) return null;
  if (minutes < 20 * 60) return { session: "post", sessionYmd: ny.ymd };
  return null;
}

/**
 * The live input an off-hours price of `ticker` is announced and read under (`SPY@OH`): a write
 * of an off-hours row publishes this, never the ticker, so with the setting off an off-hours
 * trade drops no cache and refetches no tab. Upper case, like every ticker input.
 */
export function offHoursLiveInputKey(ticker: string): string {
  return `${ticker.toUpperCase()}@OH`;
}

/** A dependency node read `ticker`'s off-hours price (or the gate that decides whether to). */
export function noteLiveOffHoursRead(ticker: string): void {
  noteLiveTickerRead(offHoursLiveInputKey(ticker));
}
