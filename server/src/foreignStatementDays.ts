/**
 * The dates of a statement whose period holds a printed DD/MM in more than one year (a leaf, no
 * database). Its days are printed oldest first, so a set of dates is possible only when it goes
 * forward; a day whose movement is found on file, or named by a wire notice, is that date. The dates
 * are known when exactly one set is left. Several left are `open`: more evidence can settle them. None
 * left is `contradicted`: the evidence or the reading of the statement is wrong, and no wait mends it.
 */
export type UndatedDay = {
  /** Every date the day can be, oldest first. */
  dates: readonly string[];
  /** The dates among them that something on file proves. */
  proved: readonly string[];
};

/** The one date of each day, or why there is none: several sets of dates fit, or no set does. */
export function resolveStatementDays(days: readonly UndatedDay[]): string[] | "open" | "contradicted" {
  const found: string[][] = [];
  const walk = (i: number, taken: string[]): void => {
    if (found.length > 1) return;
    const day = days[i];
    if (day === undefined) {
      found.push(taken);
      return;
    }
    const last = taken[taken.length - 1];
    // Two proved dates prove neither: the same money moved on that day of both years.
    const open = day.proved.length === 1 ? day.proved : day.dates;
    for (const d of open) if (last === undefined || d > last) walk(i + 1, [...taken, d]);
  };
  walk(0, []);
  const [only, another] = found;
  if (only === undefined) return "contradicted";
  return another === undefined ? only : "open";
}
