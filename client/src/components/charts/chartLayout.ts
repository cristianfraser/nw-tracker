import { formatCompactMoney, formatCurrency, formatPct } from "../../format";
import { formatDayMonthShortLabel, formatMonthYearShortLabel } from "../../formatDateLabel";
import { CHART_AXIS_STROKE, CHART_TICK_LINE_STROKE, chartFontSize, getChartTheme } from "../../chartTheme";

/** A chart's money unit: a currency code (`clp`, `usd`, `eur`, …). */
export type ChartDisplayUnit = string;

/**
 * Recharts cartesian margins. `left` and `right` are 0: the chart spans its columns edge to edge. Y-axis
 * label room comes from the axis `width` (`moneyYAxisProps`), so the widest label starts at the content
 * edge, flush with the chart title.
 */
export const RECHARTS_MONEY_CHART_MARGIN = { top: 8, right: 0, left: 0, bottom: 0 } as const;

/** Match default axis / tick stroke on dark charts (see YAxis/XAxis axisLine usage). */
export const AXIS_LINE_STROKE = CHART_AXIS_STROKE;

/** Shared `tick={…}` style for X/Y axes across all charts. */
export const CHART_TICK_STYLE = { fontSize: 11, fill: "var(--chart-tick-text, #94a3b8)" } as const;

/** When a series is focused, other legend/tooltip rows fade to this opacity. */
export const DIM_LEGEND_OPACITY = "var(--chart-dim-opacity, 0.32)";

export function formatAxisValue(v: number, unit: ChartDisplayUnit, compact = false, step?: number) {
  if (compact) return formatCompactMoney(v, unit, step);
  return formatCurrency(v, unit);
}

/** Smallest distance between two ticks: what a short label has to resolve. */
export function smallestTickStep(ticks: readonly number[]): number | undefined {
  const gaps = ticks.slice(1).map((t, i) => t - ticks[i]!);
  return gaps.length ? Math.min(...gaps) : undefined;
}

/** Recharts' Y-axis tick line and the gap between it and the label (its `tickSize` / `tickMargin` defaults). */
const Y_AXIS_TICK_SIZE_PX = 6;
const Y_AXIS_TICK_MARGIN_PX = 2;

let tickMeasureContext: CanvasRenderingContext2D | null | undefined;

/**
 * Rendered width of a tick label at the tick font (`--chart-font`, set on axis labels in charts.css).
 * Outside a browser (unit tests) it estimates from the character count.
 */
function tickLabelWidthPx(label: string): number {
  const theme = getChartTheme();
  const size = chartFontSize(CHART_TICK_STYLE.fontSize, theme);
  if (tickMeasureContext === undefined) {
    tickMeasureContext = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  }
  if (!tickMeasureContext) return label.length * size * 0.6;
  tickMeasureContext.font = `${size}px ${theme.fontFamily}`;
  return tickMeasureContext.measureText(label).width;
}

/**
 * Y-axis gutter that fits the axis's own labels: the widest formatted tick, plus the tick line and
 * its gap. Recharts right-aligns the labels in the gutter, so any width beyond this is empty space
 * between the chart's left edge and the labels.
 */
export function yAxisWidthForTicks(ticks: readonly number[], unit: ChartDisplayUnit, compact = false): number {
  const step = smallestTickStep(ticks);
  const widest = Math.max(0, ...ticks.map((v) => tickLabelWidthPx(formatAxisValue(v, unit, compact, step))));
  return Math.ceil(widest + Y_AXIS_TICK_SIZE_PX + Y_AXIS_TICK_MARGIN_PX);
}

/** Y-axis gutter for already-formatted labels: the widest label, plus the tick line and its gap. */
export function yAxisWidthForLabels(labels: readonly string[]): number {
  const widest = Math.max(0, ...labels.map((l) => tickLabelWidthPx(l)));
  return Math.ceil(widest + Y_AXIS_TICK_SIZE_PX + Y_AXIS_TICK_MARGIN_PX);
}

/** Decimals of a percent tick label, from the tick step (fractions: 0.05 = 5%). */
function percentTickFractionDigits(ticks: readonly number[]): 0 | 1 | 2 {
  const [first, second] = ticks;
  if (first === undefined || second === undefined) return 1;
  const stepPct = Math.abs(second - first) * 100;
  if (stepPct >= 1) return 0;
  return stepPct >= 0.1 ? 1 : 2;
}

/**
 * Y axis of a return chart whose values are fractions (0.05 = 5%): the ticks are fractions from
 * {@link buildNiceYAxis}, shown as percents. The percent counterpart of {@link moneyYAxisProps}.
 */
export function percentYAxisProps(ticks: readonly number[]) {
  const digits = percentTickFractionDigits(ticks);
  const label = (v: number) => formatPct(v * 100, digits);
  return {
    width: yAxisWidthForLabels(ticks.map(label)),
    tick: CHART_TICK_STYLE,
    axisLine: { stroke: AXIS_LINE_STROKE },
    tickLine: { stroke: CHART_TICK_LINE_STROKE },
    tickFormatter: (v: number) => label(v),
  } as const;
}

/**
 * Every money Y axis in the app. Charts spread this and add only what genuinely differs
 * (`domain`, `ticks`, `allowDataOverflow`) — the tick styling, axis stroke, gutter width and
 * the compact/desktop formatting rule live here, so a currency, breakpoint or style change
 * touches one function instead of eleven charts.
 *
 * The gutter is sized from `ticks`, the ticks the chart passes to the axis
 * ({@link yAxisWidthForTicks}). A chart that leaves its ticks to Recharts omits them and gets
 * Recharts' own `width="auto"`, which measures the labels after they render.
 *
 * `compact` comes from `useIsNarrowViewport()` at the call site — this module stays hook-free
 * so it remains plain unit-testable functions.
 */
export function moneyYAxisProps(unit: ChartDisplayUnit, compact = false, ticks?: readonly number[]) {
  const step = ticks && smallestTickStep(ticks);
  return {
    width: ticks ? yAxisWidthForTicks(ticks, unit, compact) : ("auto" as const),
    tick: CHART_TICK_STYLE,
    axisLine: { stroke: AXIS_LINE_STROKE },
    tickLine: { stroke: CHART_TICK_LINE_STROKE },
    tickFormatter: (v: number) => formatAxisValue(v, unit, compact, step),
  } as const;
}

export function formatTooltipValue(v: number, unit: ChartDisplayUnit) {
  return formatCurrency(v, unit);
}

/** Min and max across the given data keys (finite numbers only). */
export function minMaxForKeys(
  points: readonly Record<string, string | number | null>[],
  keys: readonly string[]
): { min: number; max: number } {
  let minV = Infinity;
  let maxV = -Infinity;
  for (const row of points) {
    for (const k of keys) {
      const v = row[k];
      if (typeof v === "number" && Number.isFinite(v)) {
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
      }
    }
  }
  if (!Number.isFinite(minV)) return { min: 0, max: 0 };
  return { min: minV, max: maxV };
}

/**
 * "Pretty" tick step: 1, 2, 5, or 10 × 10^k (same family as 5×10^n style scales).
 *
 * The mantissa rounds **up** to the next nice value so tick counts stay ≤ target — except the wide 5→10 gap,
 * which is split at its geometric mean √50 ≈ 7.07 instead of at 5. A rough mantissa just above 5 (e.g. 5.07
 * for a US$xxxk max at 6 divisions) would otherwise jump to a ·10 step and overshoot the axis top by nearly
 * 2× (US$xxxk for a US$xxxk series); with the split it keeps the tighter ·5 step (50k → top 350k). This is
 * magnitude-based, not currency-gated: it only bites where the mantissa lands in (5, 7.07], so large-CLP
 * charts (whose mantissas sit elsewhere) are unaffected while the smaller US$ scale gets the finer step.
 */
function niceYStep(roughStep: number): number {
  if (!Number.isFinite(roughStep) || roughStep <= 0) return 1;
  const exp = Math.floor(Math.log10(roughStep));
  const f = roughStep / 10 ** exp;
  const m = f <= 1 ? 1 : f <= 2 ? 2 : f <= Math.SQRT2 * 5 ? 5 : 10; // √50 = 5·√2 ≈ 7.07
  return m * 10 ** exp;
}

function buildTickList(y0: number, y1: number, step: number): number[] {
  const out: number[] = [];
  let t = Math.floor(y0 / step) * step;
  if (t < y0 - step * 1e-9) t += step;
  let guard = 0;
  while (t <= y1 + step * 1e-9 && guard++ < 400) {
    out.push(t);
    t += step;
  }
  return out.length > 0 ? out : [y0, y1];
}

/**
 * Inserts ticks at multiples of `unit` inside the (0, 5·unit) low band, keeping the coarse ticks.
 * Applied only when the coarse step lies in [unit, 5·unit]: a coarser axis (yearly rollups) would
 * squeeze the band into the plot floor, and a finer one already resolves it.
 */
function withFineLowBandTicks(ticks: number[], step: number, y1: number, unit: number): number[] {
  if (step < unit || step > 5 * unit) return ticks;
  const merged = new Set(ticks);
  for (let k = 1; k < 5; k++) {
    const t = unit * k;
    if (t <= y1) merged.add(t);
  }
  return [...merged].sort((a, b) => a - b);
}

/**
 * Y domain and explicit ticks with round steps, spanning the data it is given. **A chart that draws
 * bars or a fill down to zero passes 0 in its range** (`Math.min(0, min)`), since their length is
 * the value; one that draws only lines passes the data's own range.
 * `showZeroReference` asks for a horizontal line at y = 0, when that value lies on the scale.
 *
 * `minStep` is the finest step the axis's labels can tell apart (1 for money axes, which print
 * whole units).
 *
 * `fineUnit` adds fine ticks at multiples of a fixed unit inside the (0, 5·unit) low band on top
 * of the sparse range-derived steps (see `withFineLowBandTicks`) — e.g. 1M CLP on the expenses
 * chart, where typical monthly spend clusters under 4M: −5M, 0, 1M, 2M, 3M, 4M, 5M, 10M.
 */
export function buildNiceYAxis(
  minData: number,
  maxData: number,
  options?: { fineUnit?: number; minStep?: number }
): {
  domain: [number, number];
  ticks: number[];
  showZeroReference: boolean;
} {
  const lo = Math.min(minData, maxData);
  const hi = Math.max(minData, maxData);

  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { domain: [0, 1], ticks: [0, 0.5, 1], showZeroReference: false };
  }
  if (lo === hi && hi === 0) {
    return { domain: [0, 1], ticks: [0, 0.25, 0.5, 0.75, 1], showZeroReference: false };
  }
  if (lo === hi) {
    const pad = Math.abs(hi) * 0.08 || 1;
    return buildNiceYAxis(lo - pad, hi + pad, options);
  }

  const targetDivisions = 6;
  const step = Math.max(options?.minStep ?? 0, niceYStep((hi - lo) / targetDivisions));

  if (lo >= 0) {
    const y0 = Math.floor(lo / step) * step;
    const y1 = Math.ceil(hi / step) * step;
    let ticks = buildTickList(y0, y1, step);
    // The fine ticks fill the band just over zero, so they need a scale that reaches it.
    if (options?.fineUnit && y0 === 0) ticks = withFineLowBandTicks(ticks, step, y1, options.fineUnit);
    return { domain: [y0, y1], ticks, showZeroReference: y0 === 0 };
  }

  const y1 = Math.ceil(hi / step) * step;
  // Bottom: hug the data floor instead of always snapping down to a full −step multiple. A shallow dip
  // below zero (e.g. −2.5M under a 50M step) would otherwise open a −50M gap. We clear the min by a small
  // pad scaled to the negative extent, but never rise above the nice −step floor — so a *deep* dip still
  // lands its bottom tick on a round value (no regression on symmetric charts). `buildTickList` places
  // ticks on nice multiples ≥ y0, so below-zero ticks appear only where the data actually reaches them.
  const niceFloor = Math.floor(lo / step) * step;
  const y0 = Math.max(niceFloor, lo - Math.abs(lo) * 0.08);
  let ticks = buildTickList(y0, y1, step);
  if (options?.fineUnit) ticks = withFineLowBandTicks(ticks, step, y1, options.fineUnit);
  const showZeroReference = y0 < 0 && y1 > 0;
  return { domain: [y0, y1], ticks, showZeroReference };
}

/**
 * Y-axis with a padded band around the data range, for the Rates page and the groceries inflation
 * index. Every value chart (valuations, flows, P/L, prices) uses `buildNiceYAxis` instead. When
 * `minData >= 0`, the domain never extends below 0 (padding only shrinks toward zero).
 */
export function buildNiceYAxisPositiveBand(
  minData: number,
  maxData: number,
  options?: { targetDivisions?: number; padRatio?: number }
): { domain: [number, number]; ticks: number[] } {
  const targetDivisions = Math.max(4, Math.min(8, options?.targetDivisions ?? 6));
  const padRatio = options?.padRatio ?? 0.045;
  const dataLo = Math.min(minData, maxData);
  const dataHi = Math.max(minData, maxData);
  const nonNegative = dataLo >= 0;
  let lo = dataLo;
  let hi = dataHi;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { domain: [0, 1], ticks: [0, 0.5, 1] };
  }
  if (lo === hi) {
    const w = Math.max(Math.abs(hi) * 0.02, Number.EPSILON * 1e6);
    lo = nonNegative ? Math.max(0, lo - w) : lo - w;
    hi += w;
  }
  const span = hi - lo;
  const pad = Math.max(span * padRatio, 1e-9);
  const yLo = nonNegative ? Math.max(0, lo - pad) : lo - pad;
  const yHi = hi + pad;
  const spanP = yHi - yLo;
  const roughStep = spanP / Math.max(2, targetDivisions - 1);
  let step = niceYStep(roughStep);
  let y0 = Math.floor(yLo / step) * step;
  let y1 = Math.ceil(yHi / step) * step;
  let ticks = buildTickList(y0, y1, step);
  let guard = 0;
  while (ticks.length > 9 && guard++ < 12) {
    step = niceYStep(step * 2);
    y0 = Math.floor(yLo / step) * step;
    y1 = Math.ceil(yHi / step) * step;
    ticks = buildTickList(y0, y1, step);
  }
  if (nonNegative) {
    y0 = Math.max(0, y0);
    ticks = ticks.filter((t) => t >= 0);
    if (y0 === 0 && ticks.length > 0 && ticks[0]! > 0) ticks = [0, ...ticks];
  }
  return { domain: [y0, y1], ticks };
}

export function formatLineChartXTick(
  d: string,
  granularity: "month" | "year" | "day"
): string {
  if (granularity === "year") {
    const y = d.slice(0, 4);
    return /^\d{4}$/.test(y) ? y : d;
  }
  // Day view keeps month-boundary axis ticks (tooltips carry the exact ISO day).
  return formatMonthYearShortLabel(d);
}

/** Month index 0 = Jan 0000 in UTC month arithmetic (y*12 + (m-1)). */
function ymdToMonthIndex(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(ymd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (!Number.isFinite(y) || mo < 1 || mo > 12) return null;
  return y * 12 + (mo - 1);
}

function yearFromYmd(ymd: string): number | null {
  const m = /^(\d{4})-\d{2}-\d{2}$/.exec(ymd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  return Number.isFinite(y) ? y : null;
}

/**
 * Prefer January (the marker reads as the start of year `year`); December only for years with no
 * January row (year-end-row series). Head years need January — a mid-year series start is covered
 * by the first-data-point push instead, avoiding adjacent markers like `dic 17` + `ene 18`.
 */
function findYearBoundaryDate(
  datesAsc: string[],
  year: number,
  firstYear: number
): string | undefined {
  const jan = datesAsc.find((d) => d.startsWith(`${year}-01`));
  if (jan) return jan;
  if (year === firstYear) return undefined;
  const decRows = datesAsc.filter((d) => d.startsWith(`${year}-12`));
  if (decRows.length > 0) return decRows[decRows.length - 1]!;
  return datesAsc.find((d) => d.startsWith(`${year}-`));
}

type XAxisTickOpts = { minTickCount?: number; maxTickCount?: number; includeLastDataPoint?: boolean };

/** First index ≥ `i0` that is a multiple of `stride` — the phase every stride walk starts from. */
function firstAlignedIndex(i0: number, stride: number): number {
  return Math.ceil(i0 / stride) * stride;
}

/** Number of stride-aligned indices (multiples of `stride`) inside `[i0, i1]`. */
function alignedTickCount(i0: number, i1: number, stride: number): number {
  const first = firstAlignedIndex(i0, stride);
  return first > i1 ? 0 : 1 + Math.floor((i1 - first) / stride);
}

/**
 * Multi-year X-axis ticks at **January (December for year-end-row series)** — one marker per
 * calendar year when possible — then the first/last series dates only when there is room under
 * `maxTickCount`. A stride of N > 1 years is phased on round years (multiples of N: 2018, 2020,
 * … for 2; 2015, 2020, … for 5), never on whatever year the series happens to start in.
 */
function computeYearBoundaryXAxisTicks(datesAsc: string[], opts?: XAxisTickOpts): string[] | undefined {
  const minT = Math.max(2, opts?.minTickCount ?? 4);
  const maxT = Math.max(minT, opts?.maxTickCount ?? 12);
  if (datesAsc.length === 0) return undefined;
  if (datesAsc.length === 1) return [datesAsc[0]!];

  const y0 = yearFromYmd(datesAsc[0]!);
  const y1 = yearFromYmd(datesAsc[datesAsc.length - 1]!);
  if (y0 == null || y1 == null) return undefined;
  const span = y1 - y0;
  if (span <= 0) return [datesAsc[0]!];

  let yearStep = 1;
  let found = false;
  for (const s of [12, 10, 8, 6, 5, 4, 3, 2, 1]) {
    const n = alignedTickCount(y0, y1, s);
    if (n >= minT && n <= maxT) {
      yearStep = s;
      found = true;
      break;
    }
  }
  if (!found && 1 + span > maxT) {
    yearStep = Math.max(1, Math.ceil(span / (maxT - 1)));
  }

  const ticks: string[] = [];
  const push = (d: string | undefined) => {
    if (d && !ticks.includes(d)) ticks.push(d);
  };
  for (let y = firstAlignedIndex(y0, yearStep); y <= y1; y += yearStep) {
    push(findYearBoundaryDate(datesAsc, y, y0));
  }

  const firstD = datesAsc[0]!;
  const lastD = datesAsc[datesAsc.length - 1]!;
  if (ticks.length < maxT) push(firstD);
  if (opts?.includeLastDataPoint !== false && ticks.length < maxT) push(lastD);

  ticks.sort((a, b) => a.localeCompare(b));
  return ticks.length ? ticks : undefined;
}

/** Unique `as_of_date` values, sorted ascending (YYYY-MM-DD). */
export function extractSortedAsOfDates(points: { as_of_date?: string | null }[]): string[] {
  const seen = new Set<string>();
  for (const p of points) {
    const d = String(p.as_of_date ?? "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) seen.add(d);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/**
 * X-axis tick values at **even calendar month strides phased on January** — every stride divides
 * 12, so a 4-month stride reads ene/may/sep whatever month the series starts in (a walk from the
 * first data point would read abr/ago/dic for a series starting in April), and labels are evenly
 * spaced in time instead of Recharts’ uneven category sampling. Strides of a year or more hand off
 * to the year-boundary ticks.
 *
 * @param opts.includeLastDataPoint When true (default), append the final series date if absent so the
 *   last month is labeled (e.g. P/L combo). When false (valuation lines), omit it so the last tick stays
 *   stride-aligned (e.g. Jun 2025 every 12 months) instead of a short tail month (May 2026).
 */
export function computeRegularMonthXAxisTicks(
  datesAsc: string[],
  opts?: { minTickCount?: number; maxTickCount?: number; includeLastDataPoint?: boolean }
): string[] | undefined {
  const minT = Math.max(2, opts?.minTickCount ?? 8);
  const maxT = Math.max(minT, opts?.maxTickCount ?? 14);
  if (datesAsc.length === 0) return undefined;
  if (datesAsc.length === 1) return [datesAsc[0]!];

  const i0 = ymdToMonthIndex(datesAsc[0]!);
  const i1 = ymdToMonthIndex(datesAsc[datesAsc.length - 1]!);
  if (i0 == null || i1 == null) return undefined;
  const span = i1 - i0;
  if (span <= 0) return [datesAsc[0]!];

  // Divisors of 12 only (9 and 18 would drift off January year over year).
  let step = 1;
  let found = false;
  for (const s of [48, 36, 24, 12, 6, 4, 3, 2, 1]) {
    const n = alignedTickCount(i0, i1, s);
    if (n >= minT && n <= maxT) {
      step = s;
      found = true;
      break;
    }
  }
  if (!found && 1 + span > maxT) {
    step = Math.max(1, Math.ceil(span / (maxT - 1)));
  }

  if (step >= 12) {
    return computeYearBoundaryXAxisTicks(datesAsc, {
      minTickCount: minT,
      maxTickCount: maxT,
      includeLastDataPoint: opts?.includeLastDataPoint,
    });
  }

  const ticks: string[] = [];
  for (let t = firstAlignedIndex(i0, step); t <= i1; t += step) {
    const y = Math.floor(t / 12);
    const m0 = t % 12;
    const prefix = `${y}-${String(m0 + 1).padStart(2, "0")}`;
    const row = datesAsc.find((d) => d.startsWith(prefix));
    if (row) {
      if (ticks.length === 0 || ticks[ticks.length - 1] !== row) ticks.push(row);
    } else {
      const boundary = `${prefix}-01`;
      const row2 = datesAsc.find((d) => d >= boundary);
      if (row2 && (ticks.length === 0 || ticks[ticks.length - 1] !== row2)) ticks.push(row2);
    }
  }
  if (opts?.includeLastDataPoint !== false) {
    const lastD = datesAsc[datesAsc.length - 1]!;
    if (!ticks.includes(lastD)) ticks.push(lastD);
  }
  return ticks.length ? ticks : undefined;
}

/** Year-end rows (`YYYY-12-31`): ticks every N calendar years for readable density. */
export function computeRegularYearXAxisTicks(
  datesAsc: string[],
  opts?: { minTickCount?: number; maxTickCount?: number; includeLastDataPoint?: boolean }
): string[] | undefined {
  return computeYearBoundaryXAxisTicks(datesAsc, opts);
}

/** Day strides that read as round intervals on a calendar-day axis. */
const DAY_TICK_STRIDES = [1, 2, 3, 5, 7, 10, 14, 21, 28, 35, 42, 56, 70, 91, 120] as const;

/**
 * Month strides that read as round intervals when a daily axis is labelled by month — divisors
 * or multiples of 12, so phasing on the month index keeps every January (and, past a year,
 * round years) on the axis.
 */
const MONTH_TICK_STRIDES = [1, 2, 3, 4, 6, 12, 24, 36, 60, 120] as const;

/** Take every `stride`-th entry anchored on the LAST one, so the newest day is always labelled. */
function thinFromEnd<T>(items: readonly T[], stride: number): T[] {
  const out: T[] = [];
  for (let i = items.length - 1; i >= 0; i -= stride) out.unshift(items[i]!);
  return out;
}

/**
 * Ticks for a dense **calendar-day** grid.
 *
 * Preferred form: **the first day of each month** (thinned to every Nth month, phased on January,
 * when the window is long), labelled `jul 25` — evenly spaced in calendar terms and
 * self-explanatory, instead of the arbitrary days an every-N-days stride lands on
 * (`jul 23, ago 27, oct 1, …`).
 *
 * A window too short to contain `minMonthTicks` month starts (30d/60d ranges) falls back to a
 * whole-day stride with day-precision labels (`withDay: true`), since one or two month boundaries
 * would leave the axis nearly unlabelled.
 */
export function computeRegularDayXAxisTicks(
  datesAsc: string[],
  opts?: { maxTickCount?: number; minMonthTicks?: number }
): { ticks: string[] | undefined; withDay: boolean } {
  const maxT = Math.max(2, opts?.maxTickCount ?? 12);
  const minMonthTicks = Math.max(2, opts?.minMonthTicks ?? 3);
  if (datesAsc.length === 0) return { ticks: undefined, withDay: false };
  if (datesAsc.length === 1) return { ticks: [datesAsc[0]!], withDay: true };

  const monthFirsts = datesAsc.filter((d) => d.slice(8, 10) === "01");
  if (monthFirsts.length >= minMonthTicks) {
    const monthIndexes = monthFirsts.map((d) => ymdToMonthIndex(d));
    const phased = (stride: number) =>
      monthFirsts.filter((_, i) => monthIndexes[i] != null && monthIndexes[i]! % stride === 0);
    let ticks = phased(MONTH_TICK_STRIDES[MONTH_TICK_STRIDES.length - 1]!);
    for (const s of MONTH_TICK_STRIDES) {
      const candidate = phased(s);
      if (candidate.length <= maxT) {
        ticks = candidate;
        break;
      }
    }
    return { ticks, withDay: false };
  }

  const n = datesAsc.length;
  let stride = DAY_TICK_STRIDES[DAY_TICK_STRIDES.length - 1]!;
  for (const s of DAY_TICK_STRIDES) {
    if (Math.ceil(n / s) <= maxT) {
      stride = s;
      break;
    }
  }
  const ticks = thinFromEnd(datesAsc, stride);
  return { ticks, withDay: true };
}

/**
 * X-axis ticks + label/tooltip formatters for a period chart. Day grids get day-spaced ticks with
 * date labels and ISO tooltip titles (the repo date convention); month/year keep their existing
 * boundary ticks and labels. Shared so the flows charts can't drift from each other.
 */
export function resolvePeriodXAxis(
  datesAsc: string[],
  granularity: "month" | "year" | "day"
): {
  ticks: string[] | undefined;
  formatTick: (d: string) => string;
  formatTooltipTitle: (d: string) => string;
} {
  if (granularity === "day") {
    const { ticks, withDay } = computeRegularDayXAxisTicks(datesAsc);
    return {
      ticks,
      formatTick: (d) => (withDay ? formatDayMonthShortLabel(d) : formatMonthYearShortLabel(d)),
      formatTooltipTitle: (d) => d,
    };
  }
  return {
    ticks:
      granularity === "year"
        ? computeRegularYearXAxisTicks(datesAsc)
        : computeRegularMonthXAxisTicks(datesAsc),
    formatTick: (d) => formatLineChartXTick(d, granularity),
    formatTooltipTitle: (d) => formatLineChartXTick(d, granularity),
  };
}

/**
 * X value for the "current period" dotted reference line: the plotted date whose calendar
 * day/month/year (per `granularity`) contains `todayYmd`. Returns null when the current period
 * has no plotted date — or when it is the LAST one: a marker hugging the right edge conveys
 * nothing, the line is only informative when future buckets extend the axis past it.
 */
export function currentPeriodRefX(
  sortedDatesAsc: readonly string[],
  granularity: "month" | "year" | "day",
  todayYmd: string
): string | null {
  const prefixLen = granularity === "day" ? 10 : granularity === "month" ? 7 : 4;
  const target = todayYmd.slice(0, prefixLen);
  const idx = sortedDatesAsc.findIndex((d) => d.slice(0, prefixLen) === target);
  if (idx < 0 || idx === sortedDatesAsc.length - 1) return null;
  return sortedDatesAsc[idx]!;
}
