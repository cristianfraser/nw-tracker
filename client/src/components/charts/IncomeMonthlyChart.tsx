import type { ReactNode } from "react";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import { Bar, Legend, Line, XAxis, YAxis } from "recharts";
import { useMemo } from "react";
import { densifyRecordsByCalendarPeriod } from "../../chartDensifyTimeSeries";
import { chileTodayYmd } from "../../calendarMonth";
import { formatFlowMoney } from "../../flowsDisplay";
import type { DisplayUnit } from "../../queries/keys";
import { useTranslation } from "../../i18n";
import type { FlowIncomeChartPoint } from "../../types";
import { AppComposedChart } from "./AppComposedChart";
import {
  AXIS_LINE_STROKE,
  buildNiceYAxis,
  CHART_TICK_STYLE,
  extractSortedAsOfDates,
  moneyYAxisProps,
  resolvePeriodXAxis,
} from "./chartLayout";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { INCOME_KIND_SERIES } from "../income/incomeColors";
import { CHART_TICK_LINE_STROKE, chartLegendProps, seriesTotalColor, useChartTheme } from "../../chartTheme";

const SERIES = INCOME_KIND_SERIES.map((s) => ({ dataKey: s.kind, color: s.color }));

export function IncomeMonthlyChart({
  title,
  controls,
  points,
  xAxisGranularity = "month",
  displayUnit,
  loading,
}: {
  title: string;
  /** Per-surface Período/Rango controls, rendered next to the title. */
  controls?: ReactNode;
  points: readonly FlowIncomeChartPoint[];
  xAxisGranularity?: "month" | "year" | "day";
  displayUnit: DisplayUnit;
  loading?: boolean;
}) {
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const { t } = useTranslation();
  const compactAxis = useIsNarrowViewport();

  const densePoints = useMemo(() => {
    const zeroKeys = ["salary", "severance", "parent_gift", "rent", "other", "total"];
    return densifyRecordsByCalendarPeriod(
      points as unknown as Record<string, string | number | null>[],
      {
        granularity: xAxisGranularity,
        dateKey: "as_of_date",
        fillMissing: { zeroKeys },
        extendThroughYmd: chileTodayYmd(),
      }
    ) as unknown as FlowIncomeChartPoint[];
  }, [points, xAxisGranularity]);

  const yScale = useMemo(() => {
    let maxV = 0;
    for (const row of densePoints) {
      maxV = Math.max(maxV, row.total);
    }
    return buildNiceYAxis(0, maxV);
  }, [densePoints]);

  const xAxis = useMemo(
    () =>
      resolvePeriodXAxis(
        extractSortedAsOfDates(densePoints as unknown as Record<string, string | number | null>[]),
        xAxisGranularity
      ),
    [densePoints, xAxisGranularity]
  );

  if (!points.length) {
    return (
      <section className="chart-panel">
        <ChartPanelTitleRow title={title} titleAs="h3" controls={controls} />
        <ChartEmptyState loading={loading} message={t("income.chartEmpty")} boxStyle={{ height: 280 }} />
      </section>
    );
  }

  return (
    <section className="chart-panel">
      <ChartPanelTitleRow title={title} titleAs="h3" controls={controls} />
      <div className={loadableClass(loading, "chart-box line-chart-focus-wrap")} style={{ height: 280 }}>
        <AppComposedChart
          data={densePoints}
          // The shown payload's unit: a held payload turning into the new unit's tweens like data arriving.
          animationKey={displayUnit}
          tooltip={{
            formatValue: (v) => formatFlowMoney(v, displayUnit),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
            formatName: (entry) => {
              const key = String(entry.name ?? entry.dataKey ?? "");
              const labels: Record<string, string> = {
                salary: t("income.chart.salary"),
                severance: t("income.chart.severance"),
                parent_gift: t("income.chart.parent_gift"),
                rent: t("income.chart.rent"),
                other: t("income.chart.other"),
                total: t("income.colTotal"),
              };
              return labels[key] ?? key;
            },
            cursor: true,
          }}
        >
            <XAxis
              dataKey="as_of_date"
              type="category"
              {...(xAxis.ticks ? { ticks: xAxis.ticks } : {})}
              tick={CHART_TICK_STYLE}
              axisLine={{ stroke: AXIS_LINE_STROKE }}
              tickLine={{ stroke: CHART_TICK_LINE_STROKE }}
              tickFormatter={(d: string) => xAxis.formatTick(String(d))}
            />
            <YAxis
              domain={yScale.domain}
              ticks={yScale.ticks}
              {...moneyYAxisProps(displayUnit, compactAxis, yScale.ticks)}
            />
            <Legend
              itemSorter={null}
              {...chartLegendProps(8, (value) => {
                const labels: Record<string, string> = {
                  salary: t("income.chart.salary"),
                  severance: t("income.chart.severance"),
                  parent_gift: t("income.chart.parent_gift"),
                  rent: t("income.chart.rent"),
                  other: t("income.chart.other"),
                  total: t("income.colTotal"),
                };
                return labels[String(value)] ?? String(value);
              })}
            />
            {SERIES.map((s) => (
              <Bar
                key={s.dataKey}
                dataKey={s.dataKey}
                name={s.dataKey}
                fill={s.color}
                stackId="income"
                maxBarSize={22}
              />
            ))}
            <Line
              type="monotone"
              dataKey="total"
              name="total"
              stroke={seriesTotalColor("#e2e8f0")}
              strokeWidth={2}
              dot={false}
            />
        </AppComposedChart>
      </div>
    </section>
  );
}
