import type { ReactNode } from "react";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import { Bar, Legend, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import { useMemo } from "react";
import { formatFlowMoney } from "../../flowsDisplay";
import type { DisplayUnit } from "../../queries/keys";
import { flowsPlBucketLabel, useTranslation } from "../../i18n";
import type { FlowsPlChartPoint } from "../../types";
import { AppComposedChart } from "./AppComposedChart";
import {
  AXIS_LINE_STROKE,
  buildNiceYAxis,
  CHART_TICK_STYLE,
  extractSortedAsOfDates,
  minMaxForKeys,
  moneyYAxisProps,
  yAxisWidthForTicks,
  resolvePeriodXAxis,
} from "./chartLayout";
import { UNDER_SERIES_Z_INDEX } from "./chartZIndex";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { FLOWS_PL_BUCKET_NAV_SLUGS, FLOWS_PL_TOTAL_COLOR, useFlowsPlBucketSeries } from "../flows/flowsPlBuckets";
import { CHART_TICK_LINE_STROKE, chartLegendProps, useChartTheme } from "../../chartTheme";

const BAR_MAX_SIZE = 22;

const PL_CHART_KEYS = [...FLOWS_PL_BUCKET_NAV_SLUGS.map((b) => b.slug), "total"];

export function FlowsPlChart({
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
  points: readonly FlowsPlChartPoint[];
  xAxisGranularity?: "month" | "year" | "day";
  displayUnit: DisplayUnit;
  loading?: boolean;
}) {
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const { t } = useTranslation();
  const compactAxis = useIsNarrowViewport();
  const bucketSeries = useFlowsPlBucketSeries();
  const buckets = useMemo(() => bucketSeries.map((b) => ({ dataKey: b.slug, color: b.color })), [bucketSeries]);

  const yScale = useMemo(() => {
    const { min, max } = minMaxForKeys(
      points as unknown as Record<string, string | number | null>[],
      PL_CHART_KEYS
    );
    return buildNiceYAxis(Math.min(0, min), Math.max(0, max));
  }, [points]);

  const xAxis = useMemo(
    () =>
      resolvePeriodXAxis(
        extractSortedAsOfDates(points as unknown as Record<string, string | number | null>[]),
        xAxisGranularity
      ),
    [points, xAxisGranularity]
  );

  if (!points.length) {
    return (
      <div className="chart-grid__col">
        <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
        <ChartEmptyState loading={loading} message={t("flows.pl.chartEmpty")} />
      </div>
    );
  }

  return (
    <div className="chart-grid__col">
      <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
      <div className={loadableClass(loading, "chart-box line-chart-focus-wrap")}>
        <AppComposedChart
          data={points as FlowsPlChartPoint[]}
          // The shown payload's unit: a held payload turning into the new unit's tweens like data arriving.
          animationKey={displayUnit}
          barGroup={{
            count: buckets.length,
            maxBarSize: BAR_MAX_SIZE,
            yAxisWidth: yAxisWidthForTicks(yScale.ticks, displayUnit, compactAxis),
          }}
          tooltip={{
            formatValue: (v) => formatFlowMoney(v, displayUnit),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
            cursor: true,
          }}
        >
            {yScale.showZeroReference ? (
              <ReferenceLine y={0} stroke={AXIS_LINE_STROKE} strokeWidth={1} zIndex={UNDER_SERIES_Z_INDEX} />
            ) : null}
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
              {...chartLegendProps()}
            />
            {buckets.map((b) => (
              <Bar
                key={b.dataKey}
                dataKey={b.dataKey}
                name={flowsPlBucketLabel(b.dataKey)}
                fill={b.color}
                maxBarSize={BAR_MAX_SIZE}
              />
            ))}
            <Line
              type="monotone"
              dataKey="total"
              name={t("flows.pl.colTotal")}
              stroke={FLOWS_PL_TOTAL_COLOR}
              strokeWidth={2}
              dot={false}
            />
        </AppComposedChart>
      </div>
    </div>
  );
}
