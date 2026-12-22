/**
 * Which of a chart's reference lines are drawn (the theme trait `--chart-reference-lines`).
 *
 * A reference line is a level fixed in a currency (the server's milestones). `nearest` keeps one:
 * among the lines whose value at the anchor series' last drawn point lies inside the Y domain,
 * the one closest to the anchor's value there; on a tie the lower one.
 */

export type ReferenceLinesMode = "all" | "nearest";

type Row = Record<string, unknown>;

function finiteAt(row: Row, key: string): number | null {
  const v = row[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * The `nearest` pick among `candidateKeys`; null when none is visible or the anchor has no value.
 * `rows` are the drawn rows before any clip to the domain, values in the display unit.
 */
export function nearestReferenceKey(
  rows: readonly Row[],
  anchorKey: string,
  candidateKeys: readonly string[],
  domain: readonly [number, number]
): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const anchor = finiteAt(row, anchorKey);
    if (anchor == null) continue;
    let best: { key: string; value: number; distance: number } | null = null;
    for (const key of candidateKeys) {
      const value = finiteAt(row, key);
      if (value == null || value < domain[0] || value > domain[1]) continue;
      const distance = Math.abs(value - anchor);
      if (best == null || distance < best.distance || (distance === best.distance && value < best.value)) {
        best = { key, value, distance };
      }
    }
    return best?.key ?? null;
  }
  return null;
}
