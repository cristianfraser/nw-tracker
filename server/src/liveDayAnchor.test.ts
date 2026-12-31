import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountHoldingQtyAt, accountValueAt, accountValueInUnitFromClp } from "./accountValue.js";
import { accountTodayValue, todayValueInUnit } from "./accountTodayValue.js";
import { clearAggregationCache, ensureCacheFresh, publishLiveInputChange } from "./cacheRegistry.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "./chileDate.js";
import { buildDashboardAccountRow, buildDashboardNavContext } from "./dashboardAccounts.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { netDepositFlowBetween } from "./flowsDeposits.js";
import { dayMarketOf, liveDayAnchorYmd, liveDayConversionYmd } from "./liveDayAnchor.js";
import * as rnProxyValuationDay from "./rnProxyValuationDay.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { isChileBusinessDay, priorChileBusinessDayYmd } from "./marketHolidays.js";
import { forgetOffHoursPricesSettingForTest, offHoursLiveInputKey, setOffHoursPricesSetting } from "./offHoursPrices.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import type { GroupGlanceRowDto } from "nw-tracker-contracts/dto/groups";
import type { TsUnit } from "./rates.js";
import { NYSE, nextMarketSessionYmd, priorMarketSessionYmd } from "./marketSession.js";

/**
 * The live «Día» of a market account is its regular session's change (docs/history/live-day-anchor-plan.md):
 * before the open it is the last session's P/L — exactly the daily series' P/L of that session, in
 * every unit — and from the open on, today's session against the close before it.
 */

/** A NYSE stock of the test person, two consecutive sessions D → N with no movement of it around them. */
let accountId = 0;
let ticker = "";
let sessionD = "";
let sessionN = "";

const UNITS: readonly TsUnit[] = ["clp", "usd", "eur"];

const ny = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "America/New_York");

/** The daily identity: value(day) − value(day − 1) − flows over (day − 1, day]. */
function dailyPl(ymd: string, unit: TsUnit): number {
  const before = chileCalendarAddDays(ymd, -1);
  const v = accountValueAt(accountId, ymd, unit)?.value;
  const p = accountValueAt(accountId, before, unit)?.value;
  if (v == null || p == null) throw new Error(`no value around ${ymd}`);
  return v - p - netDepositFlowBetween(accountId, before, ymd, unit);
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const candidates = db
    .prepare(
      `SELECT a.id, a.equity_ticker AS ticker FROM accounts a JOIN market_symbols m ON m.ticker = a.equity_ticker
       WHERE m.market_kind = 'nyse' AND m.quote_currency = 'usd' AND m.instrument_type IN ('EQUITY', 'ETF') ORDER BY a.id`
    )
    .all() as { id: number; ticker: string }[];
  const movementBetween = db.prepare(
    `SELECT 1 FROM movements WHERE @id IN (account_id, from_account_id, to_account_id) AND occurred_on > @after AND occurred_on <= @through LIMIT 1`
  );
  for (const c of candidates) {
    const bars = db
      .prepare(`SELECT trade_date AS d FROM equity_daily WHERE ticker = ? ORDER BY trade_date DESC LIMIT 60`)
      .all(c.ticker) as { d: string }[];
    // Walk back from a few sessions before the last bar, so N's bar and fx are on file.
    for (const { d } of bars.slice(5)) {
      const n = nextMarketSessionYmd(NYSE, d);
      const prev = priorMarketSessionYmd(NYSE, d);
      if (n == null || prev == null) continue;
      vi.setSystemTime(ny(n, 12, 0));
      const qty = (ymd: string) => accountHoldingQtyAt(c.id, ymd)?.qty ?? 0;
      const held = qty(prev);
      if (!(held > 0)) continue;
      if ([chileCalendarAddDays(d, -1), d, chileCalendarAddDays(n, -1), n].some((y) => qty(y) !== held)) continue;
      if (movementBetween.get({ id: c.id, after: prev, through: n }) !== undefined) continue;
      const fx = (ymd: string) =>
        (db.prepare(`SELECT clp_per_usd AS r FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`).get(ymd) as { r: number } | undefined)?.r;
      if (fx(d) == null || fx(d) === fx(n)) continue;
      accountId = c.id;
      ticker = c.ticker;
      sessionD = d;
      sessionN = n;
      break;
    }
    if (accountId !== 0) break;
  }
  if (accountId === 0) throw new Error("the test person holds no NYSE stock through two quiet sessions with a moving dollar");
  // The clock goes back to N, so the person must too: a later purchase would read as money put in today
  // (`displayLedgerCutoffYmd`) with no shares held yet. Rolled back after the file.
  db.exec("BEGIN");
  db.prepare(`DELETE FROM movements WHERE occurred_on > ?`).run(sessionN);
  clearAggregationCache();
});

afterEach(() => clearAggregationCache());

afterAll(() => {
  if (db.inTransaction) db.exec("ROLLBACK");
  forgetOffHoursPricesSettingForTest();
  vi.useRealTimers();
  clearAggregationCache();
  // The caches learn that the transaction ended at a lookup outside it (`cacheRegistry.ts`).
  ensureCacheFresh();
});

describe("the live day of a NYSE account", () => {
  it("before the open: anchored on the day before the last session, converted at that session's rate, = its daily P/L in every unit", () => {
    vi.setSystemTime(ny(sessionN, 8, 0));
    expect(liveDayAnchorYmd(accountId)).toBe(chileCalendarAddDays(sessionD, -1));
    expect(liveDayConversionYmd(accountId)).toBe(sessionD);
    for (const unit of UNITS) {
      const row = buildDashboardAccountRow(accountId, unit);
      expect(row?.current_value, unit).toBeCloseTo(accountValueAt(accountId, sessionD, unit)!.value, 2);
      expect(row?.delta_day, unit).toBeCloseTo(dailyPl(sessionD, unit), 2);
    }
  });

  it("from the open on: today's session against the close before it", () => {
    vi.setSystemTime(ny(sessionN, 11, 0));
    expect(liveDayAnchorYmd(accountId)).toBe(chileCalendarAddDays(sessionN, -1));
    expect(liveDayConversionYmd(accountId)).toBe(sessionN);
    for (const unit of UNITS) {
      const row = buildDashboardAccountRow(accountId, unit);
      expect(row?.delta_day, unit).toBeCloseTo(dailyPl(sessionN, unit), 2);
    }
  });

  it("a Chile-day account keeps Chile yesterday", () => {
    vi.setSystemTime(ny(sessionN, 8, 0));
    const cash = db
      .prepare(`SELECT a.id FROM accounts a WHERE a.equity_ticker IS NULL ORDER BY a.id LIMIT 1`)
      .get() as { id: number };
    expect(liveDayAnchorYmd(cash.id)).toBe(chileCalendarAddDays(sessionN, -1));
  });

  it("with off-hours prices shown, «Día» stays the regular session's and the post-market trade is its own figure", async () => {
    const close = (db.prepare(`SELECT close FROM equity_daily WHERE ticker = ? AND trade_date = ?`).get(ticker, sessionN) as { close: number }).close;
    const tradedAt = ny(sessionN, 17, 30);
    vi.setSystemTime(ny(sessionN, 18, 0));
    // The regular figures, read before the setting is on.
    const expected = new Map(UNITS.map((u) => [u, { pl: dailyPl(sessionN, u), regular: accountValueAt(accountId, sessionN, u)!.value }]));
    setOffHoursPricesSetting(true, ny(sessionN, 17, 59));
    insertLiveMarketQuote({
      symbol: ticker,
      kind: "equity",
      currency: "usd",
      value: close * 1.1,
      session_ymd: sessionN,
      previous_value: null,
      fetched_at: tradedAt.toISOString(),
      price_session: "post",
      traded_at: tradedAt.toISOString(),
    });
    publishLiveInputChange(tradedAt.toISOString(), { tickers: [offHoursLiveInputKey(ticker)], fx: [] });
    const shares = accountHoldingQtyAt(accountId, sessionN)!.qty;
    for (const unit of UNITS) {
      const row = buildDashboardAccountRow(accountId, unit);
      const { pl, regular } = expected.get(unit)!;
      expect(row?.price_session, unit).toBe("post");
      expect(row?.delta_day, unit).toBeCloseTo(pl, 2);
      expect(row?.off_hours_delta, unit).toBeCloseTo(regular * 0.1, 2);
      expect(row!.current_value! - row!.off_hours_delta!, unit).toBeCloseTo(regular, 2);
      // The card's day (a sheet line's): the session's P/L plus the post-market move, its % over the
      // same prior close, and the regular % without it.
      expect(row?.day_change?.delta, unit).toBeCloseTo(pl + regular * 0.1, 2);
      expect(row!.day_change!.pct!, unit).toBeGreaterThan(row!.pct_day!);
    }
    expect(shares).toBeGreaterThan(0);

    // A group page's rows: the total and every group row show the session's day, as their accounts do.
    const ctx = await buildDashboardNavContext("clp", "brokerage_acciones");
    const g = ctx.group_glance!;
    const dayOf = (r: GroupGlanceRowDto) => r.period_figures!.day;
    const sum = (rows: readonly GroupGlanceRowDto[], pick: (r: GroupGlanceRowDto) => number) => rows.reduce((s, r) => s + pick(r), 0);
    let groupsOffHours = 0;
    const check = (row: GroupGlanceRowDto, members: readonly GroupGlanceRowDto[]) => {
      if (members.length === 0) return;
      expect(dayOf(row).pl?.value ?? 0, row.label).toBeCloseTo(sum(members, (m) => dayOf(m).pl?.value ?? 0), 2);
      expect(dayOf(row).off_hours?.value ?? 0, row.label).toBeCloseTo(sum(members, (m) => dayOf(m).off_hours?.value ?? 0), 2);
      if (dayOf(row).off_hours) groupsOffHours++;
      for (const m of members) check(m, m.members);
    };
    check(g.total, g.rows);
    expect(groupsOffHours).toBeGreaterThan(0);
    // The total's % is that day's too; the page's card keeps the one figure with both parts.
    const pct = ctx.card_metrics_by_slug.brokerage_acciones!.parent_pct.day;
    expect(g.total.day_pct).toBe(pct.regular_session);
    expect(g.day.pct).toBe(pct.value);
    expect(g.total.day_pct!).toBeLessThan(g.day.pct!);
    const close0 = g.total.value.value - dayOf(g.total).off_hours!.value;
    const pl0 = dayOf(g.total).pl!.value;
    // Over the capital at work: the prior close plus the day's deposits (`flowAdjustedPct`), so another stock may move that day.
    expect(g.total.day_pct!).toBeCloseTo(pl0 / (close0 - pl0), 4);
  });

  it("before the open, the home bundle builds in every unit: headline, buckets, value map and rows agree to the coin", async () => {
    vi.setSystemTime(ny(sessionN, 8, 0));
    for (const unit of UNITS) {
      clearAggregationCache();
      // apportionToCoin / settleMapToCoins throw when a total and its parts were valued on two rate days.
      const bundle = await buildDashboardPageBundle(unit);
      expect(bundle.dash.accounts.length, unit).toBeGreaterThan(0);
    }
  }, 30_000);

  it("before the opens, every account's today value reads the same in every unit whichever path converts it", () => {
    // 08:00 Chile: before the Bolsa's open and New York's.
    vi.setSystemTime(dateAtTimeZoneWallClock(sessionN, 8, 0, "America/Santiago"));
    const today = sessionN;
    const ids = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
    let checked = 0;
    for (const id of ids) {
      const v = accountTodayValue(id);
      if (v == null || v.value_clp === 0) continue;
      for (const unit of UNITS) {
        const native = todayValueInUnit(id, v, unit);
        const fromPesos = accountValueInUnitFromClp(id, v.value_clp, today, unit);
        if (native == null || fromPesos == null) {
          expect(fromPesos, `${id} ${unit}`).toBe(native);
          continue;
        }
        expect(fromPesos, `${id} ${unit}`).toBeCloseTo(native, 2);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

/** A synthetic Bolsa de Santiago stock: pesos-native, so its other units convert from its pesos. */
describe("the live day of a Santiago account", () => {
  const TICKER = "VITESTANCHOR.SN";
  const SHARES = 100;
  let id = 0;
  let sessionD = "";
  let todayN = "";

  beforeAll(() => {
    declareTestInstrument(TICKER, { market_kind: "santiago", quote_currency: "clp", display_symbol: "VITESTANCHOR" });
    const rate = (ymd: string) =>
      (db.prepare(`SELECT clp_per_usd AS r FROM fx_daily WHERE date = ?`).get(ymd) as { r: number } | undefined)?.r;
    const days = db.prepare(`SELECT date FROM fx_daily ORDER BY date DESC LIMIT 60`).all() as { date: string }[];
    for (const { date } of days.slice(5)) {
      const prior = priorChileBusinessDayYmd(date);
      if (!isChileBusinessDay(date) || prior == null) continue;
      const a = rate(prior);
      const b = rate(date);
      if (a == null || b == null || a === b) continue;
      sessionD = prior;
      todayN = date;
      break;
    }
    if (todayN === "") throw new Error("no two Chile business days with a moving dollar on file");
    const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number };
    id = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker)
           VALUES (?, 'Vitest · live day Santiago', 'vitest-live-day-santiago', 'vitest-live-day-santiago', ?)`
        )
        .run(leaf.id, TICKER).lastInsertRowid
    );
    const buyYmd = chileCalendarAddDays(sessionD, -20);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind, units_delta)
       VALUES (?, 100000, 'clp', ?, 'vitest-live-day-santiago-buy', 'stock_buy', ?)`
    ).run(id, buyYmd, SHARES);
    const bar = db.prepare(`INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'clp')`);
    bar.run(TICKER, buyYmd, 1000);
    bar.run(TICKER, chileCalendarAddDays(sessionD, -1), 1000);
    bar.run(TICKER, sessionD, 1030);
    clearAggregationCache();
  });

  afterAll(() => {
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
    clearAggregationCache();
  });

  it("before the Bolsa opens: the last session's change, at its rate, the same through every conversion path", () => {
    vi.setSystemTime(dateAtTimeZoneWallClock(todayN, 8, 0, "America/Santiago"));
    expect(liveDayConversionYmd(id)).toBe(sessionD);
    expect(liveDayAnchorYmd(id)).toBe(chileCalendarAddDays(sessionD, -1));
    const v = accountTodayValue(id)!;
    expect(v.value_clp).toBeCloseTo(SHARES * 1030, 6);
    for (const unit of UNITS) {
      const native = todayValueInUnit(id, v, unit)!;
      expect(accountValueInUnitFromClp(id, v.value_clp, todayN, unit), unit).toBeCloseTo(native, 6);
      expect(native, unit).toBeCloseTo(accountValueAt(id, sessionD, unit)!.value, 6);
      const before = chileCalendarAddDays(sessionD, -1);
      const pl = accountValueAt(id, sessionD, unit)!.value - accountValueAt(id, before, unit)!.value;
      // «Día» = today's value − the anchor's close: the last session's P/L.
      expect(native - accountValueAt(id, liveDayAnchorYmd(id), unit)!.value, unit).toBeCloseTo(pl, 6);
    }
  });
});


/** A fund declared on the Risky Norris series follows the proxy's valuation day. */
describe("the live day of a Risky Norris proxy account", () => {
  let id = 0;
  let plainId = 0;

  beforeAll(() => {
    const leaf = db
      .prepare(`SELECT id FROM asset_groups WHERE slug = 'brokerage_mutual_funds__fintual_risky_norris'`)
      .get() as { id: number };
    const ins = db.prepare(
      `INSERT INTO accounts (asset_group_id, name, notes, import_key, fund_series_key) VALUES (?, ?, ?, ?, ?)`
    );
    id = Number(ins.run(leaf.id, "Vitest · live day RN", "vitest-live-day-rn", "vitest-live-day-rn", "fintual_cert_risky_norris").lastInsertRowid);
    plainId = Number(ins.run(leaf.id, "Vitest · live day fund", "vitest-live-day-fund", "vitest-live-day-fund", "demo_fondo").lastInsertRowid);
    // A Fintual goal account: what the proxy values (`fintual_goal` quantity).
    const role = db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'fintual_goal', ?)`);
    role.run(id, "vitest-live-day-rn-goal");
    role.run(plainId, "vitest-live-day-fund-goal");
    clearAggregationCache();
  });

  afterAll(() => {
    db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(id, plainId);
    clearAggregationCache();
  });

  it("is keyed by the declared series: the proxy's series follows the proxy, another fund the Chile day", () => {
    expect(dayMarketOf(id)).toBe("rn_proxy");
    expect(dayMarketOf(plainId)).toBe("chile_day");
  });

  // December: New York = UTC−5, Chile = UTC−3. 2026-12-08 is a Tuesday.
  it.each([
    ["Tuesday before the open: Monday's move", "2026-12-08T13:00:00Z", "2026-12-06"],
    ["Tuesday from the open: Tuesday's move", "2026-12-08T15:00:00Z", "2026-12-07"],
    ["Wednesday 01:30 Chile, New York still on Tuesday: Tuesday's move", "2026-12-09T04:30:00Z", "2026-12-07"],
    ["Saturday: Friday's move", "2026-12-12T15:00:00Z", "2026-12-10"],
    ["Monday before the open: Friday's move", "2026-12-14T13:00:00Z", "2026-12-10"],
  ])("%s", (_label, at, anchor) => {
    const now = new Date(at);
    expect(liveDayAnchorYmd(id, now)).toBe(anchor);
    expect(liveDayConversionYmd(id, now)).toBe(chileCalendarAddDays(anchor, 1));
  });

  it("on an fx-only day (a US holiday Chile works) moves with the proxy's own day", () => {
    // Thanksgiving 2026-11-26: the held day is the day itself once its interbank prints exist,
    // the Wednesday before them (`heldProxyValuationDayYmd`, pinned in rnProxyValuationDay.test.ts).
    const spy = vi.spyOn(rnProxyValuationDay, "heldProxyValuationDayYmd");
    spy.mockReturnValueOnce("2026-11-25");
    expect(liveDayAnchorYmd(id, new Date("2026-11-26T11:00:00Z"))).toBe("2026-11-24");
    spy.mockReturnValueOnce("2026-11-26");
    expect(liveDayAnchorYmd(id, new Date("2026-11-26T15:00:00Z"))).toBe("2026-11-25");
    spy.mockRestore();
  });
});
