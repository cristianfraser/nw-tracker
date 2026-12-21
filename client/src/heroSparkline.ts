/**
 * The dashboard hero's net-worth sparkline (docs/history/dashboard-mobile-redesign-plan.md phase 1.3,
 * «Decided» 5): its windows, cycled by a tap on its label and remembered like a surface control
 * (`home.hero`), and the drawing of the server's points in a small box (no axes).
 */
export const HERO_WINDOWS = ["1m", "3m", "6m", "1y"] as const;
export type HeroWindow = (typeof HERO_WINDOWS)[number];

/** The window shown before one is chosen: a year, the line's longest view. */
export const HERO_DEFAULT_WINDOW: HeroWindow = "1y";

/** The days the server is asked for (`GET /api/dashboard/hero-series?days=`). */
export const HERO_WINDOW_DAYS: Record<HeroWindow, number> = { "1m": 30, "3m": 91, "6m": 182, "1y": 365 };

/** The window after `w`, back to the first after the last. */
export function nextHeroWindow(w: HeroWindow): HeroWindow {
  const i = HERO_WINDOWS.indexOf(w);
  const next = HERO_WINDOWS[(i + 1) % HERO_WINDOWS.length];
  if (next === undefined) throw new Error(`nextHeroWindow: unknown window ${w}`);
  return next;
}

/**
 * The line and the area under it for `values` in a `width` × `height` box: evenly spaced in x
 * (one point a day), min to max in y with `pad` units kept clear top and bottom; a flat series is
 * drawn at mid-height. Null with fewer than two points (nothing to draw a line through).
 */
export function sparklinePaths(
  values: readonly number[],
  width: number,
  height: number,
  pad = 2
): { line: string; area: string } | null {
  if (values.length < 2) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) throw new Error(`sparklinePaths: not a number: ${v}`);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  const step = width / (values.length - 1);
  const y = (v: number) => (span === 0 ? height / 2 : pad + (1 - (v - min) / span) * (height - 2 * pad));
  const r = (n: number) => Math.round(n * 100) / 100;
  const line = values.map((v, i) => `${i === 0 ? "M" : "L"}${r(i * step)} ${r(y(v))}`).join(" ");
  return { line, area: `${line} L${r(width)} ${height} L0 ${height} Z` };
}
