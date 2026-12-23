/**
 * Which of a chart's reference lines are drawn (the theme trait `--chart-reference-lines`).
 *
 * A reference line is a level fixed in a currency (the server's milestones). `nearest` keeps one.
 * The candidates are the lines visible anywhere in the drawn window (some value inside the Y
 * domain); among them, the one closest to the anchor series at the anchor's last drawn point —
 * compared there even when the line has left the domain by then. On a tie the lower one.
 */

export type ReferenceLinesMode = "all" | "nearest";

type Row = Record<string, unknown>;

function finiteAt(row: Row, key: string): number | null {
  const v = row[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * The `nearest` pick among `candidateKeys`; null when none is visible or the anchor has no value.
 * A line with no value at the anchor's last point is no candidate. `rows` are the window's rows
 * before any clip to the domain, values in the display unit.
 */
export function nearestReferenceKey(
  rows: readonly Row[],
  anchorKey: string,
  candidateKeys: readonly string[],
  domain: readonly [number, number]
): string | null {
  let last: Row | undefined;
  for (let i = rows.length - 1; i >= 0 && !last; i--) if (finiteAt(rows[i]!, anchorKey) != null) last = rows[i];
  if (!last) return null;
  const anchor = finiteAt(last, anchorKey)!;
  const visible = (key: string) =>
    rows.some((row) => {
      const v = finiteAt(row, key);
      return v != null && v >= domain[0] && v <= domain[1];
    });
  let best: { key: string; value: number; distance: number } | null = null;
  for (const key of candidateKeys) {
    const value = finiteAt(last, key);
    if (value == null || !visible(key)) continue;
    const distance = Math.abs(value - anchor);
    if (best == null || distance < best.distance || (distance === best.distance && value < best.value)) {
      best = { key, value, distance };
    }
  }
  return best?.key ?? null;
}
