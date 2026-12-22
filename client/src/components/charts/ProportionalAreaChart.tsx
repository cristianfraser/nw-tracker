import { Area, Legend, XAxis, YAxis } from "recharts";
import { useMemo, type ReactNode } from "react";
import i18n from "../../i18n";
import { formatPct } from "../../format";
import { densifyRecordsByCalendarPeriod } from "../../chartDensifyTimeSeries";
import { clipMonthsThenRollup, type TimeRange } from "../../timeRange";
import { dataKeysWithWindowData } from "../../chartSeriesWindowPresence";
import { AppComposedChart } from "./AppComposedChart";
import {
  AXIS_LINE_STROKE,
  CHART_TICK_STYLE,
  resolvePeriodXAxis,
  extractSortedAsOfDates,
} from "./chartLayout";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import { othersBandFooter } from "./othersBandFooter";
import type { ProportionalSeriesBlockDto, ProportionalSeriesLineDto } from "../../types";
import { CHART_TICK_LINE_STROKE, chartGridProps, chartLegendProps, useChartTheme } from "../../chartTheme";
import { dataFill } from "../../dataColors";

const Y_TICKS = [0, 0.25, 0.5, 0.75, 1];
/** One shared empty list, so a missing block does not hand the memos a fresh array every render. */
const EMPTY_SERIES: ProportionalSeriesBlockDto["series"] = [];

/**
 * Proportional composition chart:
 * 100%-stacked areas of the server-built share series (values 0..1, Σ==1 per date; see
 * `server/src/proportionalSeries.ts` for the negative-floor convention). Stacked areas at
 * every grain per the product decision. Yearly renders the last available date per year.
 */
export function ProportionalAreaChart({
  title,
  titleAs = "h2",
  controls,
  block,
  xAxisGranularity,
  timeRange,
  colorFor,
  loading,
  hideLegend = false,
}: {
  title: string;
  titleAs?: "h2" | "h3";
  controls?: ReactNode;
  /** Null/undefined + `loading` = the pending frame; null/undefined + not loading = the «no data» copy. */
  block: ProportionalSeriesBlockDto | null | undefined;
  xAxisGranularity: "day" | "month" | "year";
  /** Per-surface Rango for the M/Y clip (daily payloads arrive server-windowed). */
  timeRange?: TimeRange;
  /** Series color, from the caller's existing maps (bucket palette / group color maps). */
  colorFor: (line: ProportionalSeriesLineDto, index: number) => string;
  /** The block is not in yet (or is held prior data): dim the panel, no «no data» copy. */
  loading?: boolean;
  /** No legend under the plot (the investment pages: the table's dots name the colours). */
  hideLegend?: boolean;
}) {
  const allSeries = block?.series ?? EMPTY_SERIES;
  const { areaLegend } = useChartTheme();

  const rows = useMemo(() => {
    if (!block) return [];
    let out: Record<string, string | number | null>[] = block.dates.map((d, i) => {
      const row: Record<string, string | number | null> = { as_of_date: d };
      for (const s of block.series) row[s.dataKey] = s.values[i] ?? null;
      return row;
    });
    // Drop dates with no base at all (every share null) — usually the leading empty months.
    out = out.filter((row) => block.series.some((s) => typeof row[s.dataKey] === "number"));
    // Rango clip for M/Y (daily payloads arrive server-windowed to `days`); yearly samples each
    // year's last row AFTER the clip, the order every yearly chart uses.
    if (xAxisGranularity !== "day") {
      out = clipMonthsThenRollup(out, xAxisGranularity, timeRange ?? "total", (months) => {
        const lastOfYear = new Map<string, Record<string, string | number | null>>();
        for (const row of months) lastOfYear.set(String(row.as_of_date).slice(0, 4), row);
        return [...lastOfYear.values()];
      });
    }
    return densifyRecordsByCalendarPeriod(out, {
      granularity: xAxisGranularity,
      dateKey: "as_of_date",
      fillMissing: "null_all",
    });
  }, [block, xAxisGranularity, timeRange]);

  const xAxis = useMemo(
    () => resolvePeriodXAxis(extractSortedAsOfDates(rows), xAxisGranularity),
    [rows, xAxisGranularity]
  );

  // A member with no band in the visible window — all null, or the constant 0 the builder emits
  // for missing members — draws nothing, so drop it from the areas, the legend and the tooltip.
  // Each survivor keeps its original index for `colorFor`, so colors don't shift with the window.
  const visibleSeries = useMemo(() => {
    const present = dataKeysWithWindowData(
      rows,
      allSeries.map((s) => s.dataKey),
      { treatZeroAsEmpty: true }
    );
    return allSeries
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => present.has(line.dataKey));
  }, [rows, allSeries]);

  if (!rows.length || !visibleSeries.length) {
    return (
      <div className={loadableClass(loading, "chart-grid__col")}>
        <ChartPanelTitleRow title={title} titleAs={titleAs} controls={controls} />
        <ChartEmptyState loading={loading} message={i18n.t("charts.noValuationSeries")} />
      </div>
    );
  }

  return (
    <div className={loadableClass(loading, "chart-grid__col")}>
      <ChartPanelTitleRow title={title} titleAs={titleAs} controls={controls} />
      <div className="chart-box line-chart-focus-wrap">
        <AppComposedChart
          data={rows}
          tooltip={{
            formatValue: (v) => (typeof v === "number" ? formatPct(v * 100) : "—"),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
            footer: othersBandFooter(visibleSeries.map(({ line }) => line)),
            cursor: true,
          }}
          grid={chartGridProps("rgba(148, 163, 184, 0.15)", 1)}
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
            domain={[0, 1]}
            ticks={Y_TICKS}
            width={48}
            tick={CHART_TICK_STYLE}
            axisLine={{ stroke: AXIS_LINE_STROKE }}
            tickLine={{ stroke: CHART_TICK_LINE_STROKE }}
            tickFormatter={(v: number) => `${Math.round(v * 100)}%`}
          />
          {hideLegend ? null : (
            <Legend
              itemSorter={null}
              {...chartLegendProps()}
            />
          )}
          {visibleSeries.map(({ line: s, index }) => {
            const color = dataFill(colorFor(s, index));
            return (
              <Area
                key={s.dataKey}
                type="monotone"
                stackId="shares"
                dataKey={s.dataKey}
                name={s.name_i18n_key ? i18n.t(s.name_i18n_key, s.name_i18n_params) : s.name}
                stroke={color}
                fill={color}
                fillOpacity={0.55}
                {...(areaLegend === "rect" ? { legendType: "rect" as const } : {})}
                strokeWidth={1}
                connectNulls
              />
            );
          })}
        </AppComposedChart>
      </div>
    </div>
  );
}
