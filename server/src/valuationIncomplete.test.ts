import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { clearAggregationCache, ensureCacheFresh } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { getBucketDailySeries } from "./dailySeries.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { rowPctForRows, type CardMetricsAccountRow } from "./dashboardNavCardMetrics.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { fintualGoalAccountId } from "./fintualWithdrawalPairing.js";
import { consolidateGroupMonthlyPerf, getGroupConsolidationAccountMonthly } from "./groupMonthlyPerfConsolidation.js";
import type { GroupTabAccountRow } from "./groupPerfTypes.js";
import { insertMovement } from "./movementWrites.js";
import { priorMonthEndYmd } from "./periodAnchorDates.js";
import { computeShortHorizonReturnCells } from "./periodReturnsShortHorizon.js";
import { settlePositionOpening, supplyPositionOpeningByHand } from "./positionOpeningHoldings.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";
import { compositionFromParts } from "./positionGlance.js";
import { returnExcludedValueShare, returnKeptFlowShare, valuationIncompleteBlock, valuationIncompleteOf } from "./valuationIncomplete.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const TODAY = chileCalendarTodayYmd();
const ago = (days: number) => chileCalendarAddDays(TODAY, -days);
const at = (days: number) => `${ago(days)}T15:00:00Z`;

const GOAL = "Vitest Meta Sin Valor";
const GOAL_ID = "99990733";
const NUMBER = "9990733001";
const TICKER = "ZZINCOMPLETE";

// The caches learn that a transaction ended, and start applying the change log, at a lookup outside one
// (`cacheRegistry.ts`): without it a body here would read what the body before it rolled back.
beforeAll(() => ensureCacheFresh());
afterEach(() => ensureCacheFresh());

class Rollback extends Error {}

function rolledBack<T>(body: () => T): T {
  let out: T | undefined;
  try {
    db.transaction(() => {
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
      // The retiros' credits are in no bank document yet, so their mails write the transfers.
      db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND period_to >= ?`).run(checkingAccountId(), ago(45));
      out = body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out as T;
}

const send = (notifications: BrokerNotification[]) => applyBrokerNotifications({ broker: "fintual", notifications });

function ref(accountId: number): GroupTabAccountRow {
  return db
    .prepare(
      `SELECT a.id AS account_id, a.name, g.slug AS bucket_slug, a.import_key, a.exclude_from_group_totals
       FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`
    )
    .get(accountId) as GroupTabAccountRow;
}

/** A valued account of the synthetic person with a history: the «normal» member of every scope here. */
function normalAccount(): number {
  const row = db.prepare(`SELECT id FROM accounts WHERE name = 'Fondo Moderado'`).get() as { id: number } | undefined;
  if (row == null) throw new Error("the synthetic person has no «Fondo Moderado»");
  return row.id;
}

/** Every return figure of a scope: the daily P/L and %, the consolidated months, the 1D/1W cells and the card's %. */
function returnsOf(accountIds: number[], scope: string) {
  const rows = accountIds.map(ref);
  const daily = getBucketDailySeries(rows, { unit: "clp", days: 120 });
  const monthly = consolidateGroupMonthlyPerf(getGroupConsolidationAccountMonthly(rows, scope, "clp"), "clp");
  const cards = accountIds.map((id) => buildDashboardAccountRow(id, "clp")).filter((r): r is NonNullable<typeof r> => r != null);
  return {
    daily: daily.points.map((p) => ({ day: p.as_of_date, pl: p.pl, pct: p.pct, flow: p.flow })),
    monthly: monthly.map((m) => ({ month: m.as_of_date, pl: m.nominal_pl, pct: m.pct_month, flow: m.net_capital_flow, total: m.cumulative_nominal_pl })),
    cells: computeShortHorizonReturnCells(rows, "clp").cells.map((c) => ({ period: c.period, pct: c.pct, pl: c.nominal_pl })),
    cardPct: rowPctForRows(cards as unknown as CardMetricsAccountRow[], "clp"),
    value: daily.points.map((p) => p.value),
  };
}

const withoutValue = <T extends { value: unknown }>(r: T): Omit<T, "value"> => {
  const { value: _value, ...rest } = r;
  return rest;
};

/** A goal known only from the mails of its withdrawals: money leaves it, nothing states what it holds. */
const goalStory = (): BrokerNotification[] => [
  fintualRetiroPaid({ goal: GOAL, amount_clp: 4_000_000, units: "2001.2500", at: at(40), destination_account: NUMBER, message_id: "<vitest-incomplete-retiro-1@test>" }),
  fintualRetiroPaid({ goal: GOAL, amount_clp: 2_500_000, units: "1202.5000", at: at(12), destination_account: NUMBER, message_id: "<vitest-incomplete-retiro-2@test>" }),
];

describe("a group with an account whose value cannot be stated", () => {
  it("returns what the valued account returns alone while a mail-named goal has no fund, and names the goal", () => {
    rolledBack(() => {
      const normal = normalAccount();
      const alone = returnsOf([normal], "vitest-incomplete-alone");
      expect(valuationIncompleteBlock([normal])).toBeUndefined();

      const checkingFlowOn = (day: string, others: number[]): number => {
        const points = getBucketDailySeries([ref(checkingAccountId()), ...others.map(ref)], { unit: "clp", days: 60 }).points;
        const point = points.find((p) => p.as_of_date === day);
        if (point?.flow == null) throw new Error(`no flow on ${day}`);
        return point.flow;
      };
      const before = checkingFlowOn(ago(40), []);
      send(goalStory());
      const goal = fintualGoalAccountId(GOAL);
      if (goal == null) throw new Error("the mails created no goal account");
      expect(valuationIncompleteOf(goal)).toEqual({ account_id: goal, reason: "goal_not_declared", from_day: ago(40), to_day: null, unknown_cost_units: null });
      expect(valuationIncompleteBlock([normal, goal])).toEqual({
        accounts: [{ account_id: goal, name: GOAL, reason: "goal_not_declared", from_day: ago(40), to_day: null }],
      });

      const both = returnsOf([normal, goal], "vitest-incomplete-both");
      expect(both).toEqual(alone);
      // The goal's own figures state no return, and no percentage over a base of nothing.
      const own = returnsOf([goal], "vitest-incomplete-goal");
      expect(own.daily.every((p) => p.pl == null && p.pct == null && p.flow === 0)).toBe(true);
      expect(own.monthly).toEqual([]);
      expect(own.cells.every((c) => c.pct == null)).toBe(true);
      // The money that reached checking is capital arriving there: an inflow of its own, not a gain.
      const arrival = checkingFlowOn(ago(40), [goal]);
      expect(arrival - before).toBe(4_000_000);
    });
  });

  it("counts the goal again once it is declared and its ledger holds what it bought", () => {
    rolledBack(() => {
      const normal = normalAccount();
      const alone = returnsOf([normal], "vitest-incomplete-alone-2");
      send(goalStory());
      const goal = fintualGoalAccountId(GOAL);
      if (goal == null) throw new Error("the mails created no goal account");

      declareFintualGoal({ goalId: GOAL_ID, name: GOAL, fundName: "Vitest Fund", publicSerie: 990733, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false });
      // Its certificado's purchase, and the fund's prices: the goal has units and a value from then on.
      insertMovement({ accountId: goal, amount: 6_000_000, currency: "clp", occurredOn: ago(90), note: "vitest deposit", unitsDelta: 4000, flowKind: "deposit", evidence: APP_EVIDENCE });
      const price = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, currency) VALUES (?, ?, ?, 'clp')`);
      for (let d = 95; d >= 0; d--) price.run(`fintual_goal_${GOAL_ID}`, ago(d), 1500 + (95 - d) * 6);
      db.prepare(`UPDATE accounts SET fund_series_key = ? WHERE id = ?`).run(`fintual_goal_${GOAL_ID}`, goal);

      expect(valuationIncompleteOf(goal)).toBeNull();
      expect(valuationIncompleteBlock([normal, goal])).toBeUndefined();
      const both = returnsOf([normal, goal], "vitest-incomplete-both-2");
      const own = returnsOf([goal], "vitest-incomplete-goal-2");
      expect(own.daily.some((p) => p.pl != null && p.pl !== 0)).toBe(true);
      const sumPl = (r: typeof both) => r.daily.reduce((s, p) => s + (p.pl ?? 0), 0);
      expect(sumPl(both)).toBeCloseTo(sumPl(alone) + sumPl(own), 4);
      expect(sumPl(own)).not.toBe(0);
    });
  });
});

describe("a position with shares of unknown cost", () => {
  const mail = (id: string, n: Pick<BrokerNotification, "kind" | "subject" | "occurred_at"> & Partial<BrokerNotification>) =>
    brokerNotification({ ticker: TICKER, currency: "usd", message_id: `<vitest-incomplete-${id}@test>`, ...n });
  const buy = (id: string, days: number, units: number, amount: number) =>
    mail(id, { kind: "buy", subject: `Invertiste US $${amount} dólares en ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(days) });
  const sell = (id: string, days: number, units: number, amount: number) =>
    mail(id, { kind: "sell", subject: `Vendiste US $${amount} dólares de ${units} acciones de ${TICKER}`, amount, units: String(units), occurred_at: at(days) });

  function withTicker<T>(body: () => T): T {
    return rolledBack(() => {
      db.prepare(
        `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
         VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'yahoo', '2026-01-01T00:00:00.000Z')`
      ).run(TICKER, TICKER);
      const price = db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'usd')`);
      for (let d = 100; d >= 1; d--) price.run(TICKER, ago(d), 20 + (100 - d) * 0.1);
      return body();
    });
  }
  const position = (): number => {
    const ids = accountsWithEquityTicker(TICKER);
    if (ids.length !== 1 || ids[0] == null) throw new Error(`expected one ${TICKER} position, found ${ids.length}`);
    return ids[0];
  };

  it("leaves the whole position out of the group's return while every share it holds is of unknown cost, and takes it back with the cost", () => {
    withTicker(() => {
      const normal = normalAccount();
      const alone = returnsOf([normal], "vitest-cost-alone");
      // A sale with no purchase on file: 10 shares were held that no document states; 4 are left after it.
      send([sell("s1", 30, 6, 150)]);
      const stock = position();
      supplyPositionOpeningByHand(stock, { units: 10, acquired_on: ago(30), cost: null, cost_currency: null });
      expect(valuationIncompleteOf(stock)).toEqual({ account_id: stock, reason: "cost_unknown", from_day: ago(30), to_day: null, unknown_cost_units: 4 });
      expect(returnExcludedValueShare(stock, ago(5))).toBe(1);
      expect(valuationIncompleteBlock([normal, stock])?.accounts.map((a) => [a.account_id, a.reason, a.unknown_cost_units])).toEqual([[stock, "cost_unknown", 4]]);

      const both = returnsOf([normal, stock], "vitest-cost-both");
      expect(withoutValue(both)).toEqual(withoutValue(alone));
      // Their market value still counts in the group's value.
      const last = both.value.length - 1;
      expect(both.value[last]! - alone.value[last]!).toBeGreaterThan(0);
      const row = buildDashboardAccountRow(stock, "clp");
      expect(row?.current_value).toBeGreaterThan(0);
      expect(row?.return_excluded_value).toBe(row?.current_value);
      expect(row).toMatchObject({ delta_total: null, pct_total: null, pct_month: null });

      // The person states when they were bought and what they cost: nothing is left out, with no residue.
      supplyPositionOpeningByHand(stock, { units: 10, acquired_on: ago(60), cost: 200, cost_currency: "usd" });
      expect(valuationIncompleteOf(stock)).toBeNull();
      expect(valuationIncompleteBlock([normal, stock])).toBeUndefined();
      const complete = returnsOf([normal, stock], "vitest-cost-complete");
      const own = returnsOf([stock], "vitest-cost-own");
      const sumPl = (r: typeof both) => r.daily.reduce((s, p) => s + (p.pl ?? 0), 0);
      expect(sumPl(own)).not.toBe(0);
      expect(sumPl(complete)).toBeCloseTo(sumPl(alone) + sumPl(own), 4);
      expect(buildDashboardAccountRow(stock, "clp")?.return_excluded_value).toBeUndefined();
    });
  });

  it("states no P/L of such a position in the month it opened, on any day of it, nor after", () => {
    withTicker(() => {
      // Opened on the 5th of the month before; read from that day through its last one and in the next month.
      const monthEnd = priorMonthEndYmd(TODAY);
      const opened = `${monthEnd.slice(0, 7)}-05`;
      send([mail("s3", { kind: "sell", subject: `Vendiste US $150 dólares de 6 acciones de ${TICKER}`, amount: 150, units: "6", occurred_at: `${opened}T15:00:00Z` })]);
      const stock = position();
      supplyPositionOpeningByHand(stock, { units: 10, acquired_on: opened, cost: null, cost_currency: null });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        for (const day of [opened, `${monthEnd.slice(0, 7)}-20`, monthEnd, chileCalendarAddDays(monthEnd, 1)]) {
          vi.setSystemTime(new Date(`${day}T15:00:00Z`));
          clearAggregationCache();
          for (const unit of ["clp", "usd"] as const) {
            expect(buildDashboardAccountRow(stock, unit), `${day} ${unit}`).toMatchObject({ delta_total: null, delta_year: null, delta_month: null, pct_total: null });
          }
        }
      } finally {
        vi.useRealTimers();
        clearAggregationCache();
      }
    });
  });

  it("leaves out the dividends of earlier shares nothing counts, the same money on both grains", () => {
    withTicker(() => {
      const normal = normalAccount();
      const alone = returnsOf([normal], "vitest-units-alone");
      const dividend = (id: string, days: number, amount: number) =>
        mail(id, { kind: "dividend", subject: `Dividendo ${TICKER}`, amount, units: null, occurred_at: at(days) });
      // Two dividends a month apart before the only purchase on file: shares were held then, and no document says how many.
      send([dividend("d1", 95, 11), dividend("d2", 64, 13), buy("b1", 33, 4, 107)]);
      const stock = position();
      expect(valuationIncompleteOf(stock)).toEqual({ account_id: stock, reason: "units_unknown", from_day: ago(95), to_day: null, unknown_cost_units: null });
      // The 4 shares on file are valued and returned whole.
      expect(returnExcludedValueShare(stock, ago(5))).toBe(0);

      const both = returnsOf([normal, stock], "vitest-units-both");
      const own = returnsOf([stock], "vitest-units-own");
      const sum = (rows: { pl: number | null }[]) => rows.reduce((s, r) => s + (r.pl ?? 0), 0);
      expect(sum(own.monthly)).not.toBe(0);
      const byMonth = (r: typeof both) => {
        const out = new Map<string, number>();
        for (const p of r.daily) out.set(p.day.slice(0, 7), (out.get(p.day.slice(0, 7)) ?? 0) + (p.pl ?? 0));
        return out;
      };
      const [a, b] = [byMonth(alone), byMonth(both)];
      // What the position adds to each closed month, on each grain: the days' P/L and the monthly row's.
      const monthlyOf = (r: typeof both, month: string) => r.monthly.find((m) => m.month.startsWith(month))?.pl ?? 0;
      const closed = [...b.keys()].filter((m) => m > ago(118).slice(0, 7) && m < TODAY.slice(0, 7));
      expect(closed.length).toBeGreaterThan(1);
      for (const m of closed) expect(b.get(m)! - a.get(m)!, m).toBeCloseTo(monthlyOf(both, m) - monthlyOf(alone, m), 2);
    });
  });

  it("states the return of the shares whose cost is known when the position holds both", () => {
    withTicker(() => {
      // 5 shares bought on file, then 8 sold: 3 more were held. Then 4 bought on file: 4 known, and by hand 2 more unknown.
      send([buy("b1", 50, 5, 110), sell("s1", 40, 8, 190), buy("b2", 20, 4, 115)]);
      const stock = position();
      // The same position as an install that has every document: the 4 shares bought 20 days ago.
      const days = getBucketDailySeries([ref(stock)], { unit: "usd", days: 15 }).points;
      expect(valuationIncompleteOf(stock)).toMatchObject({ reason: "cost_unknown", from_day: ago(40), to_day: ago(40), unknown_cost_units: 0 });
      // The unknown-cost shares were all sold 40 days ago: since then nothing is left out.
      expect(returnExcludedValueShare(stock, ago(10))).toBe(0);
      // 4 shares at 0.1 a day.
      for (const p of days.slice(0, -1)) expect(p.pl).toBeCloseTo(0.4, 6);

      // An entry on file from before the purchase day was required: it sits on the first document's day, after that day's purchase.
      db.prepare(`UPDATE position_opening_holdings SET manual_units = 5 WHERE account_id = ?`).run(stock);
      settlePositionOpening(stock);
      expect(valuationIncompleteOf(stock)).toMatchObject({ reason: "cost_unknown", unknown_cost_units: 2, to_day: null });
      expect(returnExcludedValueShare(stock, ago(10))).toBeCloseTo(2 / 6, 12);
      const mixed = getBucketDailySeries([ref(stock)], { unit: "usd", days: 15 }).points;
      // The value is all 6 shares'; the P/L only the 4 known ones'.
      const yesterday = mixed[mixed.length - 2]!;
      expect(yesterday.value).toBeCloseTo(6 * (20 + 99 * 0.1), 6);
      for (const p of mixed.slice(0, -1)) expect(p.pl).toBeCloseTo(0.4, 6);
      // On the position's own bar the 2 shares of unknown cost are a part of their own, never price result:
      // value = left out + deposited + price, with the price result the 4 known shares' alone.
      const value = yesterday.value!;
      const bar = compositionFromParts({ accountLabel: "vitest", asOf: ago(1), isToday: false, unit: "usd", value, deposited: 115, stateBonus: null, dividends: 0, leftOut: value * returnExcludedValueShare(stock, ago(1)) });
      expect(bar?.left_out?.value).toBeCloseTo(value / 3, 6);
      // Every dividend received is stated beside the bar only when the bar counts fewer.
      expect(bar?.dividends_received).toBeUndefined();
      expect(compositionFromParts({ accountLabel: "vitest", asOf: ago(1), isToday: false, unit: "usd", value, deposited: 100, stateBonus: null, dividends: 4, dividendsReceived: 6 })?.dividends_received).toEqual({ value: 6, currency: "usd" });
      expect(bar?.price.value).toBeCloseTo((value * 2) / 3 - 115, 6);
      expect(bar?.segments.map((x) => x.kind)).toEqual(["left_out", "deposited", "price"]);
      // The sale of 8 took the 3 unknown-cost shares held then first (FIFO: they were held before the 5 bought).
      const sale = (db.prepare(`SELECT id FROM movements WHERE flow_kind = 'stock_sell' AND from_account_id = ?`).get(stock) as { id: number }).id;
      expect(returnKeptFlowShare(stock, sale)).toBeGreaterThan(0);
      expect(returnKeptFlowShare(stock, sale)).toBeLessThan(1);
    });
  });

  it("leaves the money of a recent sale of unknown-cost shares out of the short horizons, the month and the day too", () => {
    withTicker(() => {
      // 10 shares held before, 6 of them sold, then 5 bought on file; two days ago 3 of the earlier ones were sold: 5 known and 1 unknown are left.
      send([sell("s1", 40, 6, 150), buy("b1", 30, 5, 135)]);
      const stock = position();
      supplyPositionOpeningByHand(stock, { units: 10, acquired_on: ago(40), cost: null, cost_currency: null });
      send([sell("s2", 2, 3, 90)]);
      expect(returnExcludedValueShare(stock, ago(1))).toBeGreaterThan(0);
      expect(returnExcludedValueShare(stock, ago(1))).toBeLessThan(1);

      const daily = getBucketDailySeries([ref(stock)], { unit: "usd", days: 60 }).points;
      const plSince = (from: string) => daily.filter((p) => p.as_of_date > from).reduce((s, p) => s + (p.pl ?? 0), 0);
      const week = computeShortHorizonReturnCells([ref(stock)], "usd").cells.find((c) => c.period === "w1");
      if (week?.nominal_pl == null || week.window_start_date == null) throw new Error("no 1W cell");
      expect(week.nominal_pl).toBeCloseTo(plSince(week.window_start_date), 6);
      const row = buildDashboardAccountRow(stock, "usd");
      expect(row?.delta_month).toBeCloseTo(plSince(priorMonthEndYmd(TODAY)), 6);
    });
  });
});
