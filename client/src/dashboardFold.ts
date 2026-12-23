import { createContext, useContext } from "react";

/**
 * How much of the dashboard is drawn below its first screen (the demo's About page shows it as a
 * tilted preview, DemoHomePage):
 * - `cut`: not rendered (About before the browser is idle);
 * - `hidden`: rendered and laid out, but invisible and inert, and the tiles' own queries are off
 *   (About once idle, and the move in) — the move ends with no rendering and no layout change;
 * - `full`: the whole page, everywhere else.
 */
export type DashboardFold = "full" | "hidden" | "cut";

export const DashboardFoldContext = createContext<DashboardFold>("full");

export function useDashboardFold(): DashboardFold {
  return useContext(DashboardFoldContext);
}

/**
 * True inside the part of a page that is rendered but hidden below the fold (`GroupInfoBase`
 * provides it): a `PageGridTile` there is invisible and inert.
 */
export const BelowFoldHiddenContext = createContext(false);

/**
 * True while the dashboard is the About page's tilted preview (not on /dashboard itself): the
 * net-worth lines then draw in slowly the first time (DashboardPage); a direct load draws them at
 * the usual speed.
 */
export const DashboardAboutPreviewContext = createContext(false);

export function useDashboardAboutPreview(): boolean {
  return useContext(DashboardAboutPreviewContext);
}

/**
 * True while the dashboard is drawn as the About page's preview (the demo's `/`, DemoHomePage):
 * the dashboard-only chrome stays out of it — the phone's top strip (clocks, activity banner) and
 * hero sparkline, the desktop clocks and activity feed. It turns false when the move to /dashboard
 * starts, not when it ends, so the dashboard lands where it then stays (the move is measured on
 * the final layout).
 */
export const DashboardChromeHeldContext = createContext(false);

export function useDashboardChromeHeld(): boolean {
  return useContext(DashboardChromeHeldContext);
}

/**
 * False where the dashboard is shown without the app around it (the framed About preview, App.tsx):
 * its activity banner stays out, being news for whoever runs the app. The clock line stays.
 */
export const DashboardNoticesContext = createContext(true);

export function useDashboardNotices(): boolean {
  return useContext(DashboardNoticesContext);
}

/**
 * The demo's About page shows its preview only once the dashboard's cards carry real numbers (no
 * placeholder card ever reaches the screen, and the preview's height is measured once, at its
 * loaded size). The dashboard calls this when its strip first shows real data; null elsewhere.
 */
export const DashboardStripReadyContext = createContext<(() => void) | null>(null);
