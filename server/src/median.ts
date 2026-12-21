import { requireAt } from "./requireAt.js";

/** The median of `values` (the mean of the middle two when they are even in number); throws on none. */
export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const upper = requireAt(s, mid, "median");
  return s.length % 2 === 1 ? upper : (requireAt(s, mid - 1, "median") + upper) / 2;
}
