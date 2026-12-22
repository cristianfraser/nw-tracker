import { seriesColor } from "../../chartTheme";

/** The flows overview's four series, one colour each: the «Flows and P/L» chart and the period rows. */
export const FLOWS_OVERVIEW_COLORS = {
  income: seriesColor("income", "#22c55e"),
  expenses: seriesColor("expense", "#ef4444"),
  deposits: seriesColor("deposit", "#3b82f6"),
  pl: seriesColor("pl", "#60a5fa"),
} as const;

/** The chart's net-worth-change dots: light, apart from the four series' colours. */
export const FLOWS_OVERVIEW_NET_WORTH_CHANGE_COLOR = seriesColor("net-worth-change", "#e5e7eb");

export type FlowsOverviewSeries = keyof typeof FLOWS_OVERVIEW_COLORS;

/** The series in the order the chart's legend and a row's amounts list them. */
export const FLOWS_OVERVIEW_SERIES: readonly FlowsOverviewSeries[] = ["income", "expenses", "deposits", "pl"];
