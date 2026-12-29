import { Area, Legend, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import { useMemo, type ReactNode } from "react";
import i18n from "../../i18n";
import { chartStrokeFromRgbTriplet, darkenStroke } from "../../chartColors";
import { formatPct } from "../../format";
import { densifyRecordsByCalendarPeriod } from "../../chartDensifyTimeSeries";
import { clipMonthsThenRollup, type TimeRange } from "../../timeRange";
import { AppComposedChart } from "./AppComposedChart";
import {
  AXIS_LINE_STROKE,
  CHART_TICK_STYLE,
  buildNiceYAxis,
  extractSortedAsOfDates,
  formatTooltipValue,
  moneyYAxisProps,
  resolvePeriodXAxis,
  type ChartDisplayUnit,
} from "./chartLayout";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { useStatementGapAreas } from "./StatementGapAreas";
import { ChartEmptyState } from "./ChartEmptyState";
import { loadableClass } from "../ui/Loadable";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import type { CoverageAmountsBlockDto, ProportionalSeriesBlockDto, ProportionalSeriesLineDto } from "../../types";
import { CHART_TICK_LINE_STROKE, chartGridProps, chartLegendProps, useChartTheme } from "../../chartTheme";
import { setDataColorFamilies } from "../../dataColors";

/**
 * Liabilities coverage (Pasivos): each server-built series is a reference line ÷ the total owed
 * (`server/src/referenceCoverage.ts`), drawn as percent lines with a dashed 100% line — where
 * that money would clear every debt. Same block shape and grain handling as the
 * proportional chart it replaces there: Rango clips M/Y, yearly samples each year's last row.
 *
 * The axis stops at `COVERAGE_AXIS_CAP_PCT`: while the only debt is a small card balance the
 * coverage runs into the thousands of percent, and an axis holding that flattens the
 * era that matters (20–110% against the mortgage). Each line is DRAWN clamped to the cap, so it
 * runs along the top edge instead of leaving the plot, and the run where it is clamped is
 * overlaid in a darker shade of its colour so the clamp is visible. The rows keep the true
 * values under the series' own keys, and the tooltip reads those.
 *
 * `amounts` is the same chart as money (`CoverageAmountsView`): the total owed takes the dashed
 * line's place, the debt buckets that add up to it are stacked under it (the first page bucket on
 * top: the cards' band ends at the total), and the reference lines
 * are drawn on the same axis, so a line crosses the total where it crosses 100% in the % view.
 */
export const COVERAGE_AXIS_CAP_PCT = 200;
const drawnKey = (dataKey: string) => `${dataKey}|drawn`;
const cappedKey = (dataKey: string) => `${dataKey}|capped`;
/** How far toward black the clamped run's colour goes. */
const CAPPED_DARKEN = 0.45;
type CoverageRow = Record<string, string | number | null>;
const OWED_KEY = "coverage|owed";
/** One shared empty list, so a missing block does not hand the memos a fresh array every render. */
const EMPTY_SERIES: ProportionalSeriesBlockDto["series"] = [];

/** Rango, then the grain: months cut at the range start, a year its last row, gaps as null rows. */
function coverageRowsOnGrain(rows: CoverageRow[], xAxisGranularity: "day" | "month" | "year", timeRange: TimeRange | undefined) {
  let out = rows;
  if (xAxisGranularity !== "day") {
    out = clipMonthsThenRollup(out, xAxisGranularity, timeRange ?? "total", (months) => {
      const lastOfYear = new Map<string, CoverageRow>();
      for (const row of months) lastOfYear.set(String(row.as_of_date).slice(0, 4), row);
      return [...lastOfYear.values()];
    });
  }
  return densifyRecordsByCalendarPeriod(out, {
    granularity: xAxisGranularity,
    dateKey: "as_of_date",
    fillMissing: "null_all",
  });
}

const lineName = (s: ProportionalSeriesLineDto) => (s.name_i18n_key ? i18n.t(s.name_i18n_key) : s.name);

type CoverageChartProps = {
  title: string;
  controls?: ReactNode;
  xAxisGranularity: "day" | "month" | "year";
  timeRange?: TimeRange;
  /** The block is not in yet (or is held prior data): dim the panel, no «no data» copy. */
  loading?: boolean;
  /** The days the total owed lacks a card's debt (server `reference_coverage_gaps`): hatched. */
  gaps?: readonly StatementGapSpanDto[];
};

export function CoverageLineChart({
  amounts,
  ...props
}: CoverageChartProps & {
  /** Null/undefined + `loading` = the pending frame; null/undefined + not loading = the «no data» copy. */
  block: ProportionalSeriesBlockDto | null | undefined;
  /** The amount view: its block and the unit of the payload it came in. Absent = the % view. */
  amounts?: { block: CoverageAmountsBlockDto | null | undefined; unit: ChartDisplayUnit | undefined } | null;
}) {
  // The references are not in the nav tree: named here, they are told apart in either view.
  const references = props.block?.series;
  if (references) setDataColorFamilies("coverage", [references.flatMap((s) => (s.color_rgb ? [s.color_rgb] : []))]);
  if (amounts) return <CoverageAmountsView {...props} block={amounts.block} unit={amounts.unit} />;
  return <CoveragePercentView {...props} />;
}

function CoverageAmountsView({
  title,
  controls,
  block,
  unit,
  xAxisGranularity,
  timeRange,
  loading,
  gaps,
}: CoverageChartProps & { block: CoverageAmountsBlockDto | null | undefined; unit: ChartDisplayUnit | undefined }) {
  const gapMarks = useStatementGapAreas(gaps);
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const rows = useMemo(() => {
    if (!block) return [];
    let out: CoverageRow[] = block.dates.map((d, i) => {
      const row: CoverageRow = { as_of_date: d, [OWED_KEY]: block.owed[i] ?? null };
      for (const s of [...block.debts, ...block.references]) row[s.dataKey] = s.values[i] ?? null;
      return row;
    });
    // As in the % view, the chart starts with the first debt.
    const first = out.findIndex((row) => {
      const owed = row[OWED_KEY];
      return typeof owed === "number" && owed > 0;
    });
    out = first < 0 ? [] : out.slice(first);
    return coverageRowsOnGrain(out, xAxisGranularity, timeRange);
  }, [block, xAxisGranularity, timeRange]);

  const xAxis = useMemo(
    () => resolvePeriodXAxis(extractSortedAsOfDates(rows), xAxisGranularity),
    [rows, xAxisGranularity]
  );

  const yAxis = useMemo(() => {
    let lo = 0;
    let hi = 0;
    const keys = [OWED_KEY, ...(block?.references ?? []).map((s) => s.dataKey)];
    for (const row of rows) {
      for (const k of keys) {
        const v = row[k];
        if (typeof v !== "number") continue;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    return buildNiceYAxis(lo, hi);
  }, [rows, block]);

  if (!block || !rows.length || unit == null) {
    return (
      <div className={loadableClass(loading, "chart-grid__col")}>
        <ChartPanelTitleRow title={title} controls={controls} />
        <ChartEmptyState loading={loading} message={i18n.t("charts.noValuationSeries")} />
      </div>
    );
  }

  return (
    <div className={loadableClass(loading, "chart-grid__col")}>
      <ChartPanelTitleRow title={title} controls={controls} />
      <div className="chart-box line-chart-focus-wrap">
        <AppComposedChart
          data={rows}
          animationKey={unit}
          // A bucket in credit (overpaid cards) goes below zero, never over the other buckets.
          stackOffset="sign"
          tooltip={{
            formatValue: (v) => (typeof v === "number" ? formatTooltipValue(v, unit) : "—"),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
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
          <YAxis domain={yAxis.domain} ticks={yAxis.ticks} {...moneyYAxisProps(unit, true, yAxis.ticks)} />
          {gapMarks.areas(rows.map((r) => String(r.as_of_date)), xAxisGranularity, true)}
          <Legend
            itemSorter={null}
            {...chartLegendProps()}
          />
          {/* Recharts stacks in render order, first at the bottom: drawn in reverse, the stack
              reads top-down in page order, so the cards (first) sit between the mortgage's
              edge and the total line. */}
          {[...block.debts].reverse().map((s) => {
            const color = chartStrokeFromRgbTriplet(s.color_rgb);
            return (
              <Area
                key={s.dataKey}
                type="linear"
                stackId="owed"
                dataKey={s.dataKey}
                name={lineName(s)}
                stroke={color}
                fill={color}
                fillOpacity={0.3}
                strokeWidth={1}
                connectNulls
              />
            );
          })}
          <Line
            type="linear"
            dataKey={OWED_KEY}
            name={i18n.t("charts.liabilitiesCoverageOwed")}
            stroke="var(--muted, #94a3b8)"
            strokeDasharray="4 4"
            strokeWidth={1.5}
            dot={false}
            connectNulls
          />
          {block.references.map((s, i) => (
            <Line
              key={s.dataKey}
              type="monotone"
              dataKey={s.dataKey}
              name={lineName(s)}
              stroke={chartStrokeFromRgbTriplet(s.color_rgb)}
              strokeWidth={i === 0 ? 2 : 1.5}
              dot={false}
              connectNulls
            />
          ))}
        </AppComposedChart>
      </div>
    </div>
  );
}

function CoveragePercentView({
  title,
  controls,
  block,
  xAxisGranularity,
  timeRange,
  loading,
  gaps,
}: CoverageChartProps & { block: ProportionalSeriesBlockDto | null | undefined }) {
  const gapMarks = useStatementGapAreas(gaps);
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const series = block?.series ?? EMPTY_SERIES;

  const rows = useMemo(() => {
    if (!block) return [];
    let out: Record<string, string | number | null>[] = block.dates.map((d, i) => {
      const row: Record<string, string | number | null> = { as_of_date: d };
      for (const s of block.series) {
        const v = s.values[i];
        const pct = v == null ? null : v * 100;
        row[s.dataKey] = pct;
        row[drawnKey(s.dataKey)] = pct == null ? null : Math.min(pct, COVERAGE_AXIS_CAP_PCT);
        row[cappedKey(s.dataKey)] = pct != null && pct > COVERAGE_AXIS_CAP_PCT ? COVERAGE_AXIS_CAP_PCT : null;
      }
      return row;
    });
    // Coverage starts with the first debt: drop the dates before it (every series null).
    const first = out.findIndex((row) => block.series.some((s) => typeof row[s.dataKey] === "number"));
    out = first < 0 ? [] : out.slice(first);
    return coverageRowsOnGrain(out, xAxisGranularity, timeRange);
  }, [block, xAxisGranularity, timeRange]);

  const xAxis = useMemo(
    () => resolvePeriodXAxis(extractSortedAsOfDates(rows), xAxisGranularity),
    [rows, xAxisGranularity]
  );

  const yAxis = useMemo(() => {
    // The dashed 100% line is always on the scale.
    let lo = 100;
    let hi = 100;
    for (const row of rows) {
      for (const s of series) {
        const v = row[s.dataKey];
        if (typeof v !== "number") continue;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    return buildNiceYAxis(lo, Math.min(hi, COVERAGE_AXIS_CAP_PCT));
  }, [rows, series]);

  if (!rows.length || !series.length) {
    return (
      <div className={loadableClass(loading, "chart-grid__col")}>
        <ChartPanelTitleRow title={title} controls={controls} />
        <ChartEmptyState loading={loading} message={i18n.t("charts.noValuationSeries")} />
      </div>
    );
  }

  return (
    <div className={loadableClass(loading, "chart-grid__col")}>
      <ChartPanelTitleRow title={title} controls={controls} />
      <div className="chart-box line-chart-focus-wrap">
        <AppComposedChart
          data={rows}
          tooltip={{
            // One row per series, carrying the TRUE value (the drawn one is clamped).
            mapPayload: (payload) =>
              payload.flatMap((e) => {
                const s = series.find((x) => drawnKey(x.dataKey) === e.dataKey);
                if (!s) return [];
                const row = e.payload as Record<string, unknown> | undefined;
                const real = row?.[s.dataKey];
                return [{ ...e, value: typeof real === "number" ? real : undefined }];
              }),
            formatValue: (v) => (typeof v === "number" ? formatPct(v, 1) : "—"),
            formatLabel: (d) => xAxis.formatTooltipTitle(String(d)),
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
            domain={yAxis.domain}
            ticks={yAxis.ticks}
            width={48}
            tick={CHART_TICK_STYLE}
            axisLine={{ stroke: AXIS_LINE_STROKE }}
            tickLine={{ stroke: CHART_TICK_LINE_STROKE }}
            tickFormatter={(v: number) => `${Math.round(v)}%`}
          />
          <ReferenceLine y={100} stroke="var(--chart-ref-line, var(--muted, #94a3b8))" strokeDasharray="4 4" strokeWidth={1} />
          {gapMarks.areas(rows.map((r) => String(r.as_of_date)), xAxisGranularity, true)}
          <Legend
            itemSorter={null}
            {...chartLegendProps()}
          />
          {series.map((s, i) => {
            const stroke = chartStrokeFromRgbTriplet(s.color_rgb);
            const width = i === 0 ? 2 : 1.5;
            return (
              <Line
                key={s.dataKey}
                type="monotone"
                dataKey={drawnKey(s.dataKey)}
                name={lineName(s)}
                stroke={stroke}
                strokeWidth={width}
                dot={false}
                connectNulls
              />
            );
          })}
          {series.map((s, i) => (
            // The clamped run, drawn over the line in a darker shade; segments only (no connectNulls).
            <Line
              key={cappedKey(s.dataKey)}
              type="linear"
              dataKey={cappedKey(s.dataKey)}
              stroke={darkenStroke(chartStrokeFromRgbTriplet(s.color_rgb), CAPPED_DARKEN)}
              strokeWidth={(i === 0 ? 2 : 1.5) + 0.5}
              dot={false}
              legendType="none"
              tooltipType="none"
            />
          ))}
        </AppComposedChart>
      </div>
    </div>
  );
}
