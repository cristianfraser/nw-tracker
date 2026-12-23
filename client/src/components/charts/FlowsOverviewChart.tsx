import type { ReactNode } from "react";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import { Bar, Legend, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import { useMemo } from "react";
import { formatFlowMoney } from "../../flowsDisplay";
import type { DisplayUnit } from "../../queries/keys";
import { useTranslation } from "../../i18n";
import { AppComposedChart } from "./AppComposedChart";
import {
  AXIS_LINE_STROKE,
  buildNiceYAxis,
  CHART_TICK_STYLE,
  extractSortedAsOfDates,
  moneyYAxisProps,
  resolvePeriodXAxis,
} from "./chartLayout";
import { useEstimateDither } from "./estimateFill";
import { UNDER_SERIES_Z_INDEX } from "./chartZIndex";
import { SketchDot } from "./roughShapes";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { FLOWS_OVERVIEW_COLORS, FLOWS_OVERVIEW_NET_WORTH_CHANGE_COLOR } from "../flows/flowsOverviewColors";
import {
  DEPOSITS_ESTIMATE_KEY,
  DEPOSITS_KEY,
  EXPENSES_ESTIMATE_KEY,
  EXPENSES_KEY,
  INCOME_DASHED_KEY,
  INCOME_SOLID_KEY,
  splitIncomeLine,
  type FlowsOverviewChartPoint,
} from "./flowsIncomeLine";
import { CHART_TICK_LINE_STROKE, chartLegendProps, useChartTheme } from "../../chartTheme";

export type { FlowsOverviewChartPoint };

const EXPENSES_COLOR = FLOWS_OVERVIEW_COLORS.expenses;
const DEPOSITS_COLOR = FLOWS_OVERVIEW_COLORS.deposits;
const PL_COLOR = FLOWS_OVERVIEW_COLORS.pl;
const INCOME_COLOR = FLOWS_OVERVIEW_COLORS.income;
const NET_WORTH_CHANGE_COLOR = FLOWS_OVERVIEW_NET_WORTH_CHANGE_COLOR;
const NO_CURVE = () => null;
type DotProps = { cx?: number; cy?: number; index?: number; payload?: { as_of_date?: string } };

/** One net-worth-change dot of `r`, in the chart's style (none where the point has no value). */
function netWorthChangeDot(r: number) {
  return function NetWorthChangeDot({ cx, cy, index, payload }: DotProps) {
    if (cx == null || cy == null || !Number.isFinite(cx) || !Number.isFinite(cy)) return <g key={`nwc-${index}`} />;
    return (
      <SketchDot
        key={`nwc-${index}`}
        cx={cx}
        cy={cy}
        r={r}
        color={NET_WORTH_CHANGE_COLOR}
        seedKey={`nwc|${payload?.as_of_date ?? index}`}
        outline="var(--bg, #0b0e14)"
      />
    );
  };
}

const NET_WORTH_CHANGE_DOT = netWorthChangeDot(3.5);
const NET_WORTH_CHANGE_ACTIVE_DOT = netWorthChangeDot(5);
/** A projected point's expenses and deposits bars: visibly an estimate (a theme may dither instead, `estimateFill.tsx`). */
const ESTIMATE_FILL_OPACITY = 0.45;

export function FlowsOverviewChart({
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
  points: readonly FlowsOverviewChartPoint[];
  xAxisGranularity?: "month" | "year" | "day";
  displayUnit: DisplayUnit;
  loading?: boolean;
}) {
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const { t } = useTranslation();
  const compactAxis = useIsNarrowViewport();
  const dither = useEstimateDither([EXPENSES_COLOR, DEPOSITS_COLOR]);
  // A style, not the `fill` prop: the tooltip's swatch keeps the series colour.
  const estimateProps = (color: string) => {
    const fill = dither.fill(color);
    return fill ? { style: { fill } } : { fillOpacity: ESTIMATE_FILL_OPACITY };
  };

  // stackOffset="sign": positive segments stack above zero, negatives below.
  const yScale = useMemo(() => {
    let minV = 0;
    let maxV = 0;
    for (const row of points) {
      minV = Math.min(
        minV,
        row.expenses + Math.min(row.deposits, 0) + Math.min(row.pl, 0),
        row.income,
        row.net_worth_change
      );
      maxV = Math.max(
        maxV,
        Math.max(row.deposits, 0) + Math.max(row.pl, 0),
        row.income,
        row.net_worth_change
      );
    }
    return buildNiceYAxis(minV, maxV);
  }, [points]);

  const xAxis = useMemo(
    () =>
      resolvePeriodXAxis(
        extractSortedAsOfDates(points as unknown as Record<string, string | number | null>[]),
        xAxisGranularity
      ),
    [points, xAxisGranularity]
  );

  const lineData = useMemo(() => splitIncomeLine(points), [points]);

  if (!points.length) {
    return (
      <div className="chart-grid__col">
        <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
        <ChartEmptyState loading={loading} message={t("flows.overview.chartEmpty")} />
      </div>
    );
  }

  return (
    <div className="chart-grid__col">
      <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
      <div className={loadableClass(loading, "chart-box line-chart-focus-wrap")}>
        <AppComposedChart
          data={lineData}
          // The shown payload's unit: a held payload turning into the new unit's tweens like data arriving.
          animationKey={displayUnit}
          stackOffset="sign"
          tooltip={{
            formatValue: (v) => formatFlowMoney(v, displayUnit),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
            // One row per figure: the solid series, or the dashed / estimate one on a projected point (named for it).
            mapPayload: (payload) =>
              payload.filter((e) => {
                const point = e.payload as FlowsOverviewChartPoint | undefined;
                if (e.dataKey === INCOME_DASHED_KEY) return point?.income_projected === true;
                if (e.dataKey === INCOME_SOLID_KEY) return e.value != null;
                if (e.dataKey === EXPENSES_KEY) return point?.expenses_projected !== true;
                if (e.dataKey === EXPENSES_ESTIMATE_KEY) return point?.expenses_projected === true;
                if (e.dataKey === DEPOSITS_KEY) return point?.deposits_projected !== true;
                if (e.dataKey === DEPOSITS_ESTIMATE_KEY) return point?.deposits_projected === true;
                return true;
              }),
            formatName: (e) =>
              e.dataKey === INCOME_DASHED_KEY
                ? t("flows.overview.incomeExpectedTag")
                : e.dataKey === EXPENSES_ESTIMATE_KEY
                  ? t("flows.overview.expensesExpectedTag")
                  : e.dataKey === DEPOSITS_ESTIMATE_KEY
                    ? t("flows.overview.depositsExpectedTag")
                    : String(e.name ?? e.dataKey ?? ""),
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
            {dither.defs}
            <Legend
              itemSorter={null}
              {...chartLegendProps()}
            />
            <Bar
              dataKey={EXPENSES_KEY}
              name={t("flows.overview.expenses")}
              fill={EXPENSES_COLOR}
              stackId="flows"
              maxBarSize={22}
            />
            {/* A projected point's expenses and deposits are an estimate: the same stack at a lower fill opacity (a series prop, so it holds in the hand-drawn styles too). */}
            <Bar
              dataKey={EXPENSES_ESTIMATE_KEY}
              name={t("flows.overview.expenses")}
              fill={EXPENSES_COLOR}
              {...estimateProps(EXPENSES_COLOR)}
              stackId="flows"
              maxBarSize={22}
              legendType="none"
            />
            <Bar
              dataKey={DEPOSITS_KEY}
              name={t("flows.overview.deposits")}
              fill={DEPOSITS_COLOR}
              stackId="flows"
              maxBarSize={22}
            />
            <Bar
              dataKey={DEPOSITS_ESTIMATE_KEY}
              name={t("flows.overview.deposits")}
              fill={DEPOSITS_COLOR}
              {...estimateProps(DEPOSITS_COLOR)}
              stackId="flows"
              maxBarSize={22}
              legendType="none"
            />
            <Bar
              dataKey="pl"
              name={t("flows.overview.pl")}
              fill={PL_COLOR}
              stackId="flows"
              maxBarSize={22}
            />
            <Line
              type="monotone"
              dataKey={INCOME_SOLID_KEY}
              name={t("flows.overview.income")}
              stroke={INCOME_COLOR}
              strokeWidth={2}
              dot={false}
            />
            {/* The projected part of the income: the segment into it, dashed (a lone point gets a dot). */}
            <Line
              type="monotone"
              dataKey={INCOME_DASHED_KEY}
              name={t("flows.overview.income")}
              stroke={INCOME_COLOR}
              strokeWidth={2}
              strokeDasharray="4 4"
              dot={points.length === 1 ? { r: 3, fill: INCOME_COLOR, stroke: INCOME_COLOR } : false}
              legendType="none"
            />
            {/* The period's net-worth change: a dot per period, no line between them. */}
            <Line
              type="linear"
              dataKey="net_worth_change"
              name={t("flows.overview.netWorthChange")}
              // The stroke colours the legend's circle; the empty curve draws no line between the dots, in every chart style (the hand-drawn pens leave a Line with its own shape alone).
              stroke={NET_WORTH_CHANGE_COLOR}
              shape={NO_CURVE}
              legendType="circle"
              dot={NET_WORTH_CHANGE_DOT}
              activeDot={NET_WORTH_CHANGE_ACTIVE_DOT}
            />
        </AppComposedChart>
      </div>
    </div>
  );
}
