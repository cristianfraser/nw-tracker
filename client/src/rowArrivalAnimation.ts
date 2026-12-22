/** The motion of the home «Últimos movimientos» list: a new row fades in, the rows below slide down (desktop only). */

/** The new row's fade and the slide of the rows below: one clock, so the add and the shift read as one change. */
export const ARRIVAL_MS = 200;
/** The new row's highlight, which outlives the motion on purpose (it says which row is new). */
export const ARRIVAL_TINT_MS = 700;

/**
 * How far each row that was already shown has moved down because of the rows that arrived above
 * it: the heights of those rows, added up. Measured on the new layout alone, so no position is
 * ever kept between changes: a row only moves when something arrived above it, and only by that.
 * Rows with nothing new above them are left out. Pure.
 */
export function arrivalShifts(
  rows: readonly { key: string; height: number }[],
  arrived: ReadonlySet<string>
): Map<string, number> {
  const shifts = new Map<string, number>();
  let above = 0;
  for (const row of rows) {
    if (arrived.has(row.key)) above += row.height;
    else if (above > 0) shifts.set(row.key, above);
  }
  return shifts;
}

/**
 * The keys of a list the first time it has rows are the baseline, never arrivals; later keys not
 * yet seen are, when they come before a key already seen. Keys after the last one seen are the
 * list growing at its end (a longer window scrolled into view), not arrivals: they join the seen
 * keys quietly. With no seen key left (a batch of new rows filling the whole list) every unseen
 * key is an arrival.
 */
export function nextSeenKeys(
  seen: ReadonlySet<string> | null,
  keys: readonly string[]
): { seen: ReadonlySet<string> | null; arrived: ReadonlySet<string> } {
  if (seen == null) return { seen: keys.length > 0 ? new Set(keys) : null, arrived: new Set() };
  let lastSeen = -1;
  keys.forEach((k, i) => {
    if (seen.has(k)) lastSeen = i;
  });
  const arrived = new Set(keys.filter((k, i) => (lastSeen === -1 || i < lastSeen) && !seen.has(k)));
  const unseen = keys.some((k) => !seen.has(k));
  return { seen: unseen ? new Set([...seen, ...keys]) : seen, arrived };
}

/**
 * Whether a batch of arrivals is news: only against a list fetched while this one was on screen.
 * A cached list shown on coming back to a page is old, so what its refetch adds is not.
 */
export function arrivalsAreNews(comparedFetchedAt: number, mountedAt: number): boolean {
  return comparedFetchedAt >= mountedAt;
}
