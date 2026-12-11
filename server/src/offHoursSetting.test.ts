import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { equityOffHoursTodayQuote } from "./equityQuote.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { liveQuoteMovesSince, resetLiveQuotesStampForTest } from "./liveQuotesStamp.js";
import {
  forgetOffHoursPricesSettingForTest,
  offHoursPricesEnabled,
  offHoursVariantActive,
  runInOffHoursMode,
  setOffHoursPricesSetting,
} from "./offHoursPrices.js";
import { registerMarketRoutes } from "./routes/market.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { watchlistStatsForRow } from "./watchlistStats.js";

/**
 * The off-hours prices setting (docs/off-hours-prices-plan.md Phases 2–3): the stored switch, its
 * route, and the price rule a NYSE stock's today price follows while it is on.
 */
const T = "VTOFFQ";

function deleteRows(): void {
  db.prepare(`DELETE FROM live_market_quotes WHERE symbol = ?`).run(T);
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(T);
}

function restoreSetting(): void {
  db.prepare(`UPDATE display_settings SET off_hours_prices = 0, updated_at = NULL WHERE id = 1`).run();
  forgetOffHoursPricesSettingForTest();
}

beforeAll(() => {
  declareTestInstrument(T);
});

afterEach(() => {
  deleteRows();
  restoreSetting();
  vi.unstubAllEnvs();
});

afterAll(() => {
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(T);
});

function seedClose(tradeDate: string, close: number): void {
  db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'usd')`).run(T, tradeDate, close);
}

function seedOffHours(value: number, session: "pre" | "post" | "overnight", sessionYmd: string, tradedAt: string): void {
  insertLiveMarketQuote({
    symbol: T,
    kind: "equity",
    currency: "usd",
    value,
    session_ymd: sessionYmd,
    previous_value: null,
    fetched_at: tradedAt,
    price_session: session,
    traded_at: tradedAt,
  });
}

// December: New York = UTC−5. 2026-12-04 is a Friday, 2026-12-07 a Monday.
const MON_POST_TRADE = "2026-12-07T22:30:00.000Z"; // Mon 17:30 New York
const MON_EVENING = new Date("2026-12-07T23:00:00Z"); // Mon 18:00 New York

describe("the stored setting", () => {
  it("is off until set, and reads what was set", () => {
    expect(offHoursPricesEnabled()).toBe(false);
    setOffHoursPricesSetting(true);
    expect(offHoursPricesEnabled()).toBe(true);
    forgetOffHoursPricesSettingForTest();
    expect(offHoursPricesEnabled()).toBe(true);
  });

  it("a slow-lane build reads the mode it runs in", () => {
    expect(runInOffHoursMode(true, () => offHoursPricesEnabled())).toBe(true);
    setOffHoursPricesSetting(true);
    expect(runInOffHoursMode(false, () => offHoursPricesEnabled())).toBe(false);
  });

  it("is always off on the demo", () => {
    setOffHoursPricesSetting(true);
    vi.stubEnv("DEMO_MODE", "1");
    expect(offHoursPricesEnabled()).toBe(false);
  });

  it("the variant is active only while the regular session is closed", () => {
    setOffHoursPricesSetting(true);
    expect(offHoursVariantActive(MON_EVENING)).toBe(true);
    expect(offHoursVariantActive(new Date("2026-12-07T17:00:00Z"))).toBe(false); // Mon 12:00 New York
    expect(offHoursVariantActive(new Date("2026-12-07T21:03:00Z"))).toBe(false); // 16:03, the close's grace
  });
});

describe("equityOffHoursTodayQuote", () => {
  it("reads the post-market trade against its own session's official close", () => {
    seedClose("2026-12-04", 100);
    seedClose("2026-12-07", 102);
    seedOffHours(105, "post", "2026-12-07", MON_POST_TRADE);
    setOffHoursPricesSetting(true);
    const q = equityOffHoursTodayQuote(T, MON_EVENING);
    expect(q).toMatchObject({
      price: 105,
      previous_close: 102,
      official_session_ymd: "2026-12-07",
      session: "post",
      traded_at: MON_POST_TRADE,
      trade_date: "2026-12-07",
    });
  });

  it("is null with the setting off, and during the regular session", () => {
    seedClose("2026-12-04", 100);
    seedOffHours(105, "post", "2026-12-07", MON_POST_TRADE);
    expect(equityOffHoursTodayQuote(T, MON_EVENING)).toBeNull();
    setOffHoursPricesSetting(true);
    expect(equityOffHoursTodayQuote(T, new Date("2026-12-08T17:00:00Z"))).toBeNull(); // Tue 12:00 New York
  });

  it("drops a trade made before the latest official close", () => {
    seedOffHours(105, "post", "2026-12-07", MON_POST_TRADE);
    setOffHoursPricesSetting(true);
    expect(equityOffHoursTodayQuote(T, new Date("2026-12-08T23:00:00Z"))).toBeNull(); // Tue 18:00 New York
  });

  it("holds Sunday night's overnight trade, counted toward Monday", () => {
    seedClose("2026-12-04", 100);
    const sunNight = "2026-12-07T02:30:00.000Z"; // Sun 21:30 New York
    seedOffHours(98, "overnight", "2026-12-07", sunNight);
    setOffHoursPricesSetting(true);
    const q = equityOffHoursTodayQuote(T, new Date("2026-12-07T03:00:00Z"));
    expect(q).toMatchObject({ price: 98, previous_close: 100, session: "overnight", trade_date: "2026-12-07" });
  });

  it("falls back to the prior session's regular print while its bar is not synced", () => {
    insertLiveMarketQuote({
      symbol: T,
      kind: "equity",
      currency: "usd",
      value: 101,
      session_ymd: "2026-12-04",
      previous_value: null,
      fetched_at: "2026-12-04T21:00:00.000Z",
      price_session: "regular",
      traded_at: "2026-12-04T21:00:00.000Z",
    });
    seedOffHours(98, "overnight", "2026-12-07", "2026-12-07T02:30:00.000Z");
    setOffHoursPricesSetting(true);
    expect(equityOffHoursTodayQuote(T, new Date("2026-12-07T03:00:00Z"))?.previous_close).toBe(101);
  });
});

describe("watchlist stats of an off-hours trade", () => {
  it("dates Sunday night's overnight trade on its New York day and shows its real change", () => {
    seedClose("2026-11-27", 95);
    seedClose("2026-12-03", 99);
    seedClose("2026-12-04", 100);
    seedOffHours(98, "overnight", "2026-12-07", "2026-12-07T02:30:00.000Z"); // Sun 21:30 New York
    setOffHoursPricesSetting(true);
    const row = {
      id: 0,
      slug: "vitest_off_hours",
      label: T,
      label_i18n_key: null,
      sort_order: 0,
      kind: "equity" as const,
      series_key: T,
      show_in_marquee: 0,
      show_in_rates: 0,
      rates_chart_title: null,
      source: "builtin" as const,
    };
    const stats = watchlistStatsForRow(row, new Date("2026-12-07T02:35:00Z"), "usd");
    expect(stats).toMatchObject({ value: 98, as_of_date: "2026-12-06", price_session: "overnight" });
    expect(stats.changes?.day_pct).toBeCloseTo(-2, 6);
  });
});

describe("/api/settings/off-hours-prices", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerMarketRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const put = (body: unknown) =>
    fetch(`${base}/api/settings/off-hours-prices`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("reads and stores the switch, and announces the mode move", async () => {
    const before = new Date(Date.now() - 1000).toISOString();
    resetLiveQuotesStampForTest(before);
    expect(await (await fetch(`${base}/api/settings/off-hours-prices`)).json()).toEqual({ enabled: false, available: true });
    const res = await put({ enabled: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, available: true });
    forgetOffHoursPricesSettingForTest();
    expect(offHoursPricesEnabled()).toBe(true);
    expect(liveQuoteMovesSince(before)?.mode).toBe(true);
  });

  it("refuses a body that is not a boolean", async () => {
    const res = await put({ enabled: "yes" });
    expect(res.status).toBe(400);
    expect(offHoursPricesEnabled()).toBe(false);
  });

  it("is unavailable and refused on the demo", async () => {
    vi.stubEnv("DEMO_MODE", "1");
    expect(await (await fetch(`${base}/api/settings/off-hours-prices`)).json()).toEqual({ enabled: false, available: false });
    const res = await put({ enabled: true });
    expect(res.status).toBe(403);
    vi.unstubAllEnvs();
    forgetOffHoursPricesSettingForTest();
    expect(offHoursPricesEnabled()).toBe(false);
  });
});
