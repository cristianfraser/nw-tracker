import { describe, expect, it } from "vitest";
import { ZERO_FLOWS_OVERVIEW_TOTALS } from "../../flowsOverviewRows";
import { flowsOverviewBar, flowsOverviewBarExtent } from "./flowsOverviewBar";
import { FLOWS_OVERVIEW_COLORS } from "./flowsOverviewColors";

const row = (p: Partial<typeof ZERO_FLOWS_OVERVIEW_TOTALS>) => ({ ...ZERO_FLOWS_OVERVIEW_TOTALS, ...p });

describe("flowsOverviewBar", () => {
  it("puts expenses left of zero and positive deposits and P/L right of it", () => {
    const bar = flowsOverviewBar(row({ expected_income: 100, expected_expenses: 60, expected_deposits: 30, pl: 20 }));
    expect(bar.left).toEqual([{ key: "expenses", color: FLOWS_OVERVIEW_COLORS.expenses, amount: 60 }]);
    expect(bar.right).toEqual([
      { key: "deposits", color: FLOWS_OVERVIEW_COLORS.deposits, amount: 30 },
      { key: "pl", color: FLOWS_OVERVIEW_COLORS.pl, amount: 20 },
    ]);
    expect(bar.income).toBe(100);
  });

  it("moves a withdrawal and a loss to the left, after expenses", () => {
    const bar = flowsOverviewBar(row({ expected_expenses: 60, expected_deposits: -30, pl: -20 }));
    expect(bar.left).toEqual([
      { key: "expenses", color: FLOWS_OVERVIEW_COLORS.expenses, amount: 60 },
      { key: "deposits", color: FLOWS_OVERVIEW_COLORS.deposits, amount: 30 },
      { key: "pl", color: FLOWS_OVERVIEW_COLORS.pl, amount: 20 },
    ]);
    expect(bar.right).toEqual([]);
  });

  it("puts a month of net refunds right of zero and leaves zero figures out", () => {
    const bar = flowsOverviewBar(row({ expected_expenses: -15 }));
    expect(bar.left).toEqual([]);
    expect(bar.right).toEqual([{ key: "expenses", color: FLOWS_OVERVIEW_COLORS.expenses, amount: 15 }]);
  });

  it("draws the expected expenses and deposits, not the real ones, so the bar and income mark share a basis", () => {
    const bar = flowsOverviewBar(
      row({ expenses: 10, expected_expenses: 60, deposits: 5, expected_deposits: 30, expected_income: 100 })
    );
    expect(bar.left).toEqual([{ key: "expenses", color: FLOWS_OVERVIEW_COLORS.expenses, amount: 60 }]);
    expect(bar.right[0]).toMatchObject({ key: "deposits", amount: 30 });
  });

  it("reaches as far as its longer side or its income", () => {
    expect(flowsOverviewBarExtent(row({ expected_income: 100, expected_expenses: 60, expected_deposits: 30, pl: 20 }))).toBe(100);
    expect(flowsOverviewBarExtent(row({ expected_income: 10, expected_expenses: 60, expected_deposits: -30, pl: 5 }))).toBe(90);
    expect(flowsOverviewBarExtent(row({}))).toBe(0);
  });
});
