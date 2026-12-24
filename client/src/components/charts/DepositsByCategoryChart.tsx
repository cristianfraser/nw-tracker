import type { ReactNode } from "react";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import { Bar, Legend, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import { useMemo } from "react";
import { useNavGroupColor } from "../../useNavGroupColor";
import { formatFlowMoney } from "../../flowsDisplay";
import type { DisplayUnit } from "../../queries/keys";
import { depositFlowCategoryLabel, useTranslation } from "../../i18n";
import type { DepositFlowCategory, FlowDepositChartPoint } from "../../types";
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
import { CHART_TICK_LINE_STROKE, chartLegendProps, seriesTotalColor, useChartTheme } from "../../chartTheme";

const BAR_MAX_SIZE = 22;

const DEPOSIT_CHART_CATEGORIES = ["real_estate", "cash", "brokerage", "inversiones"] as const;

/** The nav group a deposits category is drawn in the colour of. */
function navSlugForDepositChart(cat: DepositFlowCategory): "real_estate" | "cash_eqs" | "brokerage" | "retirement" {
  if (cat === "cash") return "cash_eqs";
  if (cat === "inversiones") return "retirement";
  return cat;
}

const CATEGORY_KEYS = [...DEPOSIT_CHART_CATEGORIES, "total"];

export function DepositsByCategoryChart({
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
  points: FlowDepositChartPoint[];
  xAxisGranularity?: "month" | "year" | "day";
  displayUnit: DisplayUnit;
  loading?: boolean;
}) {
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const { t } = useTranslation();
  const compactAxis = useIsNarrowViewport();
  const densePoints = points;

  const colorOf = useNavGroupColor();
  const yKeys = CATEGORY_KEYS;

  const yScale = useMemo(() => {
    const { min, max } = minMaxForKeys(
      densePoints as unknown as Record<string, string | number | null>[],
      yKeys
    );
    return buildNiceYAxis(Math.min(0, min), max);
  }, [densePoints, yKeys]);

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
      <div className="chart-grid__col">
        <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
        <ChartEmptyState loading={loading} message={t("deposits.chartEmpty")} />
      </div>
    );
  }

  return (
    <div className="chart-grid__col">
      <ChartPanelTitleRow title={title} titleAs="h2" controls={controls} />
      <div className={loadableClass(loading, "chart-box line-chart-focus-wrap")}>
        <AppComposedChart
          data={densePoints}
          // The shown payload's unit: a held payload turning into the new unit's tweens like data arriving.
          animationKey={displayUnit}
          barGroup={{
            count: DEPOSIT_CHART_CATEGORIES.length,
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
            {DEPOSIT_CHART_CATEGORIES.map((dataKey) => (
              <Bar
                key={dataKey}
                dataKey={dataKey}
                name={depositFlowCategoryLabel(dataKey)}
                fill={colorOf(navSlugForDepositChart(dataKey))}
                maxBarSize={BAR_MAX_SIZE}
              />
            ))}
            <Line
              type="monotone"
              dataKey="total"
              name={t("deposits.chartTotal")}
              stroke={seriesTotalColor("#e2e8f0")}
              strokeWidth={2}
              dot={false}
            />
        </AppComposedChart>
      </div>
    </div>
  );
}
