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
import { forgetOffHoursPricesSettingForTest, offHoursLiveInputKey, offHoursVariantActive, runInOffHoursMode, setOffHoursPricesSetting, unannouncedOffHoursWriteCount } from "./offHoursPrices.js";
import { nextNyseSessionEdgeMs, runOffHoursSessionEdge } from "./offHoursSessionEdges.js";
import { snapshotTables } from "./test/snapshotTables.js";

/**
 * The off-hours cache variant (docs/off-hours-prices-plan.md Phase 4): figures served from cache
 * after a switch, an off-hours trade or a session edge equal a build from an empty cache at the
 * same instant, and switching back off serves exactly what the app served before.
 */
const restoreTables = snapshotTables(["live_market_quotes", "mark_input_changes"]);

/** A NYSE stock account of the test person holding shares on the latest day with a stored bar. */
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

/**
 * The bundle without `fx_coverage.conversion_warnings`: a rebuild on cached inputs loses them
 * after any tick (an existing gap, not the mode's), so they are no figure to compare.
 */
function bundleFigures(b: unknown): string {
  return JSON.stringify(b, (k, v) => (k === "conversion_warnings" ? undefined : v));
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
    const last = db.prepare(`SELECT max(trade_date) AS d FROM equity_daily WHERE ticker = ?`).get(c.ticker) as { d: string | null };
    if (last.d == null) continue;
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
  });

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

  it("with the setting off, a stored off-hours trade drops nothing and moves no stamp", async () => {
    at(ny(17, 0));
    clearAggregationCache();
    const bundle = await buildDashboardPageBundle("clp");
    const row = JSON.stringify(buildDashboardAccountRow(accountId, "clp"));
    const stamp = liveQuotesStamp();
    const before = unannouncedOffHoursWriteCount();
    at(ny(17, 31));
    const { changedTickers } = writeStreamOffHoursQuotes(
      [{ symbol: ticker, price: lastClose() * 1.07, timeMs: ny(17, 30).getTime(), previousClose: null, session: "post", sessionYmd: day }],
      ny(17, 31)
    );
    expect(changedTickers).toEqual([ticker]);
    expect(liveQuotesStamp()).toBe(stamp);
    expect(unannouncedOffHoursWriteCount()).toBe(before + 1);
    // The bundle stays cached (the very object): nothing was dropped; the row reads as before.
    expect(await buildDashboardPageBundle("clp")).toBe(bundle);
    expect(JSON.stringify(buildDashboardAccountRow(accountId, "clp"))).toBe(row);
    // The trade is on file for a switch.
    expect(runInOffHoursMode(true, () => buildDashboardAccountRow(accountId, "clp"))?.price_session).toBe("post");
  });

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
