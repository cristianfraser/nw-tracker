import { useState, useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";

/**
 * How often a chart follows the live prices. The cards, the ticker and the page's figures take
 * every price move; a chart redrawn on each one costs most of the page's render for a last point
 * that moves by a pixel, so a chart takes a price-only change at most once per tick of one shared
 * clock (every chart on the same commit). Everything that is not a price move passes at once:
 *
 *  - the surface's own state (`key`: its period, view, the shown unit, whether it has points) and
 *    its loading (`live` false: every change passes, and so does the first one after it);
 *  - a data write, wherever it came from: the stamp poll says so, this tab's own mutations do,
 *    and so does the day rolling over. Each opens a window in which every change passes; it
 *    closes once it has been open `WRITE_WINDOW_MIN_MS` and no query is fetching, so the refetch
 *    a write causes lands whichever of the two (signal, refetch) comes first;
 *  - the tab coming back from hidden (the stamp poll stops meanwhile), same window.
 *
 * So a chart's last point can trail the figures beside it by up to `LIVE_CHART_REFRESH_MS`.
 */
export const LIVE_CHART_REFRESH_MS = 5 * 60_000;
export const WRITE_WINDOW_MIN_MS = 10_000;
const WRITE_WINDOW_RECHECK_MS = 1_000;

export interface LiveChartClock {
  /** Counts the ticks: a held value of an older tick takes the next change. */
  readonly pulse: number;
  /** A data write (or a return to the tab) is being followed: every change passes. */
  readonly open: boolean;
}

export interface HeldLive<T> {
  readonly value: T;
  readonly key: string;
  /** Whether the surface was loaded when this was taken: the first change after a load passes. */
  readonly live: boolean;
  readonly pulse: number;
}

/** The held value after seeing `value`: `held` itself when nothing changes. */
export function nextHeldLive<T>(
  held: HeldLive<T>,
  value: T,
  key: string,
  live: boolean,
  clock: LiveChartClock
): HeldLive<T> {
  if (held.value === value) return held.key === key && held.live === live ? held : { ...held, key, live };
  if (!live || !held.live || held.key !== key || clock.open || held.pulse !== clock.pulse) {
    return { value, key, live, pulse: clock.pulse };
  }
  return held;
}

let clock: LiveChartClock = { pulse: 0, open: false };
const listeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let windowTimer: ReturnType<typeof setTimeout> | null = null;
let queriesIdle: () => boolean = () => true;
let uninstall: (() => void) | null = null;

const refreshListeners = new Set<() => void>();

function setClock(next: LiveChartClock): void {
  const refresh = next.pulse !== clock.pulse || (next.open && !clock.open);
  clock = next;
  for (const listener of listeners) listener();
  if (refresh) for (const listener of refreshListeners) listener();
}

/**
 * Calls `listener` whenever the charts take changes again: each tick of the clock and each
 * window opening. A query read only by charts (`CHART_CADENCE_QUERY_ROOTS`) refetches then
 * instead of on every price move, since the charts would hold its new value back anyway.
 */
export function onLiveChartRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  tickTimer ??= setInterval(() => setClock({ ...clock, pulse: clock.pulse + 1 }), LIVE_CHART_REFRESH_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && tickTimer != null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

export function liveChartClock(): LiveChartClock {
  return clock;
}

function closeWindowWhenIdle(): void {
  if (!queriesIdle()) {
    windowTimer = setTimeout(closeWindowWhenIdle, WRITE_WINDOW_RECHECK_MS);
    return;
  }
  windowTimer = null;
  setClock({ ...clock, open: false });
}

/** Something other than a price moved: the charts take every change until the queries settle. */
export function openLiveChartWindow(): void {
  if (windowTimer != null) clearTimeout(windowTimer);
  windowTimer = setTimeout(closeWindowWhenIdle, WRITE_WINDOW_MIN_MS);
  if (!clock.open) setClock({ ...clock, open: true });
}

/** This tab's own writes and its return from hidden open the window; `queryClient` says when it is idle. */
export function installLiveChartCadence(queryClient: QueryClient): void {
  uninstall?.();
  queriesIdle = () => queryClient.isFetching() === 0;
  const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") openLiveChartWindow();
  });
  const onVisibility = () => {
    if (!document.hidden) openLiveChartWindow();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  uninstall = () => {
    unsubscribe();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}

/** Test seam: the store as a new page load has it. */
export function resetLiveChartCadenceForTests(): void {
  if (windowTimer != null) clearTimeout(windowTimer);
  if (tickTimer != null) clearInterval(tickTimer);
  windowTimer = null;
  tickTimer = null;
  listeners.clear();
  refreshListeners.clear();
  uninstall?.();
  uninstall = null;
  queriesIdle = () => true;
  clock = { pulse: 0, open: false };
}

/**
 * `value` as a chart should draw it: every change at once unless it is a price move alone, which
 * waits for the clock (see the file's header). `value` must keep its identity while equal (a
 * memo over structurally shared inputs), and holds everything the chart must read together (its
 * points with their unit and markers), never the controls, the titles or `loading`.
 */
export function useLiveChartValue<T>(value: T, key: string, live: boolean): T {
  const now = useSyncExternalStore(subscribe, liveChartClock);
  const [held, setHeld] = useState<HeldLive<T>>(() => ({ value, key, live, pulse: now.pulse }));
  const next = nextHeldLive(held, value, key, live, now);
  if (next !== held) setHeld(next);
  return next.value;
}
