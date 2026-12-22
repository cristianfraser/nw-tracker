import { DEMO_BUILD } from "./dashboardPath";
import { APP_THEMES, type AppTheme } from "./themePreference";

/**
 * Global chart-style preference (rehearsal of hand-drawn chart renderings, 2026-11-03):
 *
 * - `plain`   — the current styling, untouched.
 * - `pen`     — rough.js segments through the data points, a fine pen: two thin passes, slightly
 *               translucent, hand-drawn axes, grid and reference lines.
 * - `pencil`  — several faint thin passes with grain, the stroke breaking here and there.
 * - `marker`  — a felt tip: a solid core with a soft, blurred edge.
 * - `watercolor` — wide washes of colour, fully soft, the series mixing where they cross.
 * - `crayon`  — a wide grainy stroke, low coverage, visible gaps.
 * All of them draw straight segments between data points (no curve interpolation) and keep the
 * series colours; the knobs are in `components/charts/roughShapes.tsx` (`ROUGH_MODES`).
 *
 * The list is every style there is; each app theme offers some of them (`THEME_CHART_STYLES`), and
 * the hand-drawn ones are the default theme's. The choice is stored per theme, so switching theme
 * and back keeps it: the default theme's under `nw-tracker.chartStyle`, another's under
 * `nw-tracker.chartStyle.<theme>`. A stored style its theme does not offer reads as that theme's
 * fallback (`chartStyleFor`): `plain`, or `pen` in the default theme of the hosted demo
 * (`VITE_DEMO_MODE`), which shows it off.
 *
 * The style in effect is written to `<html data-chart-style>` by the preferences provider, which is
 * what the CSS keys on; a `ChartStyleScope` (`components/charts/chartStyle.tsx`) can override it for
 * a subtree, which the preview modal (settings panel) uses to show the theme's styles side by side.
 */
export const CHART_STYLES = ["plain", "pen", "pencil", "marker", "watercolor", "crayon"] as const;
export type ChartStyle = (typeof CHART_STYLES)[number];

const CHART_STYLE_LS_KEY = "nw-tracker.chartStyle";

export function chartStyleStorageKey(theme: AppTheme): string {
  return theme === "default" ? CHART_STYLE_LS_KEY : `${CHART_STYLE_LS_KEY}.${theme}`;
}

/** The theme whose chart style is stored under `key`; null for any other key. */
export function chartStyleThemeOfKey(key: string): AppTheme | null {
  return APP_THEMES.find((theme) => chartStyleStorageKey(theme) === key) ?? null;
}

export function isChartStyle(v: unknown): v is ChartStyle {
  return typeof v === "string" && (CHART_STYLES as readonly string[]).includes(v);
}

type ThemeChartStyles = { offered: readonly ChartStyle[]; fallback: ChartStyle };

/** What each app theme offers, and what it draws with nothing (or something it lacks) stored. */
const THEME_CHART_STYLES: Record<AppTheme, ThemeChartStyles> = {
  default: { offered: CHART_STYLES, fallback: DEMO_BUILD ? "pen" : "plain" },
  // `plain` is already pixel-drawn by the theme's chart tokens.
  win95: { offered: ["plain"], fallback: "plain" },
};

export function chartStylesOfTheme(theme: AppTheme): readonly ChartStyle[] {
  return THEME_CHART_STYLES[theme].offered;
}

/** The stored choice of each theme; null where there is none. */
export type StoredChartStyles = Record<AppTheme, ChartStyle | null>;

/** The style `theme` draws in. */
export function chartStyleFor(theme: AppTheme, stored: StoredChartStyles): ChartStyle {
  const { offered, fallback } = THEME_CHART_STYLES[theme];
  const own = stored[theme];
  return own != null && offered.includes(own) ? own : fallback;
}

export function persistChartStyle(theme: AppTheme, style: ChartStyle): void {
  try {
    localStorage.setItem(chartStyleStorageKey(theme), style);
  } catch {
    /* ignore (private mode / node tests) */
  }
}

function readStoredChartStyle(theme: AppTheme): ChartStyle | null {
  try {
    const stored = localStorage.getItem(chartStyleStorageKey(theme));
    return isChartStyle(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function readStoredChartStyles(): StoredChartStyles {
  return Object.fromEntries(APP_THEMES.map((theme) => [theme, readStoredChartStyle(theme)])) as StoredChartStyles;
}
