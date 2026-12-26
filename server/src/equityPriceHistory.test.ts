import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { syncEquityEodFromYahoo } from "./equityEodSync.js";
import { ensurePositionEquityHistory } from "./equityPositionHistoryFetch.js";
import { equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { ensureEquityDailyHistoryForWatchlist } from "./equityDailyWatchlistBackfill.js";
import { listEquitySplits, settleAllStockSplitRows } from "./equitySplits.js";
import { EQUITY_EOD_RECENT_DAYS, equityEodLookbackDays, equityPriceHistoryMissingFrom } from "./equityPriceHistory.js";

/** A registered synthetic New York symbol with no stored close. */
const TICKER = "ZZPXHIST";
const NOW = new Date("2026-12-01T22:00:00Z");
const FIRST_DAY = "2026-03-02";
let stock = 0;
let cash = 0;
const movementIds: number[] = [];

/** Yahoo's daily chart for the symbol: one bar per day at the New York open. */
function chart(days: readonly string[], split?: { on: string; numerator: number }): string {
  const timestamp = days.map((d) => Date.parse(`${d}T14:30:00Z`) / 1000);
  const events = split ? { splits: { s: { date: Date.parse(`${split.on}T14:30:00Z`) / 1000, numerator: split.numerator, denominator: 1 } } } : undefined;
  return JSON.stringify({
    chart: { result: [{ meta: { currency: "USD", symbol: TICKER }, timestamp, events, indicators: { quote: [{ close: days.map((_, i) => 20 + i) }] } }], error: null },
  });
}

function stubYahoo(respond: (url: string) => Response | Promise<Response>): string[] {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    return respond(url);
  });
  return urls;
}

beforeAll(() => {
  db.prepare(
    `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
     VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'yahoo', '2026-01-01T00:00:00.000Z')`
  ).run(TICKER, TICKER);
  const group = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
  const account = (slug: string, name: string, ticker: string | null) =>
    Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`)
        .run(group(slug), `vitest price history ${name}`, `vitest:price-history|${name}`, ticker).lastInsertRowid
    );
  cash = account("cash_eqs__cash_savings__broker_usd__usd", "USD", null);
  stock = account("brokerage_acciones__spy", "stock", TICKER);
  const buy = db.prepare(
    `INSERT INTO movements (occurred_on, from_account_id, to_account_id, amount_minor, currency, units_delta, flow_kind, note)
     VALUES (?, ?, ?, 5000, 'usd', '2', 'stock_buy', 'vitest price history buy')`
  );
  movementIds.push(Number(buy.run(FIRST_DAY, cash, stock).lastInsertRowid));
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM market_symbol_fetch_errors WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM equity_splits WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM movements WHERE account_id = ? AND flow_kind = 'stock_split'`).run(stock);
});

afterAll(() => {
  db.prepare(`DELETE FROM movements WHERE id IN (${movementIds.map(() => "?").join(",")})`).run(...movementIds);
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(stock, cash);
  // The watchlist row the dashboard builder adds for the account's ticker.
  db.prepare(`DELETE FROM market_display_series WHERE source = 'account' AND kind = 'equity' AND series_key = ?`).run(TICKER);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
});

describe("a position older than every stored price of its ticker", () => {
  it("is a state its row shows, never a failed dashboard", () => {
    expect(equityPriceHistoryMissingFrom(stock)).toBe(FIRST_DAY);
    expect(equityPriceHistoryMissingFrom(cash)).toBeNull();
    const row = buildDashboardAccountRow(stock, "clp");
    expect(row).toMatchObject({ price_history_missing_from: FIRST_DAY });
    // A sale to nothing leaves a day valued (zero shares) after days with money and no price: still no failure.
    const sale = Number(
      db
        .prepare(
          `INSERT INTO movements (occurred_on, from_account_id, to_account_id, amount_minor, currency, units_delta, flow_kind, note)
           VALUES ('2026-11-10', ?, ?, 6000, 'usd', '2', 'stock_sell', 'vitest price history sell')`
        )
        .run(stock, cash).lastInsertRowid
    );
    movementIds.push(sale);
    try {
      expect(buildDashboardAccountRow(stock, "clp")).toMatchObject({ price_history_missing_from: FIRST_DAY });
    } finally {
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(sale);
      movementIds.pop();
    }
  });

  it("is the same state on another market, whose history no sync reads back", () => {
    db.prepare(`UPDATE market_symbols SET market_kind = 'santiago', quote_currency = 'clp' WHERE ticker = ?`).run(TICKER);
    try {
      expect(buildDashboardAccountRow(stock, "clp")).toMatchObject({ price_history_missing_from: FIRST_DAY });
    } finally {
      db.prepare(`UPDATE market_symbols SET market_kind = 'nyse', quote_currency = 'usd' WHERE ticker = ?`).run(TICKER);
    }
  });

  it("has its whole stretch read by the next end-of-day sync, in one request and one write", async () => {
    expect(equityEodLookbackDays(TICKER, NOW)).toBeGreaterThan(274);
    const urls = stubYahoo(() => new Response(chart(["2026-02-25", FIRST_DAY, "2026-11-30", "2026-12-01"]), { status: 200 }));
    const [result] = await syncEquityEodFromYahoo([TICKER], { now: NOW });
    expect(result).toMatchObject({ ticker: TICKER, rows: 4 });
    expect(urls).toHaveLength(1);
    const period1 = Number(new URL(urls[0]!).searchParams.get("period1"));
    expect(period1).toBeLessThanOrEqual(Date.parse(`${FIRST_DAY}T00:00:00Z`) / 1000 - 6 * 86_400);
    expect(equityPriceHistoryMissingFrom(stock)).toBeNull();
    expect(buildDashboardAccountRow(stock, "clp")).not.toHaveProperty("price_history_missing_from");
    // Loaded: the next run reads the recent days only.
    expect(equityEodLookbackDays(TICKER, NOW)).toBe(EQUITY_EOD_RECENT_DAYS);
  });

  it("stores nothing of a ticker whose read fails: the state stays until a run succeeds", async () => {
    stubYahoo(() => new Response("upstream down", { status: 502 }));
    const [result] = await syncEquityEodFromYahoo([TICKER], { now: NOW });
    expect(result).toMatchObject({ ticker: TICKER, rows: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM equity_daily WHERE ticker = ?`).get(TICKER)).toEqual({ n: 0 });
    expect(equityPriceHistoryMissingFrom(stock)).toBe(FIRST_DAY);
  });

  it("is read back without waiting for an end-of-day run, though its latest close is on file", async () => {
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close) VALUES (?, '2026-11-30', 30)`).run(TICKER);
    const urls = stubYahoo(() => new Response(chart(["2026-02-25", FIRST_DAY, "2026-11-30", "2026-12-01"]), { status: 200 }));
    // A Saturday: no session, so nothing else would ask.
    expect(await ensurePositionEquityHistory(new Date("2026-12-05T15:00:00Z"), [TICKER])).toBe(1);
    expect(urls).toHaveLength(1);
    expect(equityPriceHistoryMissingFrom(stock)).toBeNull();
    expect(await ensurePositionEquityHistory(new Date("2026-12-05T15:05:00Z"), [TICKER])).toBe(0);
    expect(urls).toHaveLength(1);
  });

  it("asks a provider with nothing that old once a day, not at every tick", async () => {
    const urls = stubYahoo(() => new Response(chart(["2026-11-30", "2026-12-01"]), { status: 200 }));
    await ensurePositionEquityHistory(new Date("2026-12-06T15:00:00Z"), [TICKER]);
    await ensurePositionEquityHistory(new Date("2026-12-06T15:05:00Z"), [TICKER]);
    expect(urls).toHaveLength(1);
    expect(equityPriceHistoryMissingFrom(stock)).toBe(FIRST_DAY);
    await ensurePositionEquityHistory(new Date("2026-12-07T15:00:00Z"), [TICKER]);
    expect(urls).toHaveLength(2);
  });

  it("records a split the stored closes were already adjusted for, once", async () => {
    // The watchlist's closes from after the first day, stored before splits came with them.
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close) VALUES (?, '2026-05-29', 22), (?, '2026-11-30', 24)`).run(TICKER, TICKER);
    stubYahoo(() => new Response(chart(["2026-02-25", FIRST_DAY, "2026-05-29", "2026-06-10", "2026-11-30"], { on: "2026-06-10", numerator: 10 }), { status: 200 }));
    await ensurePositionEquityHistory(new Date("2026-12-09T15:00:00Z"), [TICKER]);
    expect(equityShareUnitsThroughYmd(stock, "2026-06-09")).toBe(2);
    expect(equityShareUnitsThroughYmd(stock, "2026-12-09")).toBe(20);
    expect(db.prepare(`SELECT close FROM equity_daily WHERE ticker = ? ORDER BY trade_date`).pluck().all(TICKER)).toEqual([20, 21, 22, 23, 24]);
    // The next end-of-day run lists it again: the same split, the same shares.
    await syncEquityEodFromYahoo([TICKER], { now: new Date("2026-12-09T22:00:00Z") });
    expect(settleAllStockSplitRows()).toEqual([]);
    expect(equityShareUnitsThroughYmd(stock, "2026-12-09")).toBe(20);
  });

  it("whose first day the watchlist's history already covers gets the split that history brought", async () => {
    db.prepare(`UPDATE accounts SET equity_ticker = NULL WHERE id = ?`).run(stock);
    try {
      const urls = stubYahoo(() => new Response(chart(["2025-11-24", FIRST_DAY, "2026-06-10", "2026-12-01"], { on: "2026-06-10", numerator: 10 }), { status: 200 }));
      expect(await ensureEquityDailyHistoryForWatchlist(TICKER, "2026-12-01")).toBe(true);
      expect(listEquitySplits(TICKER)).toHaveLength(1);
      // The position comes after: its prices reach back, so nothing is asked of the provider again.
      db.prepare(`UPDATE accounts SET equity_ticker = ? WHERE id = ?`).run(TICKER, stock);
      expect(await ensurePositionEquityHistory(new Date("2026-12-10T15:00:00Z"), [TICKER])).toBe(0);
      expect(urls).toHaveLength(1);
      expect(equityShareUnitsThroughYmd(stock, "2026-12-01")).toBe(2);
      expect(settleAllStockSplitRows()).toMatchObject([{ account_id: stock, status: "written" }]);
      expect(equityShareUnitsThroughYmd(stock, "2026-12-01")).toBe(20);
      expect(settleAllStockSplitRows()).toEqual([]);
    } finally {
      db.prepare(`UPDATE accounts SET equity_ticker = ? WHERE id = ?`).run(TICKER, stock);
    }
  });
});
