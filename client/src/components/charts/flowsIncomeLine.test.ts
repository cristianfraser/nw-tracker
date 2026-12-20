import { describe, expect, it } from "vitest";
import { rollupFlowsOverviewRowsByYear, ZERO_FLOWS_OVERVIEW_TOTALS } from "../../flowsOverviewRows";
import type { FlowsOverviewRow } from "../../types";
import { flowsOverviewChartPoint, splitIncomeLine, type FlowsOverviewChartPoint } from "./flowsIncomeLine";

const pt = (d: string, income: number, projected = false): FlowsOverviewChartPoint => ({
  as_of_date: d,
  income,
  income_projected: projected,
  expenses: -10,
  expenses_projected: false,
  deposits: 5,
  deposits_projected: false,
  pl: 1,
  net_worth_change: 0,
});

const row = (patch: Partial<FlowsOverviewRow>): FlowsOverviewRow => ({
  period_month: "2026-12",
  as_of_date: "2026-12-31",
  ...ZERO_FLOWS_OVERVIEW_TOTALS,
  ...patch,
});

describe("splitIncomeLine", () => {
  it("dashes the segment into the projected last point, sharing the previous point", () => {
    const rows = splitIncomeLine([pt("a", 1), pt("b", 2), pt("c", 5, true)]);
    expect(rows.map((r) => r.income)).toEqual([1, 2, null]);
    expect(rows.map((r) => r["income|dashed"])).toEqual([null, 2, 5]);
  });
  it("keeps the whole line solid when nothing is projected", () => {
    const rows = splitIncomeLine([pt("a", 1), pt("b", 2)]);
    expect(rows.every((r) => r["income|dashed"] === null)).toBe(true);
  });
  it("draws a lone projected point as a dashed point only", () => {
    const [only] = splitIncomeLine([pt("a", 7, true)]);
    expect(only!.income).toBeNull();
    expect(only!["income|dashed"]).toBe(7);
  });
  it("puts a projected bar's value in its estimate series and keeps the other real", () => {
    const rows = splitIncomeLine([{ ...pt("a", 1, true), expenses_projected: true }, pt("b", 2)]);
    expect(rows[0]).toMatchObject({ expenses: 0, "expenses|estimate": -10, deposits: 5, "deposits|estimate": 0 });
    expect(rows[1]).toMatchObject({ expenses: -10, "expenses|estimate": 0 });
  });
});

describe("flowsOverviewChartPoint", () => {
  const projectedMonth = row({
    income: 100, projected_income: 50, expected_income: 150,
    expenses: 30, projected_expenses: 20, expected_expenses: 50,
    deposits: 10, projected_deposits: 0, expected_deposits: 10,
    pl: 7,
  });

  it("plots the expected income, expenses and deposits but the real P/L, flagging what is projected", () => {
    expect(flowsOverviewChartPoint(projectedMonth)).toMatchObject({
      income: 150, income_projected: true,
      expenses: -50, expenses_projected: true,
      deposits: 10, deposits_projected: false,
      pl: 7,
    });
  });
  it("flags nothing on a row with no projection", () => {
    const p = flowsOverviewChartPoint(row({ income: 5, expected_income: 5, expenses: 2, expected_expenses: 2 }));
    expect([p.income_projected, p.expenses_projected, p.deposits_projected]).toEqual([false, false, false]);
  });
  it("at year grain, the year holding the projected month is the projected point", () => {
    const earlier = row({ period_month: "2026-11", as_of_date: "2026-11-30", income: 80, expected_income: 80, expenses: 40, expected_expenses: 40 });
    const years = rollupFlowsOverviewRowsByYear([earlier, projectedMonth]).map(flowsOverviewChartPoint);
    expect(years).toHaveLength(1);
    expect(years[0]).toMatchObject({ income: 230, income_projected: true, expenses: -90, expenses_projected: true });
  });
});
