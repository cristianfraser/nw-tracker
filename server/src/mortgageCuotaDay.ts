/**
 * The days of a loan's cuota, from the day of the month its own data states (`loan.cuota_day`,
 * `loanTerms.ts`): one rule for every reader — the schedule, the UF reminder, «Upcoming» and the demo.
 */
import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import { dayInMonth } from "./recurringPaymentMatch.js";

/** The day of `month` (YYYY-MM) a cuota is due from: the stated day, or a shorter month's last. */
export function mortgageCuotaDueOn(month: string, cuotaDay: number): string {
  return dayInMonth(month, cuotaDay);
}

/**
 * The month (YYYY-MM) of the cuota that can be paid on `day`: the one whose window holds it. A lender may
 * call a cuota due on the first day of its window or on the last (MetLife does), and both are of one cuota.
 */
export function mortgageCuotaCycleOf(day: string, cuotaDay: number): string {
  const month = day.slice(0, 7);
  return day >= mortgageCuotaDueOn(month, cuotaDay) ? month : addCalendarMonths(month, -1);
}

/** When the cuota of `cycleMonth` (YYYY-MM) can be paid: from its day through the day before the next one's. */
export function mortgageCuotaWindow(cycleMonth: string, cuotaDay: number): { start: string; end: string } {
  return {
    start: mortgageCuotaDueOn(cycleMonth, cuotaDay),
    end: addDaysIso(mortgageCuotaDueOn(addCalendarMonths(cycleMonth, 1), cuotaDay), -1),
  };
}
