import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountHoldingQtyAt } from "./accountValue.js";
import { clearAggregationCache, getAggregationCached, publishLiveInputChange } from "./cacheRegistry.js";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { writeStreamOffHoursQuotes } from "./liveMarketQuotesSync.js";
import { liveQuotesStamp } from "./liveQuotesStamp.js";
import { forgetOffHoursPricesSettingForTest, offHoursLiveInputKey, offHoursVariantActive, runInOffHoursMode, setOffHoursPricesSetting } from "./offHoursPrices.js";
import { NYSE, marketSessionTimes } from "./marketSession.js";
import { nextNyseSessionEdgeMs, runOffHoursSessionEdge } from "./marketSessionEdges.js";
import { snapshotTables } from "./test/snapshotTables.js";

/**
 * The off-hours cache variant (docs/off-hours-prices-plan.md Phase 4): figures served from cache
 * after a switch, an off-hours trade or a session edge equal a build from an empty cache at the
 * same instant, and switching back off serves exactly what the app served before.
 */
const restoreTables = snapshotTables(["live_market_quotes", "mark_input_changes"]);

/**
 * For the tests that build the whole dashboard bundle from an empty cache, up to three times: the
 * home server's gate runs them about ten times slower than a laptop, past Vitest's 5 s.
 */
const BUNDLE_BUILD_TIMEOUT_MS = 60_000;

/**
 * A NYSE stock account of the test person holding shares on the latest stored bar's day that closes
 * at 16:00: the instants below are around that close, and an early-close day (24 December) is over by then.
 */
let ticker = "";
let accountId = 0;
let day = "";

const ny = (hour: number, minute: number) => dateAtTimeZoneWallClock(day, hour, minute, "America/New_York");

function at(d: Date): void {
  vi.setSystemTime(d);
}

function setSetting(enabled: boolean, now: Date): void {
  setOffHoursPricesSetting(enabled, now);
  publishLiveInputChange(now.toISOString(), { mode: true });
}

function seedOffHours(value: number, session: "pre" | "post", tradedAt: Date): void {
  insertLiveMarketQuote({
    symbol: ticker,
    kind: "equity",
    currency: "usd",
    value,
    session_ymd: day,
    previous_value: null,
    fetched_at: tradedAt.toISOString(),
    price_session: session,
    traded_at: tradedAt.toISOString(),
  });
  publishLiveInputChange(tradedAt.toISOString(), { tickers: [offHoursLiveInputKey(ticker)], fx: [] });
}

function bundleFigures(b: unknown): string {
  return JSON.stringify(b);
}

function rowCold(): string {
  clearAggregationCache();
  return JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const candidates = db
    .prepare(
      `SELECT a.id, a.equity_ticker AS ticker FROM accounts a JOIN market_symbols m ON m.ticker = a.equity_ticker
       WHERE m.market_kind = 'nyse' AND m.quote_currency = 'usd' AND m.instrument_type IN ('EQUITY', 'ETF') ORDER BY a.id`
    )
    .all() as { id: number; ticker: string }[];
  for (const c of candidates) {
    const bars = db.prepare(`SELECT trade_date AS d FROM equity_daily WHERE ticker = ? ORDER BY trade_date DESC LIMIT 10`).all(c.ticker) as { d: string }[];
    const last = bars.find((b) => marketSessionTimes(NYSE, b.d)?.close === 16 * 60);
    if (last === undefined) continue;
    day = last.d;
    at(ny(18, 0));
    if ((accountHoldingQtyAt(c.id, day)?.qty ?? 0) > 0) {
      ticker = c.ticker;
      accountId = c.id;
      break;
    }
  }
  if (accountId === 0) throw new Error("the test person holds no NYSE stock on its latest bar's day");
});

afterEach(() => {
  db.prepare(`DELETE FROM live_market_quotes WHERE symbol = ? AND price_session != 'regular'`).run(ticker);
  db.prepare(`UPDATE display_settings SET off_hours_prices = 0, updated_at = NULL WHERE id = 1`).run();
  forgetOffHoursPricesSettingForTest();
  clearAggregationCache();
});

afterAll(() => {
  restoreTables();
  vi.useRealTimers();
  clearAggregationCache();
});

function lastClose(): number {
  return (db.prepare(`SELECT close FROM equity_daily WHERE ticker = ? AND trade_date = ?`).get(ticker, day) as { close: number }).close;
}

describe("the off-hours cache variant", () => {
  it("a switch and an off-hours trade serve what a cold build serves; switching back serves what OFF served", async () => {
    at(ny(18, 0));
    const offBundle = bundleFigures(await buildDashboardPageBundle("clp"));
    const offRow = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    expect(JSON.parse(offRow).price_session).toBeUndefined();

    setSetting(true, ny(18, 1));
    at(ny(18, 2));
    buildDashboardAccountRow(accountId, "clp");
    seedOffHours(lastClose() * 1.1, "post", ny(17, 30));
    const warm = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    expect(JSON.parse(warm)).toMatchObject({ price_session: "post", price_traded_at: ny(17, 30).toISOString() });
    expect(warm).toBe(rowCold());
    expect(warm).not.toBe(offRow);
    const onBundle = await buildDashboardPageBundle("clp");
    expect(JSON.stringify(onBundle)).toContain('"off_hours":true');

    setSetting(false, ny(18, 3));
    expect(JSON.stringify(buildDashboardAccountRow(accountId, "clp"))).toBe(offRow);
    expect(bundleFigures(await buildDashboardPageBundle("clp"))).toBe(offBundle);
  }, BUNDLE_BUILD_TIMEOUT_MS);

  it("an entry built on a pre-market trade is not the one read after the close", () => {
    setOffHoursPricesSetting(true, ny(7, 59));
    seedOffHours(lastClose() * 0.9, "pre", ny(7, 0));
    at(ny(8, 0));
    const pre = buildDashboardAccountRow(accountId, "clp");
    expect(pre?.price_session).toBe("pre");

    at(ny(16, 5));
    expect(runOffHoursSessionEdge(ny(16, 5))).toBeGreaterThan(0);
    at(ny(16, 6));
    const after = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    expect(JSON.parse(after).price_session).toBeUndefined();
    expect(after).toBe(rowCold());
  });

  it("the other mode's copy, built in its own keys, is the one a switch reads", () => {
    seedOffHours(lastClose() * 1.05, "post", ny(17, 30));
    at(ny(18, 0));
    const slow = runInOffHoursMode(true, () => JSON.stringify(buildDashboardAccountRow(accountId, "clp")));
    expect(JSON.parse(slow).price_session).toBe("post");
    // OFF still reads its own keys.
    expect(JSON.parse(JSON.stringify(buildDashboardAccountRow(accountId, "clp"))).price_session).toBeUndefined();
    setSetting(true, ny(18, 1));
    expect(JSON.stringify(buildDashboardAccountRow(accountId, "clp"))).toBe(slow);
    expect(slow).toBe(rowCold());
  });

  it("with the setting off, a stored off-hours trade keeps the bare entries, moves no stamp and drops the setting-on copy that read it", async () => {
    at(ny(17, 0));
    clearAggregationCache();
    const bundle = await buildDashboardPageBundle("clp");
    const row = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    seedOffHours(lastClose() * 1.02, "post", ny(16, 30));
    at(ny(17, 1));
    // The warmer's slow lane: the setting-on copy, on the trade on file.
    const onBefore = runInOffHoursMode(true, () => buildDashboardAccountRow(accountId, "clp"));
    expect(onBefore?.price_traded_at).toBe(ny(16, 30).toISOString());
    const stamp = liveQuotesStamp();
    at(ny(17, 31));
    const { changedTickers } = writeStreamOffHoursQuotes(
      [{ symbol: ticker, price: lastClose() * 1.07, timeMs: ny(17, 30).getTime(), previousClose: null, session: "post", sessionYmd: day }],
      ny(17, 31)
    );
    expect(changedTickers).toEqual([ticker]);
    expect(liveQuotesStamp()).toBe(stamp);
    // The bundle stays cached (the very object): nothing in use was dropped; the row reads as before.
    expect(await buildDashboardPageBundle("clp")).toBe(bundle);
    expect(JSON.stringify(buildDashboardAccountRow(accountId, "clp"))).toBe(row);
    // The setting-on copy read the older trade: it is rebuilt on the new one.
    expect(runInOffHoursMode(true, () => buildDashboardAccountRow(accountId, "clp"))?.price_traded_at).toBe(ny(17, 30).toISOString());
  }, BUNDLE_BUILD_TIMEOUT_MS);

  it("a switch after trades written while off serves figures built on one set of prices (2026-12-07)", async () => {
    at(ny(17, 0));
    seedOffHours(lastClose() * 1.02, "post", ny(16, 30));
    // The slow lane builds the setting-on rows and bundle on the first trade.
    await runInOffHoursMode(true, () => buildDashboardPageBundle("clp"));
    // More trades arrive while the setting is off.
    at(ny(17, 10));
    writeStreamOffHoursQuotes(
      [{ symbol: ticker, price: lastClose() * 1.09, timeMs: ny(17, 9).getTime(), previousClose: null, session: "post", sessionYmd: day }],
      ny(17, 10)
    );
    setSetting(true, ny(17, 11));
    at(ny(17, 12));
    const warm = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    expect(JSON.parse(warm).price_traded_at).toBe(ny(17, 9).toISOString());
    expect(warm).toBe(rowCold());
    await expect(buildDashboardPageBundle("clp")).resolves.toBeDefined();
  }, BUNDLE_BUILD_TIMEOUT_MS);

  it("a build reads the variant its key was looked up under, across the close and a switch", () => {
    setSetting(true, ny(16, 4));
    at(ny(16, 4));
    clearAggregationCache();
    // Looked up in session (bare key); the clock passes the close mid-build.
    const inSession = getAggregationCached("daily.series|oh-pin-test|a", () => {
      at(ny(16, 6));
      return offHoursVariantActive();
    });
    expect(inSession).toBe(false);
    // Looked up after the close (the `|oh:1` key); the setting switches off mid-build.
    const closed = getAggregationCached("daily.series|oh-pin-test|b", () => {
      setOffHoursPricesSetting(false, ny(16, 7));
      return offHoursVariantActive();
    });
    expect(closed).toBe(true);
    expect(offHoursVariantActive()).toBe(false);
    clearAggregationCache();
  });
});

describe("nextNyseSessionEdgeMs", () => {
  it("steps through the open and the close's grace, skipping weekends and holidays", () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    // Friday 2026-12-04, New York = UTC−5.
    expect(iso(nextNyseSessionEdgeMs(Date.parse("2026-12-04T12:00:00Z")))).toBe("2026-12-04T14:30:00.000Z");
    expect(iso(nextNyseSessionEdgeMs(Date.parse("2026-12-04T14:30:00Z")))).toBe("2026-12-04T21:05:00.000Z");
    expect(iso(nextNyseSessionEdgeMs(Date.parse("2026-12-04T21:05:00Z")))).toBe("2026-12-07T14:30:00.000Z");
    // Thanksgiving 2026-11-26: Wednesday's close, then Friday's open.
    expect(iso(nextNyseSessionEdgeMs(Date.parse("2026-11-25T21:05:00Z")))).toBe("2026-11-27T14:30:00.000Z");
  });
});
