/**
 * The usage log's histogram and the percentiles read from it. Apart from `usageLog.ts` because the
 * demo's report script reads them without opening the app's database.
 */

/** Upper bounds (ms) of the histogram buckets; one more bucket counts everything above. */
const USAGE_HISTOGRAM_BOUNDS_MS = [
  2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;
export const USAGE_HISTOGRAM_BUCKETS = USAGE_HISTOGRAM_BOUNDS_MS.length + 1;
/** The stored columns, one per bucket. */
export const USAGE_HISTOGRAM_COLUMNS: readonly string[] = Array.from(
  { length: USAGE_HISTOGRAM_BUCKETS },
  (_, i) => `h${String(i).padStart(2, "0")}`
);

export function usageHistogramBucket(ms: number): number {
  const i = USAGE_HISTOGRAM_BOUNDS_MS.findIndex((bound) => ms <= bound);
  return i === -1 ? USAGE_HISTOGRAM_BOUNDS_MS.length : i;
}

/** Percentile from bucket counts: linear within the bucket holding the rank, never above max. */
export function histogramPercentile(hist: readonly number[], q: number, maxMs: number): number | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = q * total;
  let cumulative = 0;
  for (let i = 0; i < hist.length; i++) {
    const n = hist[i]!;
    if (n === 0) continue;
    if (cumulative + n >= rank) {
      const lower = i === 0 ? 0 : USAGE_HISTOGRAM_BOUNDS_MS[i - 1]!;
      const upper = i < USAGE_HISTOGRAM_BOUNDS_MS.length ? USAGE_HISTOGRAM_BOUNDS_MS[i]! : maxMs;
      const within = (rank - cumulative) / n;
      return Math.min(maxMs, lower + (Math.max(upper, lower) - lower) * within);
    }
    cumulative += n;
  }
  return maxMs;
}

/** Exact percentile (nearest rank) over sorted values. */
export function sortedPercentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}
