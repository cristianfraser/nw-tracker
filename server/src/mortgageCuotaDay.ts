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

/** When the cuota of `cycleMonth` (YYYY-MM) can be paid: from its day through the day before the next one's. */
export function mortgageCuotaWindow(cycleMonth: string, cuotaDay: number): { start: string; end: string } {
  return {
    start: mortgageCuotaDueOn(cycleMonth, cuotaDay),
    end: addDaysIso(mortgageCuotaDueOn(addCalendarMonths(cycleMonth, 1), cuotaDay), -1),
  };
}
