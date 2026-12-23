/** Which box a scroll moves, as a browser chains it. Pure: the caller reads the boxes. */

/** One box along one axis. */
export type AxisBox = {
  /** The user can scroll it: `auto` or `scroll`, or a root that is not locked. */
  scrolls: boolean;
  pos: number;
  max: number;
  /** `overscroll-behavior` other than `auto`: at its end nothing beyond it moves. */
  contain: boolean;
};

/** The first of `chain` (innermost first) with room in the direction of `sign`, or null. */
export function findScroller<T>(chain: Iterable<T>, read: (node: T) => AxisBox, sign: number): T | null {
  for (const node of chain) {
    const box = read(node);
    if (!box.scrolls || box.max < 1) continue;
    if (sign < 0 ? box.pos > 0.5 : box.pos < box.max - 0.5) return node;
    if (box.contain) return null;
  }
  return null;
}
