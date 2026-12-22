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
import type { CSSProperties } from "react";
import { dataColor } from "./dataColors";
import type { ReferenceLinesMode } from "./chartReferenceLines";
import { numberToken, oneOf, themeStore, type TraitReader } from "./themeTraits";
import { useIsNarrowViewport } from "./useIsNarrowViewport";

export type ChartCurve = "smooth" | "linear" | "step";

/**
 * Where a chart's legend goes: `below` the plot; a box `inside` its top left corner; a strip along
 * the foot of the plot's frame (`inside-bottom`); that strip divided from the plot by a line
 * (`joined-below`).
 */
const LEGEND_PLACEMENTS = ["below", "inside", "inside-bottom", "joined-below"] as const;
export type LegendPlacement = (typeof LEGEND_PLACEMENTS)[number];

export type ChartTheme = {
  /** `--chart-font-size` / `--chart-font-size-sm` in px; null = each site's own size. */
  fontSize: number | null;
  fontSizeSm: number | null;
  /** The font of axis labels and hand-drawn chart text, as a canvas `font` takes it. */
  fontFamily: string;
  /** `--chart-bg` or `--chart-frame` is set: the plot area gets a box (`PlotFrame`). */
  plotBox: boolean;
  /** `--chart-area-opacity` / `--chart-line-opacity` / `--chart-line-width`; null = each series' own. */
  areaOpacity: number | null;
  lineOpacity: number | null;
  lineWidth: number | null;
  curve: ChartCurve;
  /** `all` reference lines, or only the one `nearest` the chart's anchor (`chartReferenceLines.ts`). */
  referenceLines: ReferenceLinesMode;
  /** `--chart-reference-stroke` / `-dash` / `-width`; null = the site's own. */
  referenceStroke: string | null;
  referenceDash: string | null;
  referenceWidth: number | null;
  animation: boolean;
  /** Where a chart's tooltip sits: under the hovered point (`follow`), or a window against a side of
      the app (`docked`, `DockedChartTooltip.tsx`). */
  tooltipPlacement: "follow" | "docked";
  /** From 880 up, and below it (one stylesheet value cannot vary by width: it is read once per theme). */
  legendPlacement: LegendPlacement;
  legendPlacementNarrow: LegendPlacement;
  /** How a legend names an area: its line, or a square of its fill. */
  areaLegend: "line" | "rect";
  /** `own`: data colours as stored; `vga16`: each as its nearest VGA colour (`dataColors.ts`). */
  dataColors: "own" | "vga16";
};

/** The theme from a custom property reader (the root element's computed style). */
export function readChartTheme(get: TraitReader): ChartTheme {
  const read = (name: string) => get(name).trim();
  return {
    fontSize: numberToken("--chart-font-size", read("--chart-font-size"), "px"),
    fontSizeSm: numberToken("--chart-font-size-sm", read("--chart-font-size-sm"), "px"),
    fontFamily: read("--chart-font") || read("--font-figures"),
    plotBox: read("--chart-bg") !== "" || read("--chart-frame") !== "",
    areaOpacity: numberToken("--chart-area-opacity", read("--chart-area-opacity"), ""),
    lineOpacity: numberToken("--chart-line-opacity", read("--chart-line-opacity"), ""),
    lineWidth: numberToken("--chart-line-width", read("--chart-line-width"), ""),
    curve: oneOf("--chart-curve", read("--chart-curve"), ["smooth", "linear", "step"]),
    referenceLines: oneOf("--chart-reference-lines", read("--chart-reference-lines"), ["all", "nearest"]),
    referenceStroke: read("--chart-reference-stroke") || null,
    referenceDash: read("--chart-reference-dash") || null,
    referenceWidth: numberToken("--chart-reference-width", read("--chart-reference-width"), ""),
    animation: oneOf("--chart-animation", read("--chart-animation"), ["on", "off"]) === "on",
    tooltipPlacement: oneOf("--chart-tooltip-placement", read("--chart-tooltip-placement"), ["follow", "docked"]),
    legendPlacement: oneOf("--chart-legend-placement", read("--chart-legend-placement"), LEGEND_PLACEMENTS),
    legendPlacementNarrow: oneOf("--chart-legend-placement-narrow", read("--chart-legend-placement-narrow"), LEGEND_PLACEMENTS),
    areaLegend: oneOf("--chart-area-legend", read("--chart-area-legend"), ["line", "rect"]),
    dataColors: oneOf("--data-colors", read("--data-colors"), ["own", "vga16"]),
  };
}

const chartThemeStore = themeStore(readChartTheme, { remeasureOnFonts: true });

/** The current theme. The same object until `<html data-theme>` changes or a web font arrives. */
export const getChartTheme = chartThemeStore.get;

/** {@link getChartTheme}, rendering again on a theme change. Every chart that draws calls it. */
export const useChartTheme = chartThemeStore.use;

/** The theme's legend placement at the current width. */
export function useLegendPlacement(): LegendPlacement {
  const theme = useChartTheme();
  return useIsNarrowViewport() ? theme.legendPlacementNarrow : theme.legendPlacement;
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

/**
 * What a series stands for: `--series-<name>`, one colour per meaning on every chart, row and
 * swatch. `cat-1` … `cat-11` are the ramp for series that are only different from each other
 * (cat-6 is its grey; cat-11 is for fills, never a line).
 */
export type SeriesToken =
  | "total"
  | "real-estate"
  | "retirement"
  | "brokerage"
  | "cash"
  | "liabilities"
  | "crypto"
  | "invested"
  | "income"
  | "expense"
  | "deposit"
  | "pl"
  | "net-worth-change"
  | "neutral"
  | "gain"
  | "loss"
  | "period"
  | "ath"
  | "billed"
  | "billed-installments"
  | "billed-other"
  | "installment-debt"
  | "projected"
  | "projected-nominal"
  | "withdrawal"
  | `cat-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11}`;

/** A series' paint: its token, else the site's own colour. */
export function seriesColor(name: SeriesToken, own: string): string {
  return `var(--series-${name}, ${own})`;
}

/** The white of a total: the Total series, and an entity whose stored colour is white. */
export function seriesTotalColor(own: string): string {
  return seriesColor("total", own);
}

/** A mark in a text colour's meaning: the same colour until a theme gives marks their own. */
export const MARK_FILL = {
  gain: seriesColor("gain", "var(--positive)"),
  loss: seriesColor("loss", "var(--negative)"),
  debt: seriesColor("liabilities", "var(--negative)"),
  muted: seriesColor("neutral", "var(--muted)"),
} as const;

/** The area under a performance chart's bars (the year so far): its line, tooltip row and legend swatch. */
export const PERIOD_AREA_STROKE = seriesColor("period", "#64748b");
/** That area's own fill; the chart derives the odd years' from it, and `--chart-stripe-a` / `-b` go over both. */
export const PERIOD_AREA_FILL = "rgba(148, 163, 184, 0.22)";

/**
 * A colour made from a series': the site's own is derived, and the token over it stays as it is. A
 * theme with a fixed palette has no lighter step, and tells the two apart by their dashes.
 */
export function deriveColor(color: string, derive: (own: string) => string): string {
  const token = /^var\((--[\w-]+), (.+)\)$/.exec(color.trim());
  return token ? `var(${token[1]}, ${deriveColor(token[2]!, derive)})` : derive(color.trim());
}

/** `#rrggbb` or `rgb(r, g, b)` as numbers; null for any other colour. */
export function parseCssRgb(color: string): [number, number, number] | null {
  const hex = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)];
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(color);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

/**
 * A stored entity colour (the server's `color_rgb`, «r,g,b») as CSS, `own` being a shade of it the
 * site paints instead. The one place the app paints an entity's colour, so a theme's remap covers
 * it (`dataColors.ts`); white is the totals'.
 */
export function entityCss(colorRgb: string, own = `rgb(${colorRgb})`): string {
  return colorRgb.replaceAll(" ", "") === "255,255,255" ? seriesTotalColor(own) : dataColor(colorRgb, own);
}

const HEATMAP_STEPS = 4;
/** Under this a move is no move: the flat cell. */
const HEATMAP_FLAT = 0.03;

/**
 * A heat cell's step from its signed strength in [-1, 1]: `--heatmap-gain-1` … `-4`, or loss, with
 * its text's colour and shadow; next to nothing is `--heatmap-flat`. Unset, the cell keeps the
 * site's own blend (`var(--heatmap-cell, …)`).
 */
export function heatmapCellVars(strength: number): CSSProperties {
  if (Math.abs(strength) < HEATMAP_FLAT) return { "--heatmap-cell": "var(--heatmap-flat)" } as CSSProperties;
  const step = `--heatmap-${strength > 0 ? "gain" : "loss"}-${Math.ceil(Math.min(1, Math.abs(strength)) * HEATMAP_STEPS)}`;
  return {
    "--heatmap-cell": `var(${step})`,
    "--heatmap-cell-ink": `var(${step}-ink)`,
    "--heatmap-cell-halo": `var(${step}-halo)`,
  } as CSSProperties;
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
