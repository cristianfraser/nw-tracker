/**
 * The US banks' calendar: the Federal Reserve's holidays, by their rules (12 U.S.C. and 5 U.S.C.
 * 6103 holidays, as the Federal Reserve observes them; docs/us-income-regime-plan.md). A payroll
 * deposit lands on a bank business day, so a W-2 pay date on a holiday or a weekend is paid the
 * business day before. Not the stock market's calendar (`marketHolidays.ts`): banks close on
 * Columbus Day and Veterans Day when the NYSE is open, and open on Good Friday when it is closed.
 *
 * - New Year's Day, Juneteenth (from 2021), Independence Day, Veterans Day and Christmas fall on
 *   their date; on a Sunday the Monday after is observed; on a Saturday the Federal Reserve does
 *   not close the Friday before (it observes nothing).
 * - Martin Luther King Jr. Day (third Monday of January), Washington's Birthday (third Monday of
 *   February), Memorial Day (last Monday of May), Labor Day (first Monday of September), Columbus
 *   Day (second Monday of October), Thanksgiving (fourth Thursday of November).
 */
import { addDaysIso } from "nw-tracker-contracts";
import { isWeekendYmd } from "./marketHolidays.js";

const ymd = (year: number, month: number, day: number) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** Day of week of a date (0 = Sunday). */
const weekday = (year: number, month: number, day: number) => new Date(Date.UTC(year, month - 1, day)).getUTCDay();

/** The `nth` (1-based) `dow` of the month; `nth` = -1 is the last. */
function nthWeekday(year: number, month: number, dow: number, nth: number): string {
  if (nth > 0) {
    const first = weekday(year, month, 1);
    return ymd(year, month, 1 + ((dow - first + 7) % 7) + 7 * (nth - 1));
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = weekday(year, month, lastDay);
  return ymd(year, month, lastDay - ((last - dow + 7) % 7));
}

/** A fixed-date holiday as the Federal Reserve observes it: Sunday → Monday, Saturday → none. */
function observedFixed(year: number, month: number, day: number): string | null {
  const dow = weekday(year, month, day);
  if (dow === 6) return null;
  return dow === 0 ? addDaysIso(ymd(year, month, day), 1) : ymd(year, month, day);
}

const byYear = new Map<number, ReadonlySet<string>>();

/** The Federal Reserve's observed holidays of `year`. */
export function usBankHolidays(year: number): ReadonlySet<string> {
  let set = byYear.get(year);
  if (!set) {
    const days = [
      observedFixed(year, 1, 1),
      nthWeekday(year, 1, 1, 3),
      nthWeekday(year, 2, 1, 3),
      nthWeekday(year, 5, 1, -1),
      year >= 2021 ? observedFixed(year, 6, 19) : null,
      observedFixed(year, 7, 4),
      nthWeekday(year, 9, 1, 1),
      nthWeekday(year, 10, 1, 2),
      observedFixed(year, 11, 11),
      nthWeekday(year, 11, 4, 4),
      observedFixed(year, 12, 25),
    ];
    set = new Set(days.filter((d): d is string => d != null));
    byYear.set(year, set);
  }
  return set;
}

/** A weekday the US banks are open. */
export function isUsBankBusinessDay(day: string): boolean {
  return !isWeekendYmd(day) && !usBankHolidays(Number(day.slice(0, 4))).has(day);
}

/** The day a payroll deposit scheduled for `day` lands: `day`, or the bank business day before it. */
export function usPayDateOn(day: string): string {
  let d = day;
  for (let i = 0; !isUsBankBusinessDay(d); i++) {
    if (i > 7) throw new Error(`US bank calendar: no business day within a week before ${day}`);
    d = addDaysIso(d, -1);
  }
  return d;
}

/** A scheduled pay date and the day the deposit lands (the bank business day on or before it). */
export type UsPayDate = { nominal: string; paid: string };

/**
 * A biweekly payroll's pay dates: every 14 days from `anchor`, scheduled no later than `lastNominal`
 * (null: no end), whose deposit lands in [`from`, `to`], oldest first.
 */
export function usBiweeklyPayDates(anchor: string, from: string, to: string, lastNominal: string | null): UsPayDate[] {
  const out: UsPayDate[] = [];
  // Start a period before `from`: a date scheduled just after it may land before it.
  let nominal = anchor;
  if (nominal < from) {
    const periods = Math.max(0, Math.floor((Date.parse(from) - Date.parse(anchor)) / (14 * 86_400_000)) - 1);
    nominal = addDaysIso(anchor, 14 * periods);
  }
  for (; nominal <= addDaysIso(to, 7) && (lastNominal == null || nominal <= lastNominal); nominal = addDaysIso(nominal, 14)) {
    const paid = usPayDateOn(nominal);
    if (paid >= from && paid <= to) out.push({ nominal, paid });
  }
  return out;
}
