import type { FlowsOverviewRow } from "../../types";

/**
 * `expenses` is pre-negated and stacks below the axis; `deposits` and `pl` stack above. Income,
 * expenses and deposits are the EXPECTED figures (real plus what a declared income regime still
 * has to pay in the month in progress); P/L is real.
 */
export type FlowsOverviewChartPoint = {
  as_of_date: string;
  /** The expected income: real plus the part a declared income regime still has to pay. */
  income: number;
  /** The income point includes a projected part (the line leading into it is dashed). */
  income_projected: boolean;
  expenses: number;
  /** The expenses bar includes a projected part (drawn as an estimate). */
  expenses_projected: boolean;
  deposits: number;
  /** The deposits bar includes a projected part (drawn as an estimate). */
  deposits_projected: boolean;
  pl: number;
  /** The period's net-worth change (the server's `net_worth_change`, measured only: no projected part), drawn as a dot. */
  net_worth_change: number;
};

export const INCOME_SOLID_KEY = "income";
export const INCOME_DASHED_KEY = "income|dashed";
export const EXPENSES_KEY = "expenses";
export const EXPENSES_ESTIMATE_KEY = "expenses|estimate";
export const DEPOSITS_KEY = "deposits";
export const DEPOSITS_ESTIMATE_KEY = "deposits|estimate";

/** A flows overview row as the chart plots it: expected income, expenses and deposits, real P/L. */
export function flowsOverviewChartPoint(r: FlowsOverviewRow): FlowsOverviewChartPoint {
  return {
    as_of_date: r.as_of_date,
    income: r.expected_income,
    income_projected: r.projected_income !== 0,
    expenses: -r.expected_expenses,
    expenses_projected: r.projected_expenses !== 0,
    deposits: r.expected_deposits,
    deposits_projected: r.projected_deposits !== 0,
    pl: r.pl,
    net_worth_change: r.net_worth_change,
  };
}

export type FlowsIncomeLineRow = Omit<FlowsOverviewChartPoint, "income" | "expenses" | "deposits"> & {
  /** The solid income line; null on a projected point. */
  [INCOME_SOLID_KEY]: number | null;
  /** The dashed income line: each projected point and the point before it; null elsewhere. */
  [INCOME_DASHED_KEY]: number | null;
  /** The expenses bar of a point that is not projected (0 on a projected one). */
  [EXPENSES_KEY]: number;
  /** The expenses bar of a projected point, drawn as an estimate (0 elsewhere). */
  [EXPENSES_ESTIMATE_KEY]: number;
  [DEPOSITS_KEY]: number;
  [DEPOSITS_ESTIMATE_KEY]: number;
};

/**
 * The chart's rows: the income line split into a solid series (every point that is not projected)
 * and a dashed one (each projected point and the point before it, so the segment leading into the
 * projection draws; the previous point belongs to both), and each of the expenses and deposits
 * bars split into a real series and an estimate series (the point's value sits in the one that
 * says what it is, 0 in the other, so the stack is the same).
 */
export function splitIncomeLine(points: readonly FlowsOverviewChartPoint[]): FlowsIncomeLineRow[] {
  return points.map((p, i) => {
    const { income, expenses, deposits, ...rest } = p;
    return {
      ...rest,
      [INCOME_SOLID_KEY]: p.income_projected ? null : income,
      [INCOME_DASHED_KEY]: p.income_projected || points[i + 1]?.income_projected ? income : null,
      [EXPENSES_KEY]: p.expenses_projected ? 0 : expenses,
      [EXPENSES_ESTIMATE_KEY]: p.expenses_projected ? expenses : 0,
      [DEPOSITS_KEY]: p.deposits_projected ? 0 : deposits,
      [DEPOSITS_ESTIMATE_KEY]: p.deposits_projected ? deposits : 0,
    };
  });
}
