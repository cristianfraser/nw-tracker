import { useMemo } from "react";
import { Bar, Legend, Line, XAxis, YAxis } from "recharts";
import { chileTodayYmd } from "../../calendarMonth";
import { useTranslation } from "../../i18n";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import type { CcHistorialChartPoint as CcHistorialChartRow } from "../../types";
import { rollupCcHistorialChartYearly } from "../../ccYearlyRollup";
import { formatMoney } from "../../format";
import { formatCardBilling } from "../../formatNative";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { AppComposedChart } from "./AppComposedChart";
import { ChartEmptyState } from "./ChartEmptyState";
import { athTooltipIndexTolerance } from "./athMarkerPlacement";
import { useStatementGapAreas } from "./StatementGapAreas";
import { renderPeriodRefLine } from "./PeriodRefLine";
import { placedBarShape } from "./roughShapes";
import {
  buildNiceYAxis,
  computeRegularMonthXAxisTicks,
  formatLineChartXTick,
  RECHARTS_MONEY_CHART_MARGIN,
  moneyYAxisProps,
  AXIS_LINE_STROKE as AXIS_STROKE,
} from "./chartLayout";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { loadableClass } from "../ui/Loadable";
import { CHART_TICK_LINE_STROKE, chartLegendProps, seriesColor, useChartTheme } from "../../chartTheme";

const CUPO_STROKE = seriesColor("installment-debt", "#f472b6");
const BALANCE_TOTAL_STROKE = seriesColor("deposit", "#38bdf8");

/**
 * The stacked facturación bar, bottom to top (one amber hue, the cuotas its darkest shade); the
 * tooltip lists it top to bottom, like the chart reads.
 */
const BAR_SEGMENTS = [
  {
    dataKey: "facturado_rest",
    labelKey: "accountDetail.creditCard.chartFacturado",
    fill: seriesColor("billed", "#d97706"),
  },
  {
    dataKey: "facturado_cuotas",
    labelKey: "accountDetail.creditCard.chartFacturadoCuotas",
    fill: seriesColor("billed-installments", "#a14e10"),
  },
  {
    dataKey: "other_streams_total",
    labelKey: "accountDetail.creditCard.chartFacturadoOtherStreams",
    fill: seriesColor("billed-other", "#fbbf24"),
  },
] as const;

function unifiedMinMax(points: CcHistorialChartRow[]) {
  let minV = 0;
  let maxV = 0;
  for (const row of points) {
    // Credit-card balances are debts (≥ 0); a rare negative month is an artifact, so the lines
    // never stretch the axis below zero for a single outlier.
    for (const v of [row.cupo_en_cuotas, row.balance_total]) {
      if (typeof v === "number" && Number.isFinite(v)) maxV = Math.max(maxV, v);
    }
    // stackOffset="sign": positive segments stack above zero, a negative one (a month whose
    // credits outweighed its únicos) below — real data, so the axis reaches it.
    let up = 0;
    let down = 0;
    for (const v of [row.facturado_cuotas, row.facturado_rest, row.other_streams_total]) {
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      if (v >= 0) up += v;
      else down += v;
    }
    maxV = Math.max(maxV, up);
    minV = Math.min(minV, down);
  }
  return { min: minV, max: Math.max(maxV, 1) };
}

/** Day-mode bar width: a day's band is a fraction of a pixel at wide ranges. */
const DAILY_BAR_PX = 6;

type BarShapeProps = Parameters<Parameters<typeof placedBarShape>[0]>[0];

/**
 * Day mode: each segment drawn at a fixed width centred on its day. Recharts shrinks a fixed
 * `barSize` to the category band, which at 3a is under a pixel. Recharts calls the shape for
 * every day, bar or not — an empty day draws nothing (its stroked zero-height rect would paint
 * the gap colour along the baseline).
 */
function dailyBarGeometry({ x = 0, y = 0, width = 0, height = 0, ...rest }: BarShapeProps): BarShapeProps | null {
  if (height === 0) return null;
  return {
    ...rest,
    x: x + width / 2 - DAILY_BAR_PX / 2,
    y: Math.min(y, y + height),
    width: DAILY_BAR_PX,
    height: Math.abs(height),
  };
}

const dailyBarSegment = placedBarShape(dailyBarGeometry, (props) => {
  const placed = dailyBarGeometry(props);
  if (placed == null) return null;
  return (
    <rect
      className="recharts-rectangle"
      x={placed.x}
      y={placed.y}
      width={placed.width}
      height={placed.height}
      fill={placed.fill}
    />
  );
});

export function CcInstallmentHistoryChart({
  rows,
  openBillingMonth,
  dailyRows,
  period,
  loading,
  billingCurrency,
  statementGaps,
}: {
  rows: CcHistorialChartRow[];
  openBillingMonth?: string | null;
  /** Day-period rows (`month` = ISO date): the lines, with each facturación's bar on its close day. */
  dailyRows?: CcHistorialChartRow[] | null;
  /** Per-surface período (from the page's paired CC control). */
  period: "day" | "month" | "year";
  /**
   * The rows are a placeholder or held prior data: the chart dims itself, and with no rows it
   * draws an empty chart box at the chart's size instead of the «no historial» line.
   */
  loading?: boolean;
  /** The card's (or group's) `billing_currency`: every bar and line figure is in it. */
  billingCurrency: string;
  /** The days no statement answers for (server `statement_gaps`): hatched, and the lines stop there. */
  statementGaps?: readonly StatementGapSpanDto[];
}) {
  const gaps = useStatementGapAreas(statementGaps);
  useChartTheme(); // the axis gutter and tick sizes follow the theme
  const { t } = useTranslation();
  const compactAxis = useIsNarrowViewport();
  const isYearly = period === "year";
  const isDailyMode = period === "day" && (dailyRows?.length ?? 0) > 0;
  const displayRows = useMemo(
    () => (isDailyMode ? dailyRows! : isYearly ? rollupCcHistorialChartYearly(rows, statementGaps) : rows),
    [rows, statementGaps, isYearly, isDailyMode, dailyRows]
  );
  const dayTicks = useMemo(
    () =>
      isDailyMode
        ? computeRegularMonthXAxisTicks(
            displayRows.map((r) => r.month),
            { includeLastDataPoint: false }
          )
        : undefined,
    [isDailyMode, displayRows]
  );
  // Day mode: a bar is a few pixels on a sub-pixel day grid, so the tooltip lists the bars within
  // a dozen pixels of cursor travel, not just the hovered day's.
  const dailyBarLookup = useMemo(() => {
    if (!isDailyMode) return null;
    const indexByDay = new Map(displayRows.map((r, i) => [r.month, i] as const));
    const barIndices = displayRows.flatMap((r, i) => (r.facturado_total != null ? [i] : []));
    return { indexByDay, barIndices, tolerance: athTooltipIndexTolerance(displayRows.length) };
  }, [isDailyMode, displayRows]);
  const periodLabel = (ym: string) =>
    isDailyMode ? ym : isYearly ? ym.slice(0, 4) : formatYearMonthLabel(ym);
  const currentYm = chileTodayYmd().slice(0, 7);
  // Yearly buckets are keyed YYYY-12, so the marker lands on the year containing the ref month.
  const refMonth = isYearly
    ? `${(openBillingMonth ?? currentYm).slice(0, 4)}-12`
    : openBillingMonth ?? currentYm;
  // Either marker hides when its x is the LAST plotted point — a line hugging the right edge
  // conveys nothing; it only informs when future (projected) buckets extend the axis past it.
  const lastX = displayRows.at(-1)?.month ?? null;
  const showCurrentMonthLine =
    !isDailyMode && refMonth !== lastX && displayRows.some((r) => r.month === refMonth);
  // Daily view: mark today, where the real owed walk ends and the plan projection begins.
  const todayYmd = chileTodayYmd();
  const showDailyTodayLine =
    isDailyMode && todayYmd !== lastX && displayRows.some((r) => r.month === todayYmd);
  const yScale = useMemo(() => {
    const { min, max } = unifiedMinMax(displayRows);
    return buildNiceYAxis(min, max);
  }, [displayRows]);

  if (rows.length === 0) {
    // Same box (size and margin) as the real chart, so nothing jumps when the rows arrive.
    if (loading) {
      return <ChartEmptyState loading message="" boxStyle={{ height: 280 }} />;
    }
    return <p className="muted empty">{t("accountDetail.creditCard.historialEmpty")}</p>;
  }

  const tooltipBars = (label: string, row: CcHistorialChartRow): CcHistorialChartRow[] => {
    if (!dailyBarLookup) return row.facturado_total != null || row.facturado_incomplete ? [row] : [];
    const at = dailyBarLookup.indexByDay.get(label);
    if (at == null) return [];
    return dailyBarLookup.barIndices
      .filter((i) => Math.abs(i - at) <= dailyBarLookup.tolerance)
      .map((i) => displayRows[i]!);
  };

  // The total, then its segments top to bottom as the stack reads.
  const renderBarLines = (bar: CcHistorialChartRow) => (
    <>
      <div>
        {t("accountDetail.creditCard.colTotalFacturado")}:{" "}
        <span className="mono">{bar.facturado_total != null ? formatCardBilling(bar.facturado_total, billingCurrency) : "—"}</span>
        {bar.facturado_incomplete ? <span className="muted"> {t("accountDetail.creditCard.facturadoIncomplete")}</span> : null}
      </div>
      <div style={{ paddingLeft: "var(--space-6)" }}>
        {bar.other_streams_total != null ? (
          <div>
            {t("accountDetail.creditCard.chartFacturadoOtherStreams")}:{" "}
            <span className="mono">
              {bar.other_streams != null
                ? `${bar.other_streams.map((f) => formatMoney({ value: f.amount, currency: f.currency })).join(" · ")} (${formatCardBilling(bar.other_streams_total, billingCurrency)})`
                : formatCardBilling(bar.other_streams_total, billingCurrency)}
            </span>
          </div>
        ) : null}
        {bar.facturado_cuotas != null ? (
          <div>
            {t("accountDetail.creditCard.chartFacturadoCuotas")}: <span className="mono">{formatCardBilling(bar.facturado_cuotas, billingCurrency)}</span>
          </div>
        ) : null}
        {bar.facturado_rest != null ? (
          <div>
            {t("accountDetail.creditCard.chartFacturado")}: <span className="mono">{formatCardBilling(bar.facturado_rest, billingCurrency)}</span>
          </div>
        ) : null}
      </div>
    </>
  );

  return (
    <div
      className={loadableClass(loading, "chart-box line-chart-focus-wrap")}
      style={{ height: 280 }}
    >
        <AppComposedChart
          data={displayRows}
          margin={{ ...RECHARTS_MONEY_CHART_MARGIN, bottom: 4 }}
          stackOffset="sign"
          tooltip={{
            formatValue: (v) => formatCardBilling(v, billingCurrency),
            renderContent: ({ label, payload }) => {
              const d = payload[0]?.payload as CcHistorialChartRow | undefined;
              if (!d) return null;
              const bars = tooltipBars(String(label), d);
              return (
                <div style={{ fontSize: "var(--chart-tooltip-font-size, 12px)" }}>
                  <div style={{ marginBottom: "var(--space-3)", fontWeight: 600 }}>{periodLabel(String(label))}</div>
                  <div>
                    {t("accountDetail.creditCard.saldoTotal")}:{" "}
                    <span className="mono">{d.balance_total != null ? formatCardBilling(d.balance_total, billingCurrency) : "—"}</span>
                  </div>
                  <div>
                    {t("accountDetail.creditCard.colCupoEnCuotas")}:{" "}
                    <span className="mono">{d.cupo_en_cuotas != null ? formatCardBilling(d.cupo_en_cuotas, billingCurrency) : "—"}</span>
                  </div>
                  {bars.map((bar) => (
                    <div key={bar.month} style={{ marginTop: "var(--space-3)" }}>
                      {isDailyMode ? (
                        <div style={{ fontWeight: 600 }}>
                          {t("accountDetail.creditCard.tooltipCloseOn", { date: bar.month })}
                        </div>
                      ) : null}
                      {renderBarLines(bar)}
                    </div>
                  ))}
                </div>
              );
            },
            cursor: true,
          }}
        >
          <XAxis
            dataKey="month"
            type="category"
            tick={{ fontSize: 10, fill: "var(--chart-tick-text, #94a3b8)" }}
            tickFormatter={(ym: string) =>
              isDailyMode ? formatLineChartXTick(String(ym), "day") : periodLabel(String(ym))
            }
            axisLine={{ stroke: AXIS_STROKE }}
            tickLine={{ stroke: CHART_TICK_LINE_STROKE }}
            {...(isDailyMode ? { ticks: dayTicks } : { interval: "preserveStartEnd" as const })}
          />
          <YAxis
            domain={yScale.domain}
            ticks={yScale.ticks}
            {...moneyYAxisProps(billingCurrency, compactAxis, yScale.ticks)}
          />
          <Legend
            itemSorter={null}
            {...chartLegendProps(6)}
          />
          {gaps.areas(displayRows.map((r) => r.month), isDailyMode ? "day" : isYearly ? "year" : "month")}
          {showCurrentMonthLine
            ? renderPeriodRefLine({
                x: refMonth,
                label: t(
                  isYearly
                    ? "accountDetail.creditCard.historialCurrentYear"
                    : openBillingMonth
                      ? "accountDetail.creditCard.historialOpenMonth"
                      : "accountDetail.creditCard.historialCurrentMonth"
                ),
              })
            : null}
          {showDailyTodayLine
            ? renderPeriodRefLine({
                x: todayYmd,
                label: t("accountDetail.creditCard.historialProjectionStart"),
              })
            : null}
          {BAR_SEGMENTS.map((segment) => (
            <Bar
              key={segment.dataKey}
              dataKey={segment.dataKey}
              name={t(segment.labelKey)}
              fill={segment.fill}
              stackId="facturado"
              className="cc-facturado-segment"
              {...(isDailyMode
                ? { shape: dailyBarSegment }
                : { maxBarSize: 32 })}
            />
          ))}
          <Line
            type="monotone"
            dataKey="cupo_en_cuotas"
            name={t("accountDetail.creditCard.colCupoEnCuotas")}
            stroke={CUPO_STROKE}
            strokeWidth={2}
            dot={isDailyMode ? false : { r: 2.5, fill: CUPO_STROKE }}
            connectNulls={!gaps.any}
          />
          <Line
            type="monotone"
            dataKey="balance_total"
            name={t("accountDetail.creditCard.saldoTotal")}
            stroke={BALANCE_TOTAL_STROKE}
            strokeWidth={2}
            dot={isDailyMode ? false : { r: 2.5, fill: BALANCE_TOTAL_STROKE }}
            connectNulls={!gaps.any}
          />
        </AppComposedChart>
    </div>
  );
}
