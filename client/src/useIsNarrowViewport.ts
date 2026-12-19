import { useSyncExternalStore } from "react";

/**
 * The two layout lines, shared with CSS. Anything that swaps layout by width uses
 * `@media (max-width: 879px)` (shell.css, tables.css `.mobile-only`) or `@media (min-width: 1440px)`
 * (the big-desktop tier: wider gutter, the dashboard rail, page-grid.css); these constants are the
 * JS half of the same lines so the two can never drift. From 880 the sidebar is a persistent track
 * beside the content's column grid (tokens.css). JS reads them for what CSS cannot express: chart
 * tick text (`useIsNarrowViewport`) and the dashboard's tile order per tier (`useLayoutTier`,
 * dashboardLayout.ts).
 */
export const NARROW_VIEWPORT_MEDIA_QUERY = "(max-width: 879px)";
export const BIG_DESKTOP_MEDIA_QUERY = "(min-width: 1440px)";

/** The page grid's tiers: `l` ≥ 1440, `s` 880–1439, `m` below 880 (dashboardLayout.ts `GRID`). */
export type LayoutTier = "l" | "s" | "m";

function mediaQueryList(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}

const cachedLists = new Map<string, MediaQueryList | null>();

function list(query: string): MediaQueryList | null {
  if (!cachedLists.has(query)) cachedLists.set(query, mediaQueryList(query));
  return cachedLists.get(query) ?? null;
}

function subscribeTo(queries: readonly string[]) {
  return (onChange: () => void): (() => void) => {
    const lists = queries.map(list).filter((mql): mql is MediaQueryList => mql != null);
    for (const mql of lists) mql.addEventListener("change", onChange);
    return () => {
      for (const mql of lists) mql.removeEventListener("change", onChange);
    };
  };
}

const subscribeNarrow = subscribeTo([NARROW_VIEWPORT_MEDIA_QUERY]);
const subscribeTier = subscribeTo([NARROW_VIEWPORT_MEDIA_QUERY, BIG_DESKTOP_MEDIA_QUERY]);

function isNarrow(): boolean {
  return list(NARROW_VIEWPORT_MEDIA_QUERY)?.matches ?? false;
}

function tierSnapshot(): LayoutTier {
  if (isNarrow()) return "m";
  // Without media queries (vitest, SSR): the big desktop.
  const big = list(BIG_DESKTOP_MEDIA_QUERY);
  return big == null || big.matches ? "l" : "s";
}

/**
 * True on phone-width viewports. Used where a layout decision cannot be expressed in CSS —
 * chart axis tick TEXT, which is a string a Recharts `tickFormatter` produces (see
 * `moneyYAxisProps` in components/charts/chartLayout.ts).
 *
 * Non-browser contexts (vitest, SSR) report `false`, so tests and any server render see the
 * desktop presentation. Prefer plain CSS whenever the change is purely visual.
 */
export function useIsNarrowViewport(): boolean {
  return useSyncExternalStore(subscribeNarrow, isNarrow, () => false);
}

/**
 * The page grid's tier now, read synchronously on the first render (no flash of another tier's
 * order). The dashboard renders its tiles in this tier's arrangement (dashboardLayout.ts
 * `DASHBOARD_ARRANGEMENT`). Same 880 line as `useIsNarrowViewport`: `m` exactly when that is
 * true. Non-browser contexts report `l`.
 */
export function useLayoutTier(): LayoutTier {
  return useSyncExternalStore(subscribeTier, tierSnapshot, () => "l");
}
