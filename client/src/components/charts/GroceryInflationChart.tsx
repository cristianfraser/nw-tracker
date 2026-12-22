import { useTranslation } from "react-i18next";
import { CartesianGrid, Legend, Line, XAxis, YAxis } from "recharts";
import { AppLineChart } from "./AppLineChart";
import { buildNiceYAxisPositiveBand, computeRegularMonthXAxisTicks, formatLineChartXTick } from "./chartLayout";
import { formatGroupedDecimal, formatPct } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import type { GroceryInflationPoint, GroceryInflationResponse } from "../../types/groceries";
import { CHART_TICK_TEXT_FILL, chartGridProps, chartLegendProps, MARK_FILL, seriesColor } from "../../chartTheme";

const SERIES = [
  { key: "paid", labelKey: "groceries.inflation.series.paid", color: "var(--series-primary, var(--accent))", width: 2.5, dash: undefined },
  { key: "list", labelKey: "groceries.inflation.series.list", color: "var(--series-primary, var(--accent))", width: 1.5, dash: "4 3" },
  { key: "ipc_total", labelKey: "groceries.inflation.series.ipcTotal", color: MARK_FILL.muted, width: 1.5, dash: undefined },
  { key: "ipc_food", labelKey: "groceries.inflation.series.ipcFood", color: seriesColor("cat-4", "var(--warning)"), width: 1.5, dash: undefined },
] as const;

/**
 * The basket index (price paid, list price) against the total and food IPC, every line 100 at
 * the first month (the groceries page). An index is about the move, so its axis is the padded
 * band around the data (`buildNiceYAxisPositiveBand`, client-ui.md «Axes»), not a 0-anchored one.
 * A month the coverage rule leaves out has no basket point; the line runs across it, and the
 * tooltip's heading names the month's coverage.
 */
export function GroceryInflationChart({ data }: { data: GroceryInflationResponse }) {
  const { t } = useTranslation();
  const byDate = new Map<string, GroceryInflationPoint>(data.points.map((p) => [`${p.month}-01`, p]));
  const rows = data.points.map((p) => ({
    date: `${p.month}-01`,
    paid: p.paid,
    list: p.list,
    ipc_total: p.ipc_total,
    ipc_food: p.ipc_food,
  }));
  const values = data.points.flatMap((p) => [p.paid, p.list, p.ipc_total, p.ipc_food].filter((v): v is number => v != null));
  const yScale = buildNiceYAxisPositiveBand(Math.min(...values), Math.max(...values));
  const ticks = computeRegularMonthXAxisTicks(rows.map((r) => r.date));
  const series = SERIES.filter((s) => s.key !== "ipc_food" || data.ipc_food_status === "ok");
  const coverage = (p: GroceryInflationPoint): string => {
    if (p.matched_products == null || p.matched_share == null) return t("groceries.inflation.coverageBase");
    const args = {
      count: p.matched_products,
      share: formatPct(p.matched_share * 100, 0),
      minProducts: data.coverage_rule.min_products,
      minShare: formatPct(data.coverage_rule.min_share * 100, 0),
    };
    return p.paid == null ? t("groceries.inflation.coverageOut", args) : t("groceries.inflation.coverageCounted", args);
  };
  return (
    <AppLineChart
      data={rows}
      tooltip={{
        formatValue: (v) => formatGroupedDecimal(Number(v), 1),
        // The month and its coverage: how many products the month's relative rests on.
        formatLabel: (l) => {
          const p = byDate.get(String(l));
          return p ? `${formatYearMonthLabel(String(l))} · ${coverage(p)}` : formatYearMonthLabel(String(l));
        },
      }}
      margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
    >
      <CartesianGrid {...chartGridProps("var(--border)", 1)} />
      <XAxis
        dataKey="date"
        tick={{ fill: CHART_TICK_TEXT_FILL, fontSize: 10 }}
        ticks={ticks}
        tickFormatter={(d: string) => formatLineChartXTick(d, "month")}
      />
      <YAxis
        tick={{ fill: CHART_TICK_TEXT_FILL, fontSize: 10 }}
        width={40}
        domain={yScale.domain}
        ticks={yScale.ticks}
        tickFormatter={(v: number) => formatGroupedDecimal(v, 0)}
      />
      <Legend
        itemSorter={null}
        {...chartLegendProps(6)}
      />
      {series.map((s) => (
        <Line
          key={s.key}
          type="monotone"
          dataKey={s.key}
          name={t(s.labelKey)}
          stroke={s.color}
          strokeWidth={s.width}
          strokeDasharray={s.dash}
          dot={false}
          connectNulls
        />
      ))}
    </AppLineChart>
  );
}
