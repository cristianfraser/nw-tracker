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
import { AsyncLocalStorage } from "node:async_hooks";
import { noteLiveTickerRead, setCacheKeyVariantPinner, setCacheKeyVariantProvider } from "./cacheDependencies.js";
import { deploymentProfile } from "./config.js";
import { db } from "./db.js";
import { isNyseTradingDay, nextNyseSessionYmd } from "./marketHolidays.js";
import { isNyseRegularSessionOpen, nyseWallClock } from "./nyseSession.js";

import type { OffHoursSession } from "nw-tracker-contracts/dto/market";

export type { OffHoursSession };
/** What a `live_market_quotes` row was traded in. */
export type PriceSession = "regular" | OffHoursSession;

export const OFF_HOURS_SESSIONS: readonly OffHoursSession[] = ["pre", "post", "overnight"];

/** The stored setting, read once: only {@link setOffHoursPricesSetting} writes it, in this process. */
let storedSetting: boolean | null = null;

/** A build for the other mode (the warmer's slow lane): the setting it reads instead of the stored one. */
const modeOverride = new AsyncLocalStorage<boolean>();

/**
 * A cache build pinned to the variant its key was looked up under (`runInCacheKeyVariant`): the
 * build reads that mode whatever the clock or the setting say meanwhile.
 */
const variantPin = new AsyncLocalStorage<boolean>();

/** The stored setting (`display_settings`, migration 422), whatever the deployment. */
export function storedOffHoursPricesSetting(): boolean {
  if (storedSetting == null) {
    const row = db.prepare(`SELECT off_hours_prices FROM display_settings WHERE id = 1`).get() as
      | { off_hours_prices: number }
      | undefined;
    if (!row) throw new Error("display_settings: the settings row is missing (migration 422 seeds it)");
    storedSetting = row.off_hours_prices === 1;
  }
  return storedSetting;
}

/**
 * Whether today's NYSE prices read the latest off-hours trade: the person's setting
 * (`display_settings`), or the mode a slow-lane build runs in. Always off on the demo.
 */
export function offHoursPricesEnabled(): boolean {
  if (deploymentProfile().demo) return false;
  return modeOverride.getStore() ?? storedOffHoursPricesSetting();
}

/**
 * Whether the stream stores off-hours trades: everywhere but the demo, whatever the setting, so
 * switching it on (and the warmer's slow lane building that mode) finds the latest trades already
 * on file. Only the readers follow the setting ({@link offHoursVariantActive}).
 */
export function offHoursTradesStored(): boolean {
  return !deploymentProfile().demo;
}

/** Off-hours price changes written while the setting was off (announced to nobody): the slow lane's cue. */
let unannouncedOffHoursWrites = 0;

export function noteUnannouncedOffHoursWrites(n: number): void {
  unannouncedOffHoursWrites += n;
}

/** How many off-hours price changes were written unannounced (the setting off) since boot. */
export function unannouncedOffHoursWriteCount(): number {
  return unannouncedOffHoursWrites;
}

/** Store the setting. The caller publishes the switch (`publishLiveInputChange(at, { mode: true })`). */
export function setOffHoursPricesSetting(enabled: boolean, at: Date = new Date()): void {
  db.prepare(`UPDATE display_settings SET off_hours_prices = ?, updated_at = ? WHERE id = 1`).run(enabled ? 1 : 0, at.toISOString());
  storedSetting = enabled;
}

/** Tests only: forget the memoized setting (a test that writes the row restores it after). */
export function forgetOffHoursPricesSettingForTest(): void {
  storedSetting = null;
}

/** Run `fn` (and its async continuations) as if the setting were `enabled`: the warmer's slow lane builds the mode not selected. */
export function runInOffHoursMode<T>(enabled: boolean, fn: () => T): T {
  return modeOverride.run(enabled, fn);
}

/**
 * Run `fn` in the stored mode, outside any slow-lane build: a timer or job started from inside
 * one (a warm scheduled by a drop it caused) must not inherit the other mode.
 */
export function outsideOffHoursMode<T>(fn: () => T): T {
  return modeOverride.exit(() => variantPin.exit(fn));
}

/**
 * Whether a NYSE stock's today price reads the off-hours trade now: the setting is on and the
 * regular session (`isNyseRegularSessionOpen`, 09:30–16:05 New York) is closed. While the
 * session is open both modes read the live regular price, so they share every cache entry.
 */
export function offHoursVariantActive(now: Date = new Date()): boolean {
  const pinned = variantPin.getStore();
  if (pinned !== undefined) return pinned;
  return offHoursPricesEnabled() && !isNyseRegularSessionOpen(now);
}

/** The cache key suffix of the off-hours variant (`cacheKeyVariantSuffix`, cacheDependencies.ts). */
export const OFF_HOURS_KEY_SUFFIX = "|oh:1";

setCacheKeyVariantProvider(() => (offHoursVariantActive() ? OFF_HOURS_KEY_SUFFIX : ""));
setCacheKeyVariantPinner((suffix, fn) => variantPin.run(suffix === OFF_HOURS_KEY_SUFFIX, fn));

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
