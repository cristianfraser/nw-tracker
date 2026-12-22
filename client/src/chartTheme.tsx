/**
 * The charts' theme tokens (`styles/tokens.css`, the contract block's «charts» rows).
 *
 * Colours and most styles stay in CSS: a chart writes `var(--chart-x, <its own value>)` into an
 * SVG attribute or a rule, so an unset token keeps the site's look. What JS has to know as a value
 * (a font size Recharts lays ticks out with, the font the axis gutter is measured in, the traits)
 * is read here, once per theme, and nowhere else.
 *
 * No Recharts import: `chartLayout.ts` is imported by eager UI.
 */
import { useSyncExternalStore } from "react";

export type ChartCurve = "smooth" | "linear" | "step";

export type ChartTheme = {
  /** `--chart-font-size` / `--chart-font-size-sm` in px; null = each site's own size. */
  fontSize: number | null;
  fontSizeSm: number | null;
  /** The font of axis labels and hand-drawn chart text, as a canvas `font` takes it. */
  fontFamily: string;
  /** `--chart-bg` or `--chart-frame` is set: the plot area gets a box (`PlotFrame`). */
  plotBox: boolean;
  /** `--chart-area-opacity` / `--chart-line-width`; null = each series' own. */
  areaOpacity: number | null;
  lineWidth: number | null;
  curve: ChartCurve;
  animation: boolean;
  /** Where the floating tooltip sits; `follow` (under the hovered point) is the only one so far. */
  tooltipPlacement: "follow";
};

function oneOf<T extends string>(name: string, raw: string, values: readonly T[]): T {
  if (raw === "") return values[0]!;
  if ((values as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`chartTheme: ${name} is «${raw}», expected one of ${values.join(", ")}`);
}

function numberToken(name: string, raw: string, unit: "px" | ""): number | null {
  if (raw === "") return null;
  const n = Number(unit && raw.endsWith(unit) ? raw.slice(0, -unit.length) : raw);
  if (!Number.isFinite(n)) throw new Error(`chartTheme: ${name} is «${raw}», expected a number${unit && ` of ${unit}`}`);
  return n;
}

/** The theme from a custom property reader (the root element's computed style). */
export function readChartTheme(get: (name: string) => string): ChartTheme {
  const read = (name: string) => get(name).trim();
  return {
    fontSize: numberToken("--chart-font-size", read("--chart-font-size"), "px"),
    fontSizeSm: numberToken("--chart-font-size-sm", read("--chart-font-size-sm"), "px"),
    fontFamily: read("--chart-font") || read("--font-figures"),
    plotBox: read("--chart-bg") !== "" || read("--chart-frame") !== "",
    areaOpacity: numberToken("--chart-area-opacity", read("--chart-area-opacity"), ""),
    lineWidth: numberToken("--chart-line-width", read("--chart-line-width"), ""),
    curve: oneOf("--chart-curve", read("--chart-curve"), ["smooth", "linear", "step"]),
    animation: oneOf("--chart-animation", read("--chart-animation"), ["on", "off"]) === "on",
    tooltipPlacement: oneOf("--chart-tooltip-placement", read("--chart-tooltip-placement"), ["follow"]),
  };
}

/** Outside a browser (unit tests): the theme with no token set. */
const UNSET_THEME = readChartTheme(() => "");

let cached: { key: string; theme: ChartTheme } | null = null;
let fontEpoch = 0;

/** The current theme. The same object until `<html data-theme>` changes or a web font arrives. */
export function getChartTheme(): ChartTheme {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return UNSET_THEME;
  const key = `${document.documentElement.dataset.theme ?? ""}|${fontEpoch}`;
  if (cached?.key !== key) {
    const style = getComputedStyle(document.documentElement);
    cached = { key, theme: readChartTheme((name) => style.getPropertyValue(name)) };
  }
  return cached.theme;
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

if (typeof document !== "undefined") {
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(notify).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  // Text measured before a web font arrived was measured in the fallback: measure again.
  document.fonts?.addEventListener("loadingdone", () => {
    fontEpoch += 1;
    notify();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** {@link getChartTheme}, rendering again on a theme change. Every chart that draws calls it. */
export function useChartTheme(): ChartTheme {
  return useSyncExternalStore(subscribe, getChartTheme, () => UNSET_THEME);
}

/** The theme's size for text a chart draws at `px` (11 and up is the normal size, below it small). */
export function chartFontSize(px: number, theme: ChartTheme = getChartTheme()): number {
  return (px >= 11 ? theme.fontSize : theme.fontSizeSm) ?? px;
}

// Paints for SVG attributes and inline styles: the token, else the site's own value.

export const CHART_AXIS_STROKE = "var(--chart-axis, #64748b)";
export const CHART_TICK_LINE_STROKE = "var(--chart-tick, #64748b)";
export const CHART_TICK_TEXT_FILL = "var(--chart-tick-text, var(--muted))";
export const CHART_REF_LINE_STROKE = "var(--chart-ref-line, #94a3b8)";
export const CHART_LABEL_FILL = "var(--chart-label, #94a3b8)";
/** The hand-drawn SVG charts' gridlines and baselines (`--hairline` in the default look). */
export const HAND_GRID_STROKE = "var(--chart-grid, var(--hairline))";
export const HAND_AXIS_STROKE = "var(--chart-axis, var(--hairline))";
export const handGridDash = (own: string) => `var(--chart-grid-dash, ${own})`;

/** The white of a total: the Total series, and an entity whose stored colour is white. */
export function seriesTotalColor(own: string): string {
  return `var(--series-total, ${own})`;
}

/** The literal inside {@link seriesTotalColor}, for code that derives a colour from a series'. */
export function seriesTotalFallback(color: string): string {
  return /^var\(--series-total, (.+)\)$/.exec(color)?.[1] ?? color;
}

/**
 * A stored entity colour (the server's `color_rgb`, «r,g,b») as CSS. The one place the app paints
 * an entity's colour, so a theme's remap goes here; only white (the totals') has a token today.
 */
export function entityCss(colorRgb: string): string {
  const css = `rgb(${colorRgb})`;
  return colorRgb.replaceAll(" ", "") === "255,255,255" ? seriesTotalColor(css) : css;
}

/** A `<CartesianGrid>`'s paint: dashes, colour and opacity, each a token over the chart's own. */
export function chartGridProps(stroke: string, opacity: number) {
  return {
    strokeDasharray: "var(--chart-grid-dash, 3 3)",
    stroke: `var(--chart-grid, ${stroke})`,
    opacity: `var(--chart-grid-opacity, ${opacity})`,
  } as const;
}

const LEGEND_TEXT_COLOR = "var(--chart-legend-text, var(--muted, #94a3b8))";

/** A Recharts `<Legend>`'s text: its wrapper style and formatter. */
export function chartLegendProps(paddingTop = 8, label: (value: unknown) => string = String) {
  return {
    wrapperStyle: { fontSize: "var(--chart-legend-font-size, 12px)", color: LEGEND_TEXT_COLOR, paddingTop },
    formatter: (value: unknown) => <span style={{ color: LEGEND_TEXT_COLOR }}>{label(value)}</span>,
  } as const;
}
