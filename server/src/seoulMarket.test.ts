import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { placeAccount } from "./accountPlacement.js";
import { accountValueAt } from "./accountValue.js";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { accountTodayValue } from "./accountTodayValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "./chileDate.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { equityEodMarketSyncDue } from "./equityEodSync.js";
import { yahooBarYmdFromUnix } from "./equityYahooEod.js";
import { loadedFxPairs } from "./fxPairsSync.js";
import { liveDayAnchorYmd, liveDayConversionYmd } from "./liveDayAnchor.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import {
  isMarketTradingDay,
  marketDisplaySessionYmd,
  marketForYahooTimeZone,
  nextMarketSessionYmd,
  priorMarketSessionYmd,
} from "./marketSession.js";
import { anyPricedMarketTradingDays, listPricedSessionMarketIds } from "./marketSymbols.js";
import type { TsUnit } from "./rates.js";
import type { MarketDisplaySeriesRow } from "./marketDisplaySeriesTypes.js";
import { watchlistStatsForRow } from "./watchlistStats.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * A Seoul stock under decision B1 (docs/history/market-data-model-plan.md §3): the KRX session opens at
 * 21:00 Chile (December: Chile UTC−3, Seoul UTC+9) and is dated the next calendar day, so for three
 * hours a day a live price belongs to a session after Chile today.
 */

const TICKER = "VITESTKRX.KS";
const SHARES = 10;
const RATE_KRW = 1400;
const UNITS: readonly TsUnit[] = ["clp", "usd", "eur"];

/** Two consecutive KRX sessions D → N (N the next calendar day) with the dollar on file both days. */
let sessionD = "";
let sessionN = "";
let id = 0;
let cashId = 0;

const restoreTables = snapshotTables(["live_market_quotes", "mark_input_changes"]);

const chile = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "America/Santiago");
const seoul = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "Asia/Seoul");

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const days = db.prepare(`SELECT date FROM fx_daily ORDER BY date DESC LIMIT 120`).all() as { date: string }[];
  const fxDays = new Set(days.map((d) => d.date));
  for (const { date } of days.slice(10)) {
    const next = chileCalendarAddDays(date, 1);
    if (!fxDays.has(next) || !isMarketTradingDay("seoul", date) || nextMarketSessionYmd("seoul", date) !== next) continue;
    // December-like offsets keep the hours below exact: Chile on summer time (UTC−3).
    if (chile(date, 12, 0).getUTCHours() !== 15) continue;
    sessionD = date;
    sessionN = next;
    break;
  }
  if (sessionN === "") throw new Error("no two consecutive KRX sessions in Chile summer with the dollar on file");

  declareTestInstrument(TICKER, { market_kind: "seoul", quote_currency: "krw", instrument_type: "EQUITY", display_symbol: "VITESTKRX" });
  const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number };
  id = Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker)
         VALUES (?, 'Vitest · Seoul', 'vitest-seoul', 'vitest-seoul', ?)`
      )
      .run(leaf.id, TICKER).lastInsertRowid
  );
  placeAccount(id);
  const buyYmd = chileCalendarAddDays(sessionD, -20);
  // Bought with dollars at a broker, as the demo's IBKR does (10 × 100 000 won at 1 400).
  const cashGroup = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cash_savings__broker_usd__usd'`).get() as { id: number };
  cashId = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · Seoul cash', 'vitest-seoul-cash', 'vitest-seoul-cash')`)
      .run(cashGroup.id).lastInsertRowid
  );
  placeAccount(cashId);
  insertMovement({ accountId: cashId, amount: 800, currency: "usd", occurredOn: chileCalendarAddDays(buyYmd, -1), flowKind: "deposit", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: cashId, toAccountId: id, amount: 714.29, currency: "usd", occurredOn: buyYmd, unitsDelta: String(SHARES), flowKind: "stock_buy", evidence: APP_EVIDENCE });
  const rate = db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('usd', 'krw', ?, ?, 'vitest')`);
  for (let d = chileCalendarAddDays(buyYmd, -5); d <= sessionD; d = chileCalendarAddDays(d, 1)) rate.run(d, RATE_KRW);
  const bar = db.prepare(`INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'krw')`);
  bar.run(TICKER, buyYmd, 100_000);
  bar.run(TICKER, priorMarketSessionYmd("seoul", sessionD)!, 100_000);
  bar.run(TICKER, sessionD, 103_000);
  clearAggregationCache();
});

afterEach(() => clearAggregationCache());

afterAll(() => {
  restoreTables();
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM fx_rates WHERE base = 'usd' AND quote = 'krw' AND source = 'vitest'`).run();
  db.prepare(`DELETE FROM movements WHERE ? IN (account_id, from_account_id, to_account_id) OR ? IN (account_id, from_account_id, to_account_id)`).run(id, cashId);
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(id, cashId);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
  // The watchlist sync gives the account's ticker a display series of its own.
  db.prepare(`DELETE FROM market_display_series WHERE source = 'account' AND kind = 'equity' AND upper(series_key) = ?`).run(TICKER);
  vi.useRealTimers();
  clearAggregationCache();
});

/** Session N's live price, as the poll writes it (dated by Yahoo's bar day: the Seoul date). */
function writeLive(value: number, at: Date): void {
  insertLiveMarketQuote({
    symbol: TICKER,
    kind: "equity",
    currency: "krw",
    value,
    session_ymd: sessionN,
    previous_value: 103_000,
    fetched_at: at.toISOString(),
  });
}

/** The value of `shares × krw` in `unit` on `ymd`: through the account's own reader at a stored day. */
function settledValue(ymd: string, unit: TsUnit): number {
  return accountValueAt(id, ymd, unit, { settled: true })!.value;
}

describe("a Seoul account across the Chile evening (decision B1)", () => {
  it("21:30 Chile on D: session N is live, its «Día» is against D's close, converted at Chile today", () => {
    const at = chile(sessionD, 21, 30);
    vi.setSystemTime(at);
    expect(marketDisplaySessionYmd("seoul", at)).toBe(sessionN);
    writeLive(105_000, at);
    expect(liveDayAnchorYmd(id)).toBe(sessionD);
    expect(liveDayConversionYmd(id)).toBe(sessionD);
    for (const unit of UNITS) {
      const row = buildDashboardAccountRow(id, unit)!;
      const anchor = settledValue(sessionD, unit);
      // The anchor is D's stored close (103 000 a share), never today's live price.
      expect(row.prior_day_close, unit).toBeCloseTo(anchor, 2);
      expect(row.current_value! / anchor, unit).toBeCloseTo(105_000 / 103_000, 6);
      expect(row.delta_day, unit).toBeCloseTo(row.current_value! - anchor, 2);
    }
  });

  it("21:30 Chile: the watchlist chip is the account's own day move, at Chile today's rate", () => {
    const at = chile(sessionD, 21, 30);
    vi.setSystemTime(at);
    writeLive(105_000, at);
    const row: MarketDisplaySeriesRow = {
      id: 9998,
      slug: "vitest-seoul",
      label: "Vitest Seoul",
      label_i18n_key: null,
      sort_order: 0,
      kind: "equity",
      series_key: TICKER,
      show_in_marquee: 0,
      show_in_rates: 0,
      rates_chart_title: null,
      source: "manual",
    };
    for (const unit of UNITS) {
      const stats = watchlistStatsForRow(row, at, unit);
      const acct = buildDashboardAccountRow(id, unit)!;
      // The chip reads the mid, the account its sale side: one rate day, a spread apart.
      expect(Math.abs((stats.value! * SHARES) / acct.current_value! - 1), unit).toBeLessThan(0.005);
      expect(stats.changes!.day_pct!, unit).toBeCloseTo((105_000 / 103_000 - 1) * 100, 6);
    }
  });

  it("21:30 Chile: the account page's 1D cell is the row's «Día»", async () => {
    const at = chile(sessionD, 21, 30);
    vi.setSystemTime(at);
    writeLive(105_000, at);
    for (const unit of UNITS) {
      clearAggregationCache();
      const bundle = (await buildAccountDetailBundle(id, unit, "monthly"))!;
      const d1 = bundle.period_returns!.periods.find((c) => c.period === "d1")!;
      const acct = buildDashboardAccountRow(id, unit)!;
      expect(d1.nominal_pl, unit).toBeCloseTo(acct.delta_day!, 2);
      expect(d1.window_start_date, unit).toBe(sessionD);
    }
  }, 60_000);

  it("21:30 Chile: the home bundle builds in every unit (totals and parts on one rate day)", async () => {
    const at = chile(sessionD, 21, 30);
    vi.setSystemTime(at);
    writeLive(105_000, at);
    for (const unit of UNITS) {
      clearAggregationCache();
      const bundle = await buildDashboardPageBundle(unit);
      expect(bundle.dash.accounts.some((a) => a.account_id === id), unit).toBe(true);
    }
  }, 60_000);

  it("23:59 Chile: Chile today's point is the live value", () => {
    const at = chile(sessionD, 23, 59);
    vi.setSystemTime(at);
    writeLive(106_000, at);
    const live = accountTodayValue(id)!;
    expect(accountValueAt(id, sessionD, "clp")!.value).toBeCloseTo(live.value_clp, 2);
    expect(live.value_clp / settledValue(sessionD, "clp")).toBeCloseTo(106_000 / 103_000, 6);
  });

  it("00:05 Chile on N: D's point is back on its bar, «Día» still against D's close", () => {
    const at = chile(sessionN, 0, 5);
    vi.setSystemTime(at);
    writeLive(106_000, at);
    expect(accountValueAt(id, sessionD, "clp")!.value).toBeCloseTo(settledValue(sessionD, "clp"), 2);
    expect(liveDayAnchorYmd(id)).toBe(sessionD);
    expect(liveDayConversionYmd(id)).toBe(sessionN);
    const row = buildDashboardAccountRow(id, "clp")!;
    expect(row.current_value! - row.prior_day_close!).toBeCloseTo(row.delta_day!, 2);
  });

  it("03:45 Chile on N (after the 15:30 close): the held print until the bar lands", () => {
    const at = chile(sessionN, 3, 45);
    vi.setSystemTime(at);
    writeLive(104_000, seoul(sessionN, 15, 30));
    const v = accountTodayValue(id)!;
    expect(v.native_value).toBeCloseTo(SHARES * 104_000, 6);
  });

  it("the end-of-day run is due its lag after the close, for the session's own date", () => {
    expect(equityEodMarketSyncDue("seoul", seoul(sessionN, 15, 40))).toBe(sessionD);
    expect(equityEodMarketSyncDue("seoul", seoul(sessionN, 15, 45))).toBe(sessionN);
    // Yahoo stamps a KRX bar at 09:00 Seoul (00:00 UTC): dated the exchange's day.
    expect(yahooBarYmdFromUnix(TICKER, seoul(sessionN, 9, 0).getTime() / 1000)).toBe(sessionN);
    expect(marketForYahooTimeZone("Asia/Seoul")).toBe("seoul");
  });

  it("a Korean holiday is no session: the display day stays on the session before it", () => {
    const year = sessionD.slice(0, 4);
    // Christmas is a KRX holiday every year.
    const holiday = `${year}-12-25`;
    expect(isMarketTradingDay("seoul", holiday)).toBe(false);
    expect(marketDisplaySessionYmd("seoul", seoul(holiday, 12, 0))).toBe(priorMarketSessionYmd("seoul", holiday));
  });

  it("a market with an instrument is priced: its pair loads, its trading days count", () => {
    expect(listPricedSessionMarketIds()).toContain("seoul");
    expect(loadedFxPairs().map((p) => p.code)).toContain("krw");
    expect(anyPricedMarketTradingDays([sessionN])).toEqual([true]);
    // Tokyo and Hong Kong have no instrument here: they mark no day and load no pair.
    expect(listPricedSessionMarketIds()).not.toContain("tokyo");
    expect(loadedFxPairs().map((p) => p.code)).not.toContain("jpy");
  });
});
