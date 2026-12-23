/**
 * Searches over rows read once and kept ascending by `date`, for the memos that answer the
 * on-or-before reads of a build without a query per day. Dates are ISO days, so text order is day
 * order, as in SQLite.
 */
import { requireAt } from "./requireAt.js";

/** The last of `rows` (ascending by date) dated on or before `date`, or strictly before it. */
export function lastOnOrBefore<R extends { date: string }>(
  rows: readonly R[],
  date: string,
  opts?: { strictlyBefore?: boolean }
): R | undefined {
  const strict = opts?.strictlyBefore === true;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const at = requireAt(rows, mid, "dated rows").date;
    if (strict ? at < date : at <= date) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? rows[lo - 1] : undefined;
}
