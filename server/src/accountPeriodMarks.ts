import type { AccountMonthlyPerformanceRow } from "./accountPerformanceTypes.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { monthEndUtcYmd, monthKeyFromYmd } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { priorMonthEndYmd, priorYearEndYmd } from "./periodAnchorDates.js";

/**
 * Latest `closing_value` on or before period-end for `monthKey`.
 * Prefers an exact month-end row when present.
 */
export function monthEndCloseFromPerfRows(
  monthly: readonly AccountMonthlyPerformanceRow[],
  monthKey: string
): number | null {
  const monthEnd = monthEndUtcYmd(monthKey);
  let bestOnOrBefore: AccountMonthlyPerformanceRow | null = null;
  for (const row of monthly) {
    if (monthKeyFromYmd(row.as_of_date) !== monthKey) continue;
    if (row.as_of_date > monthEnd) continue;
    if (row.closing_value == null || !Number.isFinite(row.closing_value)) continue;
    if (!bestOnOrBefore || row.as_of_date >= bestOnOrBefore.as_of_date) {
      bestOnOrBefore = row;
    }
  }
  if (bestOnOrBefore) return bestOnOrBefore.closing_value;

  const exact = monthly.find((r) => r.as_of_date === monthEnd);
  const v = exact?.closing_value;
  return v != null && Number.isFinite(v) ? v : null;
}

/**
 * Calendar month-end close for one account: live/historical mark at `monthEndUtcYmd(monthKey)`
 * (same priority as dashboard cards), then perf rows.
 *
 * The current month is marked as of Chile-today, never the future month-end: ledger-based
 * cash accounts sum movements through the mark date, so a future-dated movement inside the
 * month (e.g. a stock_buy settling tomorrow) must not count until its date arrives — equity
 * MTM only counts units through today, and mixing the two skews consolidated bucket totals.
 */
export function monthEndCloseClpForAccount(
  accountId: number,
  bucketSlug: string,
  monthlyRows: readonly AccountMonthlyPerformanceRow[],
  monthKey: string
): number | null {
  return (
    monthEndMarkClpForAccount(accountId, monthKey) ??
    monthEndCloseFromPerfRows(monthlyRows, monthKey)
  );
}

/**
 * The account's mark in CLP at the month end (today for the current month), or null when it has
 * none. Apart from {@link monthEndCloseClpForAccount} so a reader in another unit converts the
 * mark only: the perf-row fallback is already in the rows' unit.
 */
export function monthEndMarkClpForAccount(accountId: number, monthKey: string): number | null {
  const monthEnd = monthEndUtcYmd(monthKey);
  const today = chileCalendarTodayYmd();
  const ymd = monthEnd > today ? today : monthEnd;
  const mark = accountMarkClpAtYmd(accountId, ymd);
  return mark?.value_clp != null && Number.isFinite(mark.value_clp) ? mark.value_clp : null;
}

/** True when the perf series' earliest row is after `boundaryYmd` — the account had no value then. */
function perfSeriesStartsAfter(
  monthly: readonly AccountMonthlyPerformanceRow[],
  boundaryYmd: string
): boolean {
  let earliest: string | null = null;
  for (const row of monthly) {
    if (earliest == null || row.as_of_date < earliest) earliest = row.as_of_date;
  }
  return earliest != null && earliest > boundaryYmd;
}

/**
 * Latest perf close on or before the prior month-end / year-end.
 * A series that starts after that day (position opened this period) closes at **0** — the
 * account verifiably held nothing then, so the period balance Δ is the whole current value.
 * `null` stays reserved for genuine gaps (older rows exist but no valid close inside the
 * prior period).
 */
export function priorCloseFromPerfRows(
  monthly: readonly AccountMonthlyPerformanceRow[],
  period: "month" | "year",
  todayYmd: string = chileCalendarTodayYmd()
): number | null {
  if (!monthly.length) return null;
  const boundary = period === "month" ? priorMonthEndYmd(todayYmd) : priorYearEndYmd(todayYmd);
  // The prior period's own rows: the month (or year) that ends on the boundary.
  const periodPrefix = period === "month" ? boundary.slice(0, 7) : boundary.slice(0, 4);
  const close =
    period === "month"
      ? monthEndCloseFromPerfRows(monthly, periodPrefix)
      : latestCloseOnOrBefore(monthly, periodPrefix, boundary);
  if (close != null) return close;
  return perfSeriesStartsAfter(monthly, boundary) ? 0 : null;
}

/** The latest finite close among rows dated `prefix…` and on or before `endYmd`. */
function latestCloseOnOrBefore(
  monthly: readonly AccountMonthlyPerformanceRow[],
  prefix: string,
  endYmd: string
): number | null {
  let best: AccountMonthlyPerformanceRow | null = null;
  for (const row of monthly) {
    if (!row.as_of_date.startsWith(prefix) || row.as_of_date > endYmd) continue;
    if (row.closing_value == null || !Number.isFinite(row.closing_value)) continue;
    if (!best || row.as_of_date >= best.as_of_date) best = row;
  }
  return best?.closing_value ?? null;
}
