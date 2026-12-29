import { describe, expect, it } from "vitest";
import { flowsOverviewRangeTotals, rollupFlowsOverviewRowsByYear } from "./flowsOverviewRows";
import type { FlowsOverviewRow } from "./types";

function row(
  period_month: string,
  legs: {
    income: number;
    expenses: number;
    deposits: number;
    pl?: number;
    card_spent?: number;
    card_paid?: number;
    cash_change: number;
    cash_fx?: number;
    projected_income?: number;
    refunds_moved?: number;
  }
): FlowsOverviewRow {
  const { income, expenses, deposits, pl = 0, card_spent = 0, card_paid = 0, cash_change, cash_fx = 0, projected_income = 0, refunds_moved = 0 } = legs;
  const savings = income - expenses;
  return {
    period_month,
    as_of_date: `${period_month}-28`,
    income,
    expenses,
    savings,
    refunds_moved,
    deposits,
    contributions_outside_payslip: 10,
    card_spent,
    card_paid,
    card_net: card_spent - card_paid,
    cash_change,
    cash_fx,
    cash_unexplained: cash_change - (savings + refunds_moved - deposits + card_spent - card_paid + cash_fx),
    pl,
    investments_change: deposits + 10 + pl,
    net_worth_change: savings + refunds_moved + 10 + pl + cash_fx,
    projected_income,
    projected_expenses: 0,
    projected_deposits: 0,
    expected_income: income + projected_income,
    expected_expenses: expenses,
    expected_savings: income + projected_income - expenses,
    expected_deposits: deposits,
  };
}

describe("flows overview rows", () => {
  const months = [
    row("2023-12", { income: 100, expenses: 40, deposits: 10, pl: 5, cash_change: 50 }),
    row("2024-01", { income: 200, expenses: 50, deposits: 20, pl: -3, card_spent: 30, cash_change: 160, cash_fx: 4, refunds_moved: -8 }),
    row("2024-02", { income: 300, expenses: 60, deposits: 30, pl: 7, card_paid: 30, cash_change: 175, cash_fx: -1, refunds_moved: 3 }),
  ];

  it("rolls months up into calendar years, summing every field", () => {
    const years = rollupFlowsOverviewRowsByYear(months);
    expect(years.map((y) => y.period_month)).toEqual(["2023-12", "2024-12"]);
    expect(years[1]).toEqual({
      period_month: "2024-12",
      as_of_date: "2024-12-31",
      income: 500,
      expenses: 110,
      savings: 390,
      refunds_moved: -5,
      deposits: 50,
      contributions_outside_payslip: 20,
      card_spent: 30,
      card_paid: 30,
      card_net: 0,
      cash_change: 335,
      cash_fx: 3,
      // 335 − (390 − 5 − 50 + 30 − 30 + 3)
      cash_unexplained: -3,
      pl: 4,
      investments_change: 74,
      net_worth_change: 412,
      projected_income: 0,
      projected_expenses: 0,
      projected_deposits: 0,
      expected_income: 500,
      expected_expenses: 110,
      expected_savings: 390,
      expected_deposits: 50,
    });
    // The year's derived fields equal the sums of its months'.
    const sum = (k: keyof FlowsOverviewRow) => months.slice(1).reduce((s, r) => s + (r[k] as number), 0);
    expect(years[1]!.cash_unexplained).toBe(sum("cash_unexplained"));
    expect(years[1]!.net_worth_change).toBe(sum("net_worth_change"));
    // The input rows are not mutated.
    expect(months[1]!.income).toBe(200);
  });

  it("range totals add the kept rows field by field", () => {
    const t = flowsOverviewRangeTotals(months.slice(1));
    const { period_month: _p, as_of_date: _a, ...year } = rollupFlowsOverviewRowsByYear(months.slice(1))[0]!;
    expect(t).toEqual(year);
  });

  it("carries the projected and expected figures through years and range totals", () => {
    const withProjection = [row("2026-10", { income: 100, expenses: 50, deposits: 0, cash_change: 0 }), row("2026-11", { income: 10, expenses: 5, deposits: 0, cash_change: 0, projected_income: 90 })];
    expect(rollupFlowsOverviewRowsByYear(withProjection)[0]!.projected_income).toBe(90);
    expect(flowsOverviewRangeTotals(withProjection).expected_income).toBe(200);
  });

  it("sums the server's derived figures as they are, never re-deriving them", () => {
    const odd = { ...months[0]!, cash_unexplained: 999 };
    expect(flowsOverviewRangeTotals([odd]).cash_unexplained).toBe(999);
  });
});
