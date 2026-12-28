import { CartesianGrid, Legend, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import { useEffect, useMemo, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import i18n from "../../i18n";
import { formatMoney } from "../../format";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import type { ChartColorPlan, LineSeriesColorInput, ResolvedLineSeriesItem } from "../../chartColors";
import { resolveLineSeriesColors } from "../../chartColors";
import { GROUP_TAB_DEP_TOTAL } from "../../groupTabAggregation";
import type { NetWorthAthDto, TimeseriesBlock } from "../../types";
import { nearestReferenceKey } from "../../chartReferenceLines";
import { clipChartDataToYDomain } from "../../chartTailClip";
import { AppLineChart } from "./AppLineChart";
import { ATH_MARKER_STROKE, renderAthMarker } from "./AthMarker";
import { useChartStyle } from "./chartStyle";
import { LegendSquiggle } from "./roughShapes";
import { isNearAthRow, resolveAthMarkerRow } from "./athMarkerPlacement";
import {
  carryForwardTrailingPendingRows,
  densifyRecordsByCalendarPeriod,
} from "../../chartDensifyTimeSeries";
import { chileTodayYmd } from "../../calendarMonth";
import { clipPointsToTimeRange, type TimeRange } from "../../timeRange";
import { seriesWithWindowData } from "../../chartSeriesWindowPresence";
import { ChartPanelTitleRow } from "./ChartPanelTitleRow";
import { ChartEmptyState, ChartLegendPlaceholder } from "./ChartEmptyState";
import { revealProps, usePointerFeedback } from "../../pointerFeedback";
import { useSuspendableHighlight, type ModifierKeys } from "./suspendableHighlight";
import { loadableClass } from "../ui/Loadable";
import { cn } from "../../cn";
import styles from "./ValuationLineCharts.module.css";
import {
  coerceKeptTrailingZeroMonth,
  prependInitialZeroAnchorsOnBlock,
  valuationDataKeysForInitialZeroAnchors,
} from "../../chartSeriesInitialZeroAnchors";
import {
  AXIS_LINE_STROKE,
  buildNiceYAxis,
  CHART_TICK_STYLE,
  computeRegularMonthXAxisTicks,
  computeRegularYearXAxisTicks,
  extractSortedAsOfDates,
  formatLineChartXTick,
  formatTooltipValue,
  minMaxForKeys,
  RECHARTS_MONEY_CHART_MARGIN,
  moneyYAxisProps,
  DIM_LEGEND_OPACITY,
  type ChartDisplayUnit,
} from "./chartLayout";
import { UNDER_SERIES_Z_INDEX } from "./chartZIndex";
import { useStatementGapAreas } from "./StatementGapAreas";
import {
  ChartTooltipRows,
  dedupeTooltipPayloadPreferVisibleStroke,
  tooltipColorIsVisible,
  type AppTooltipSpec,
} from "./ChartTooltip";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { useStructuralValue } from "../../useStructuralValue";
import { CHART_TICK_LINE_STROKE, chartGridProps, useChartTheme, useLegendPlacement } from "../../chartTheme";
import { TOOLTIP_FONT_SIZE, TOOLTIP_TEXT, TOOLTIP_TEXT_MUTED, TOOLTIP_TEXT_VALUE } from "./ChartTooltip";

function numericCell(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Drop leading months with no cumulative deposits and no valuation, but keep the **last** such month
 * (so the chart starts at the last month “aportes” were still 0, then the first inflow is visible).
 * If there is no positive deposit/valuation in the series, returns the block unchanged.
 *
 * **Deposits vs valuations:** When cumulative deposit lines exist (`depositKeys` non-empty), we still break as soon
 * as **either** a deposit or a valuation is positive. Otherwise a class like Cash & equivalents would hide years of
 * checking / ahorro balances until the first Reserva “aportes” month.
 */
export function trimLeadingInactivePoints(
  block: TimeseriesBlock,
  includeAccumulatedLines: boolean
): TimeseriesBlock {
  const { points, accounts, lines } = block;
  if (!points.length) return block;

  const depositKeys = new Set<string>();
  const valueKeys = new Set<string>();
  if (accounts?.length) {
    for (const a of accounts) {
      valueKeys.add(a.dataKey);
      if (includeAccumulatedLines && a.depositDataKey) depositKeys.add(a.depositDataKey);
    }
  }
  if (lines?.length) {
    for (const ln of lines) valueKeys.add(ln.dataKey);
  }

  let i = 0;
  while (i < points.length) {
    const row = points[i]!;
    let depPositive = false;
    for (const k of depositKeys) {
      if (numericCell(row[k]) > 0) depPositive = true;
    }
    let valPositive = false;
    for (const k of valueKeys) {
      if (numericCell(row[k]) > 0) valPositive = true;
    }
    if (depPositive || valPositive) break;
    i++;
  }

  if (i >= points.length) return block;

  let start = i;
  if (i > 0) {
    const prev = points[i - 1]!;
    let prevDep = false;
    for (const k of depositKeys) {
      if (numericCell(prev[k]) > 0) prevDep = true;
    }
    let prevVal = false;
    for (const k of valueKeys) {
      if (numericCell(prev[k]) > 0) prevVal = true;
    }
    const prevActive = prevDep || prevVal;
    if (prevActive) start = i - 1;
  }
  return { ...block, points: points.slice(start) };
}

/** Clear line focus when the pointer leaves a hit target, unless it moves to another hit line. */
function clearLineHighlightUnlessMovingToHitLine(e: ReactMouseEvent, clear: () => void) {
  const related = e.relatedTarget;
  if (related instanceof Element && related.closest(".line-chart-hit-target")) return;
  clear();
}

interface BlockProps {
  title: string;
  block: TimeseriesBlock;
  displayUnit: ChartDisplayUnit;
  thickKey?: string;
  /** Default h2; use h3 under a category heading */
  titleAs?: "h2" | "h3";
  /** When false, omit “aportes acum.” series (e.g. main dashboard). Default true. */
  includeAccumulatedLines?: boolean;
  /**
   * When true (default), drop long leading flat zeros: start at the last month before cumulative deposits
   * or valuations turn positive (see {@link trimLeadingInactivePoints}).
   */
  trimLeadingInactive?: boolean;
  /** Line colors: dashboard buckets, class-tab palette, or default. */
  colorPlan?: ChartColorPlan;
  /** X-axis tick labels: calendar year, month+year, or daily sessions (ISO tooltip titles). */
  xAxisGranularity?: "month" | "year" | "day";
  /** When set, Y-axis min/max uses only these series (others may render off-scale). */
  yScaleDataKeys?: readonly string[];
  /** Per-surface range for the M/Y clip; omitted = no clip (full history). */
  timeRange?: TimeRange;
  /** Per-surface Período/Rango controls, rendered right-aligned next to the title. */
  controls?: ReactNode;
  /**
   * All-time high of the `thickKey` line AT THIS GRAIN (server-computed; the caller picks the
   * day / month / year peak to match `xAxisGranularity`): drawn as a short vertical tick on the
   * plotted point of that date — no label of its own: the docked tooltip adds an ATH line while the
   * cursor is near that row. Omitted from the render when the Rango clip leaves the peak outside
   * the window.
   */
  athMarker?: NetWorthAthDto | null;
  /** How long the lines' entrance lasts (ms); the chart wrapper does the rest (`chartEntrance.ts`). */
  entranceMs?: number;
  /** No legend under the plot (a page whose chart has one line it names elsewhere); the plot takes its height. */
  hideLegend?: boolean;
  /**
   * The block is a placeholder or held prior data: the panel dims itself and, with nothing to
   * plot, draws an empty chart box instead of the «no valuation series» copy.
   */
  loading?: boolean;
}

const DIM_SWATCH_OPACITY = "var(--chart-dim-opacity, 0.5)";

/** Invisible underlay stroke width — wide hit target (`pointer-events: stroke`). */
const LINE_HIT_STROKE_WIDTH = 24;

/** When a series is focused (line or legend), other lines fade to this opacity. */
// Numbers, not a custom property: a theme's line effects multiply them. Under the `select`
// pointer-feedback trait the other lines are not faded at all.
const DIM_LINE_OPACITY = 0.16;
/** The ATH marker's plotted row, for the tooltip's nearness test and its ATH line. */
type AthTooltipContext = {
  /** Category x (date) of the row carrying the peak, its index in the plotted rows, and the value. */
  ath: { x: string; index: number; value: number };
  /** Row index per plotted date — the tooltip only knows the hovered label. */
  indexByDate: ReadonlyMap<string, number>;
  rowCount: number;
};

/**
 * Footer line under the tooltip rows while the cursor is near the peak: a bar glyph like the
 * marker, the peak's date framed like the tooltip title, and its value. Bright on the peak's
 * own row, muted on the neighbouring ones — a marker that sits under a dozen daily rows would
 * otherwise be nearly impossible to hover exactly.
 */
function AthTooltipFooter({
  ctx,
  exact,
  displayUnit,
  xAxisGranularity,
}: {
  ctx: AthTooltipContext;
  exact: boolean;
  displayUnit: ChartDisplayUnit;
  xAxisGranularity: "month" | "year" | "day";
}) {
  const date =
    xAxisGranularity === "day" ? ctx.ath.x : formatLineChartXTick(ctx.ath.x, xAxisGranularity);
  const muted = exact ? TOOLTIP_TEXT : TOOLTIP_TEXT_MUTED;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--space-4)",
        marginTop: "var(--space-3)",
        paddingTop: "var(--space-3)",
        borderTop: "1px solid var(--chart-tooltip-divider, #334155)",
        fontSize: TOOLTIP_FONT_SIZE,
      }}
    >
      <svg width={4} height={12} aria-hidden style={{ flexShrink: 0 }}>
        <rect x={1} y={0} width={2} height={12} fill={ATH_MARKER_STROKE} />
      </svg>
      <span style={{ color: muted }}>{i18n.t("charts.athTooltip", { date })}</span>
      <span style={{ color: muted }}>:</span>
      <span className="mono" style={{ color: exact ? TOOLTIP_TEXT : TOOLTIP_TEXT_VALUE, fontWeight: exact ? 600 : 400 }}>
        {formatTooltipValue(ctx.ath.value, displayUnit)}
      </span>
    </div>
  );
}

/** Docked-tooltip rows with legend focus dim (value + aportes of the focused account stay bright). */
function lineSeriesTooltipRenderContent({
  displayUnit,
  xAxisGranularity,
  focusColorIndex,
  seriesByDataKey,
  athTooltip,
}: {
  displayUnit: ChartDisplayUnit;
  xAxisGranularity: "month" | "year" | "day";
  focusColorIndex: number | null;
  seriesByDataKey: ReadonlyMap<string, ResolvedLineSeriesItem>;
  /** Present when an ATH marker is plotted in the window (see {@link AthTooltipFooter}). */
  athTooltip: AthTooltipContext | null;
}): NonNullable<AppTooltipSpec["renderContent"]> {
  return ({ label, payload }) => {
    const dim = focusColorIndex != null;
    const fmt = (raw: unknown): string => {
      const v = typeof raw === "number" ? raw : raw == null ? Number.NaN : Number(raw);
      return Number.isFinite(v) ? formatTooltipValue(v, displayUnit) : "—";
    };
    // Merge each aportes-acum. companion into its account's row — one line per account:
    // `cuenta : TOTAL (acumulado)`, the acumulado dimmer. Companions whose value series is
    // absent from this payload keep their own row.
    const subValueByParentKey = new Map<string, string>();
    const mainEntries: typeof payload = [];
    for (const entry of payload) {
      const dataKey = String(entry.dataKey ?? "");
      const parentKey = seriesByDataKey.get(dataKey)?.depositFor;
      if (parentKey && payload.some((p) => String(p.dataKey ?? "") === parentKey)) {
        // Wrapper parens carry the "companion" meaning, so a negative acumulado uses an
        // explicit minus — accounting-style `($…)` inside `(…)` would make positive and
        // negative aportes indistinguishable.
        const raw = entry.value;
        const v = typeof raw === "number" ? raw : raw == null ? Number.NaN : Number(raw);
        const inner = !Number.isFinite(v) ? "—" : v < 0 ? `-${fmt(Math.abs(v))}` : fmt(v);
        subValueByParentKey.set(parentKey, `(${inner})`);
        continue;
      }
      mainEntries.push(entry);
    }
    // Rows sort by this date's balance, descending (the Total tops the list simply by
    // being the largest); valueless rows sink to the bottom.
    const numericValue = (raw: unknown): number => {
      const v = typeof raw === "number" ? raw : raw == null ? Number.NaN : Number(raw);
      return Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY;
    };
    mainEntries.sort((a, b) => numericValue(b.value) - numericValue(a.value));
    const rows = mainEntries.map((entry) => {
      const dataKey = String(entry.dataKey ?? "");
      const meta = seriesByDataKey.get(dataKey);
      const isHi = focusColorIndex != null && meta?.colorIndex === focusColorIndex;
      return {
        key: dataKey,
        name: String(entry.name ?? meta?.name ?? dataKey),
        value: fmt(entry.value),
        subValue: subValueByParentKey.get(dataKey),
        swatchColor: tooltipColorIsVisible(entry.color) ? String(entry.color) : (meta?.stroke ?? "#94a3b8"),
        dim: dim && !isHi,
        emphasized: isHi,
      };
    });
    // Day view: the point IS a calendar day — title with the ISO date (repo date convention).
    const title =
      xAxisGranularity === "day"
        ? String(label)
        : formatLineChartXTick(String(label), xAxisGranularity);
    const hoverIndex = athTooltip ? athTooltip.indexByDate.get(String(label)) : undefined;
    const footer =
      athTooltip && hoverIndex != null && isNearAthRow(hoverIndex, athTooltip.ath.index, athTooltip.rowCount) ? (
        <AthTooltipFooter
          ctx={athTooltip}
          exact={hoverIndex === athTooltip.ath.index}
          displayUnit={displayUnit}
          xAxisGranularity={xAxisGranularity}
        />
      ) : undefined;
    return <ChartTooltipRows title={title} rows={rows} footer={footer} />;
  };
}

function buildRawLineSeries(block: TimeseriesBlock, includeAccumulatedLines: boolean): LineSeriesColorInput[] {
  const raw: LineSeriesColorInput[] = [];
  if (block.accounts?.length) {
    block.accounts.forEach((a: (typeof block.accounts)[number] & { name_i18n_params?: Record<string, string> }, i) => {
      raw.push({
        dataKey: a.dataKey,
        name: a.name_i18n_key ? i18n.t(a.name_i18n_key, a.name_i18n_params) : a.name,
        colorIndex: i,
        color_rgb: a.color_rgb,
      });
      if (includeAccumulatedLines && a.depositDataKey) {
        const depName =
          a.depositDataKey === GROUP_TAB_DEP_TOTAL
            ? i18n.t("charts.groupAccumulatedDeposits")
            : a.deposit_series_name?.trim() || i18n.t("charts.accumulatedDeposits");
        raw.push({
          dataKey: a.depositDataKey,
          name: depName,
          colorIndex: i,
          isDeposit: true,
          depositFor: a.dataKey,
        });
      }
    });
  }
  const seenDataKeys = new Set(raw.map((r) => r.dataKey));
  const nAccounts = block.accounts?.length ?? 0;
  for (let j = 0; j < (block.lines?.length ?? 0); j++) {
    const ln = block.lines![j]!;
    if (seenDataKeys.has(ln.dataKey)) continue;
    seenDataKeys.add(ln.dataKey);
    raw.push({
      dataKey: ln.dataKey,
      name:
        ln.level_currency != null && ln.level_amount != null
          ? formatMoney({ value: ln.level_amount, currency: ln.level_currency }, { digits: 0 })
          : ln.name_i18n_key
            ? i18n.t(ln.name_i18n_key)
            : ln.name,
      colorIndex: nAccounts + j,
      color_rgb: ln.color_rgb,
      isReferenceOverlay: ln.valueSeriesType === "reference",
      ...(ln.level_currency ? { levelCurrency: ln.level_currency } : {}),
    });
  }
  return raw;
}

function InteractiveLegend({
  series,
  focusColorIndex,
  onEnter,
  onLeave,
  onPin,
  pinnedKey,
}: {
  series: ResolvedLineSeriesItem[];
  /** When set, legend item and lines with this `colorIndex` stay bright (value + aportes for same account). */
  focusColorIndex: number | null;
  onEnter: (dataKey: string, e: ModifierKeys) => void;
  onLeave: (dataKey: string | null) => void;
  /** Under `select`: the press that lights an entry and keeps it lit; `null` puts it out. */
  onPin: (dataKey: string | null, e: ModifierKeys) => void;
  pinnedKey: string | null;
}) {
  const feedback = usePointerFeedback();
  // A legend gone from under the pointer or the focus gets no leave or blur.
  useEffect(() => () => onLeave(null), [onLeave]);
  // Faint references (USD milestones) stay out of the legend: they are context, named in the tooltip.
  const visible = series.filter((s) => !s.isDeposit && !s.isFaintReference);
  // Hand-drawn chart styles: the swatch is a squiggle in the chart's pen.
  const sketched = useChartStyle() !== "plain";
  if (visible.length === 0) return null;
  const dim = focusColorIndex != null;
  return (
    // A press on the room between the entries puts a pinned one out (the keyboard's way is Escape).
    // react-doctor-disable-next-line react-doctor/click-events-have-key-events
    <div
      className={cn("line-chart-legend", styles.legend)}
      onClick={feedback === "select" ? (e) => { if (e.target === e.currentTarget) onPin(null, e); } : undefined}
    >
      {visible.map((s) => {
        const color = s.stroke;
        const isHi = focusColorIndex != null && s.colorIndex === focusColorIndex;
        const faded = dim && !isHi;
        const isDerivedDash =
          s.dataKey === "invested" ||
          s.dataKey === "available" ||
          s.dataKey === "all_available" ||
          s.dataKey.startsWith("ref:");
        const legBase = isDerivedDash ? 1.5 : 2;
        return (
          <button
            key={s.dataKey}
            type="button"
            data-track="legend"
            {...revealProps(
              feedback,
              {
                onPointerEnter: (e: ModifierKeys) => onEnter(s.dataKey, e),
                // The entry clears its own highlight: a legend placed over the plot is left without
                // leaving the chart box. Only its own: a press on another entry blurs this one after
                // that one lit.
                onPointerLeave: () => onLeave(s.dataKey),
                onPointerCancel: () => onLeave(s.dataKey),
                onBlur: () => onLeave(s.dataKey),
              },
              (e) => onPin(s.dataKey, e)
            )}
            aria-pressed={feedback === "select" ? pinnedKey === s.dataKey : undefined}
            style={{ opacity: faded ? DIM_LEGEND_OPACITY : 1 }}
          >
            <svg width={18} height={10} aria-hidden className={styles.legendSwatch}>
              {sketched ? (
                <LegendSquiggle color={color} w={18} h={10} width={isHi ? 2.2 : 1.6} opacity={faded ? 0.5 : 1} />
              ) : (
              <line
                x1={0}
                y1={5}
                x2={18}
                y2={5}
                stroke={color}
                strokeWidth={isHi ? (isDerivedDash ? Math.max(legBase * 1.35, legBase + 0.85) : 3.5) : legBase}
                opacity={
                  faded
                    ? DIM_SWATCH_OPACITY
                    : s.dataKey === "all_available" || s.dataKey.includes("disponible_total")
                      ? 0.6
                      : isDerivedDash
                        ? 0.8
                        : 1
                }
              />
              )}
            </svg>
            <span
              className={cn(
                styles.legendName,
                focusColorIndex != null && isHi && styles.legendNameHighlighted
              )}
            >
              {s.name}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function LineChartPanel({
  title,
  block,
  displayUnit,
  thickKey,
  titleAs = "h2",
  includeAccumulatedLines = true,
  trimLeadingInactive = true,
  colorPlan,
  xAxisGranularity = "month",
  yScaleDataKeys,
  timeRange: timeRangeProp,
  controls,
  athMarker,
  entranceMs,
  hideLegend = false,
  loading,
}: BlockProps) {
  const chartTheme = useChartTheme(); // the axis gutter and tick sizes follow the theme too
  const timeRange = timeRangeProp ?? "total";
  const feedback = usePointerFeedback();
  const {
    highlightedKey,
    enter: enterHighlight,
    leave: leaveHighlight,
    resync: resyncHighlight,
    pin: pinHighlight,
    pinnedKey,
  } = useSuspendableHighlight();
  const blockPlotted = useMemo(
    () => (trimLeadingInactive ? trimLeadingInactivePoints(block, includeAccumulatedLines) : block),
    [block, includeAccumulatedLines, trimLeadingInactive]
  );
  const compactAxis = useIsNarrowViewport();
  const legendBelow = useLegendPlacement() === "below";
  // Global range clip (M/Y views; daily payloads arrive range-sized from the server). When the
  // clip removes leading history, the zero anchors are skipped — a left-edge dive to 0 would
  // misread as "the account started here".
  const { blockRanged, rangeClipped } = useMemo(() => {
    if (xAxisGranularity === "day") return { blockRanged: blockPlotted, rangeClipped: false };
    const points = clipPointsToTimeRange(blockPlotted.points, timeRange);
    if (points.length === blockPlotted.points.length)
      return { blockRanged: blockPlotted, rangeClipped: false };
    return { blockRanged: { ...blockPlotted, points }, rangeClipped: true };
  }, [blockPlotted, timeRange, xAxisGranularity]);
  const blockWithAnchors = useMemo(
    () => (rangeClipped ? blockRanged : prependInitialZeroAnchorsOnBlock(blockRanged, xAxisGranularity)),
    [blockRanged, rangeClipped, xAxisGranularity]
  );
  const valuationKeys = useMemo(
    () => valuationDataKeysForInitialZeroAnchors(blockWithAnchors),
    [blockWithAnchors]
  );
  // Tail clip lives in the server payload build (`timeseriesTailClip.ts`): sold-out series
  // arrive pre-nulled and `chart_end_ymd` bounds the x-axis when everything ends early.
  const chartData = useMemo(() => {
    const points = blockWithAnchors.points;
    const densified = densifyRecordsByCalendarPeriod(points, {
      granularity: xAxisGranularity,
      dateKey: "as_of_date",
      fillMissing: "null_all",
      extendThroughYmd: block.chart_end_ymd ?? chileTodayYmd(),
    });
    // Day/month/year turned before fresh data loaded: the extension bucket past the last
    // real row carries that row forward (flat pending tail) instead of plunging to a
    // fabricated 0 — the coercion below only flips nulls, so carried keys are untouched
    // and ended series (null/kept-zero at the last row) still end.
    const lastRealYmd = points.length
      ? String(points[points.length - 1]!.as_of_date ?? "").trim()
      : "";
    const carried =
      block.chart_end_ymd || !lastRealYmd
        ? densified
        : carryForwardTrailingPendingRows(densified, lastRealYmd);
    return coerceKeptTrailingZeroMonth(carried, valuationKeys);
  }, [blockWithAnchors.points, xAxisGranularity, valuationKeys, block.chart_end_ymd]);
  const { decimalSeparator } = useDisplayPreferences();
  const series = useMemo(
    () => resolveLineSeriesColors(buildRawLineSeries(blockWithAnchors, includeAccumulatedLines), colorPlan),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- i18n.language, decimalSeparator: labels translate and format at render (no cached t()).
    [blockWithAnchors, includeAccumulatedLines, colorPlan, i18n.language, decimalSeparator]
  );

  // Series that ended before the window starts arrive all-null and draw nothing — drop them from
  // the render so the legend and tooltip only list what is actually plotted. Presence is read from
  // the range-clipped points BEFORE the zero anchors, which are synthetic left-edge padding.
  const visibleSeries = useMemo(
    () => seriesWithWindowData(series, blockRanged.points),
    [series, blockRanged.points]
  );

  const seriesByDataKey = useMemo(
    () => new Map(visibleSeries.map((s) => [s.dataKey, s] as const)),
    [visibleSeries]
  );

  const tailClippedKeys = block.tail_clipped_keys;
  // The days a total lacks a card's debt (`cards/cardDebtGaps.ts`).
  const cardDebtGaps = useStatementGapAreas(block.card_debt_gaps, "cardDebt");

  // ATH marker: the grid row that carries the peak day at this granularity (exact day / its
  // month / its year), or none when the Rango clip left it out of the window.
  const athPlacement = useMemo(() => {
    if (!athMarker || !Number.isFinite(athMarker.value)) return null;
    const row = resolveAthMarkerRow(chartData, athMarker.as_of_date, xAxisGranularity);
    return row ? { x: row.x, index: row.index, value: athMarker.value } : null;
  }, [athMarker, chartData, xAxisGranularity]);

  // Faint reference lines (USD milestones) never stretch the axis: they are context, drawn only
  // where they fall inside the data's range.
  const yScale = useMemo(() => {
    const yScaleKeySet = new Set(yScaleDataKeys);
    const scaleSeries =
      yScaleDataKeys?.length && yScaleDataKeys.length > 0
        ? visibleSeries.filter((s) => yScaleKeySet.has(s.dataKey))
        : visibleSeries.filter((s) => !s.isFaintReference);
    const { min, max } = minMaxForKeys(chartData, scaleSeries.map((s) => s.dataKey));
    // App-wide rule: a value axis starts at 0 (non-negative series) or spans it (mixed-sign);
    // a padded band around the data range would read a flat holding as a wild swing.
    return buildNiceYAxis(min, max);
  }, [chartData, visibleSeries, yScaleDataKeys]);

  // The reference lines the theme draws: all of them, or the one nearest the thick line.
  const drawnSeries = useMemo(() => {
    if (chartTheme.referenceLines === "all" || !thickKey) return visibleSeries;
    const references = visibleSeries.filter((s) => s.isFaintReference).map((s) => s.dataKey);
    const nearest = nearestReferenceKey(chartData, thickKey, references, yScale.domain);
    return visibleSeries.filter((s) => !s.isFaintReference || s.dataKey === nearest);
  }, [visibleSeries, chartData, thickKey, yScale.domain, chartTheme.referenceLines]);

  const clipPlotToYDomain = Boolean(yScaleDataKeys?.length);
  const lineCurveType = clipPlotToYDomain ? "linear" : "monotone";

  const builtPlotChartData = useMemo(() => {
    const clipKeys = clipPlotToYDomain
      ? visibleSeries.map((s) => s.dataKey)
      : visibleSeries.filter((s) => s.isFaintReference).map((s) => s.dataKey);
    if (!clipKeys.length) return chartData;
    return clipChartDataToYDomain(chartData, clipKeys, yScale.domain);
  }, [chartData, visibleSeries, yScale.domain, clipPlotToYDomain]);
  // The rows the chart draws: an unchanged row keeps its object across refetches.
  const plotChartData = useStructuralValue(builtPlotChartData);

  // Tooltip nearness to the peak works in plotted-row indices (the tooltip only knows the
  // hovered label); the plot rows are the densified grid, so index distance is x distance.
  const thickSeriesForAth = thickKey ? seriesByDataKey.get(thickKey) : undefined;
  const athTooltip = useMemo((): AthTooltipContext | null => {
    if (!athPlacement || !thickSeriesForAth) return null;
    const indexByDate = new Map<string, number>();
    plotChartData.forEach((r, i) => indexByDate.set(String(r.as_of_date ?? ""), i));
    return {
      ath: athPlacement,
      indexByDate,
      rowCount: plotChartData.length,
    };
  }, [athPlacement, plotChartData, thickSeriesForAth]);

  const xAxisTicks = useMemo(() => {
    const dates = extractSortedAsOfDates(chartData);
    if (xAxisGranularity === "year") {
      return computeRegularYearXAxisTicks(dates);
    }
    return computeRegularMonthXAxisTicks(dates, { includeLastDataPoint: false });
  }, [chartData, xAxisGranularity]);

  const hasPlot = chartData.length > 0 && visibleSeries.length > 0;

  if (!hasPlot) {
    return (
      <div className={loadableClass(loading, "chart-grid__col")}>
        {title ? <ChartPanelTitleRow title={title} titleAs={titleAs} controls={controls} /> : null}
        <ChartEmptyState
          loading={loading}
          message={i18n.t("charts.noValuationSeries")}
          legend={
            hideLegend ? undefined : visibleSeries.length > 0 ? (
              <InteractiveLegend series={visibleSeries} focusColorIndex={null} onEnter={() => {}} onLeave={() => {}} onPin={() => {}} pinnedKey={null} />
            ) : (
              <ChartLegendPlaceholder />
            )
          }
        />
      </div>
    );
  }

  const focusColorIndex =
    highlightedKey == null
      ? null
      : (visibleSeries.find((x) => x.dataKey === highlightedKey)?.colorIndex ?? null);

  const legendEl = hideLegend ? null : (
    <InteractiveLegend
      series={visibleSeries}
      focusColorIndex={focusColorIndex}
      onEnter={enterHighlight}
      onLeave={leaveHighlight}
      onPin={pinHighlight}
      pinnedKey={pinnedKey}
    />
  );
  const chartMargin = RECHARTS_MONEY_CHART_MARGIN;
  const athEl =
    athPlacement && thickSeriesForAth
      ? renderAthMarker({
          x: athPlacement.x,
          y: athPlacement.value,
          opacity:
            feedback !== "select" && focusColorIndex != null && thickSeriesForAth.colorIndex !== focusColorIndex ? DIM_LINE_OPACITY : 1,
        })
      : null;

  return (
    <div className={loadableClass(loading, "chart-grid__col")}>
      {title ? <ChartPanelTitleRow title={title} titleAs={titleAs} controls={controls} /> : null}
      {/* Below the plot (the default placement) the legend is HTML under it, never measured by Recharts: Recharts reads a legend's
          size from its on-screen box, which a transform (the demo's tilted About preview) shrinks,
          and kept that size until the legend next changed — the plot came out taller tilted and
          shrank after the move. The plot area takes what the legend leaves, by layout. */}
      <div
        className={cn(
          "chart-box chart-box--legend line-chart-focus-wrap",
        )}
        onPointerLeave={() => leaveHighlight(null)}
        onPointerMove={resyncHighlight}
      >
        <div className="line-chart-plot">
        <AppLineChart
          data={plotChartData}
          // A held payload turning into the new unit's tweens like data arriving.
          animationKey={displayUnit}
          entranceMs={entranceMs}
          // The ATH marker waits for most of the lines' entrance (the peak is usually near the
          // right edge, so it lands as the wipe gets there).
          afterEntrance={athEl}
          tailClippedKeys={tailClippedKeys}
          margin={chartMargin}
          tooltip={{
            formatValue: (v) => formatTooltipValue(v, displayUnit),
            // A reference level fixed in the displayed currency (US$ milestones in USD) would only
            // repeat its own name; in any other unit it says what the level is worth that day.
            mapPayload: (payload) =>
              dedupeTooltipPayloadPreferVisibleStroke(payload).filter(
                (e) => seriesByDataKey.get(String(e.dataKey))?.levelCurrency !== displayUnit
              ),
            renderContent: lineSeriesTooltipRenderContent({
              displayUnit,
              xAxisGranularity,
              focusColorIndex,
              seriesByDataKey,
              athTooltip,
            }),
          }}
        >
            {cardDebtGaps.areas(plotChartData.map((r) => String(r.as_of_date)), xAxisGranularity, true)}
            <CartesianGrid {...chartGridProps("#334155", 0.35)} />
            {legendBelow || legendEl == null ? null : <Legend content={() => legendEl} />}
            {yScale.showZeroReference ? (
              <ReferenceLine y={0} stroke={AXIS_LINE_STROKE} strokeWidth={1} zIndex={UNDER_SERIES_Z_INDEX} />
            ) : null}
            <XAxis
              dataKey="as_of_date"
              type="category"
              {...(xAxisTicks ? { ticks: xAxisTicks } : {})}
              tick={CHART_TICK_STYLE}
              axisLine={{ stroke: AXIS_LINE_STROKE }}
              tickLine={{ stroke: CHART_TICK_LINE_STROKE }}
              tickFormatter={(d: string) => formatLineChartXTick(String(d), xAxisGranularity)}
            />
            <YAxis
              domain={yScale.domain}
              ticks={yScale.ticks}
              // No allowDataOverflow: every plotted value already lies inside the domain (the
              // scaled series define it, everything else goes through clipChartDataToYDomain), and
              // with it Recharts clips each Line to the exact plot rect — which cut half the
              // stroke off the last segment, ending on the right edge (a day's move read faint).
              {...moneyYAxisProps(displayUnit, compactAxis, yScale.ticks)}
            />
            {(() => {
              // Faint references (USD milestones) take no hover: their values still reach the
              // tooltip through the visible line, but hovering them never highlights them.
              const hitLines = visibleSeries.filter((s) => !s.isFaintReference).map((s) => (
                <Line
                  key={`${s.dataKey}__hit`}
                  type={lineCurveType}
                  dataKey={s.dataKey}
                  name={s.name}
                  stroke="transparent"
                  strokeOpacity={1}
                  strokeWidth={LINE_HIT_STROKE_WIDTH}
                  dot={false}
                  activeDot={false}
                  isAnimationActive={false}
                  connectNulls
                  legendType="none"
                  className="line-chart-hit-target"
                  style={{ pointerEvents: "stroke" }}
                  // Under `select` a resting pointer lights nothing: the legend's press does.
                  onPointerEnter={feedback === "select" ? undefined : (_curve, e) => enterHighlight(s.dataKey, e)}
                  // Pointer, not mouse: a mouseleave fires after the next element's pointerenter,
                  // and would clear the highlight a legend entry over the plot had just set.
                  onPointerLeave={(_curve, e) => {
                    if (e) {
                      clearLineHighlightUnlessMovingToHitLine(e, () => leaveHighlight(null));
                    } else {
                      leaveHighlight(null);
                    }
                  }}
                />
              ));
              const visLines = drawnSeries.map((s) => {
                const isDep = Boolean(s.isDeposit);
                const dimOthers = focusColorIndex != null && s.colorIndex !== focusColorIndex;
                const isLiquidityRefLine =
                  colorPlan?.kind === "group-tab" &&
                  colorPlan.groupSlug === "liabilities" &&
                  (s.dataKey === "available" ||
                    s.dataKey === "all_available" ||
                    s.dataKey.startsWith("ref:"));
                const isThinDerivedLine =
                  (colorPlan?.kind === "dashboard-overview" && s.dataKey === "invested") ||
                  isLiquidityRefLine;
                const isRefOverlay = Boolean(s.isReferenceOverlay);
                const isFaintRef = Boolean(s.isFaintReference);
                const stroke = (isFaintRef ? chartTheme.referenceStroke : null) ?? s.stroke;
                const baseW = isDep
                  ? 1.15
                  : isFaintRef
                    ? (chartTheme.referenceWidth ?? 1)
                    : isRefOverlay
                    ? 1.25
                    : isThinDerivedLine
                      ? 1.5
                      : thickKey && s.dataKey === thickKey
                        ? 3
                        : 2;
                const baseOpacity = isDep
                  ? 0.8
                  : isFaintRef
                    ? 0.3
                    : isRefOverlay
                    ? 0.55
                    : s.dataKey === "all_available" || s.dataKey.includes("disponible_total")
                      ? 0.6
                      : isThinDerivedLine
                        ? 0.8
                        : 1;
                const strokeOpacity =
                  dimOthers && feedback !== "select" ? DIM_LINE_OPACITY : (chartTheme.lineOpacity ?? baseOpacity);
                const isHi = focusColorIndex != null && s.colorIndex === focusColorIndex;
                const strokeWidth = isHi ? Math.max(baseW * 1.35, baseW + 0.85) : baseW;
                return (
                  <Line
                    key={`${s.dataKey}__vis`}
                    type={lineCurveType}
                    dataKey={s.dataKey}
                    name={s.name}
                    stroke={stroke}
                    strokeOpacity={strokeOpacity}
                    dot={false}
                    strokeWidth={strokeWidth}
                    // On a dense daily grid today's move fits in a fraction of a pixel, so the
                    // curve ends almost vertical and a butt cap, square to that end, leaves a
                    // wedge of background at the last point. A round cap covers it. Dashed
                    // overlays keep butt caps, so their dashes keep their length.
                    strokeLinecap={isRefOverlay ? undefined : "round"}
                    // Under `select` nothing else fades, so the picked line alone carries the choice. As a style,
                    // which a theme's fixed line width (an attribute) does not override.
                    style={{ pointerEvents: "none", strokeWidth: isHi && feedback === "select" ? 3 : undefined }}
                    connectNulls
                    legendType={isDep ? "none" : "plainline"}
                    strokeDasharray={isFaintRef ? (chartTheme.referenceDash ?? "6 4") : isRefOverlay ? "6 4" : undefined}
                    className={isFaintRef ? "line-chart-reference" : undefined}
                  />
                );
              });
              return [...hitLines, ...visLines];
            })()}
        </AppLineChart>
        </div>
        {legendBelow ? legendEl : null}
      </div>
    </div>
  );
}
