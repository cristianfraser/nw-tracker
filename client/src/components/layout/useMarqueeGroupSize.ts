import { useSyncExternalStore } from "react";

/** The part of the window's width one marquee cell may take; the rest is its lead-in (see `AppMarquee.module.css`). */
const CELL_WINDOW_SHARE = 0.8;

function groupSizeFor(widestItemPx: number): number {
  return Math.max(1, Math.floor((window.innerWidth * CELL_WINDOW_SHARE) / widestItemPx));
}

function subscribeToResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/**
 * How many items of at most `widestItemPx` a marquee cell may hold: as many as fit in the window,
 * since Firefox moves a cell on the compositor only while it is not much larger than the window
 * (see `marqueeConveyor.ts`). Fewer, larger cells are fewer animations, and a cell is drawn whole
 * before its first item shows.
 */
export function useMarqueeGroupSize(widestItemPx: number): number {
  return useSyncExternalStore(subscribeToResize, () => groupSizeFor(widestItemPx));
}
