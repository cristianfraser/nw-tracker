import type { ConsolidatedMonthlyPerfRow } from "../types";
import { monthEndYmdsThroughToday } from "./placeholderMonthRows";

/**
 * The detalle table's rows while its payload loads. `withIncome`: net worth's rows, which carry the
 * period's income and expenses (zeros here), so the pending rows have the loaded rows' flow slots.
 */
export function buildPlaceholderConsolidatedMonthlyRows(
  { withIncome = false }: { withIncome?: boolean } = {}
): ConsolidatedMonthlyPerfRow[] {
  return monthEndYmdsThroughToday().map((as_of_date) => ({
    as_of_date,
    closing_value: 0,
    prior_closing: null,
    net_capital_flow: 0,
    stock_units_inflow: 0,
    nominal_pl: null,
    pct_month: null,
    ytd_nominal_pl: null,
    cumulative_nominal_pl: null,
    ...(withIncome ? { income: 0, expenses: 0 } : {}),
  }));
}
