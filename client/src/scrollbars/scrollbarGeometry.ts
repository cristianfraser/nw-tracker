/** The arithmetic of the drawn scrollbar (drawnScrollbars.ts), one axis at a time, in CSS px. */

/** One line: what an arrow button scrolls. */
export const LINE_STEP_PX = 40;
/** Holding an arrow or the track repeats: after the first, then every second figure. */
export const REPEAT_DELAY_MS = 400;
export const REPEAT_EVERY_MS = 60;

/** A click in the track scrolls this share of the box. */
const PAGE_SHARE = 0.875;

export type ThumbBox = { size: number; offset: number };

/** How far the content can scroll; 0 when it fits (within the rounding of the two sizes). */
export function scrollRange(scrollSize: number, clientSize: number): number {
  return Math.max(0, scrollSize - clientSize);
}

/** The thumb in a track of `track` px, or null: nothing to scroll, or no room for one. */
export function thumbBox(pos: number, scrollSize: number, clientSize: number, track: number, min: number): ThumbBox | null {
  const range = scrollRange(scrollSize, clientSize);
  if (range === 0 || track < min) return null;
  const size = Math.max(min, Math.round((track * clientSize) / scrollSize));
  const share = Math.min(1, Math.max(0, pos / range));
  return { size, offset: Math.round((track - size) * share) };
}

/** The scroll position that puts the thumb at `offset` (a drag). */
export function scrollForThumb(offset: number, size: number, track: number, scrollSize: number, clientSize: number): number {
  const travel = track - size;
  if (travel <= 0) return 0;
  return Math.min(1, Math.max(0, offset / travel)) * scrollRange(scrollSize, clientSize);
}

export function pageStep(clientSize: number): number {
  return Math.max(LINE_STEP_PX, Math.round(clientSize * PAGE_SHARE));
}

/** Which way a press at `at` in the track pages: 0 once the thumb is under the pointer. */
export function pageDirection(at: number, thumb: ThumbBox): -1 | 0 | 1 {
  if (at < thumb.offset) return -1;
  return at >= thumb.offset + thumb.size ? 1 : 0;
}
