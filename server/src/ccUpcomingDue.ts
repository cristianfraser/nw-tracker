import type { NavCardUpcomingDue } from "nw-tracker-contracts/dto";
import { daysBetweenIso } from "nw-tracker-contracts";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { buildDashboardCcUpcomingPayments } from "./dashboardCcUpcomingPayments.js";
import { CREDIT_CARD_GROUP_SLUG } from "./navTreeModel.js";

/**
 * The credit-card node's «due in N days» (`upcoming_due` on its card metrics): the pay-by days of
 * the facturaciones still owed (the home «Upcoming» rows), earliest first, one per day, with the days
 * from Chile today. Keyed by the node's slug for `buildNavCardMetricsBySlug`; empty when nothing is owed.
 */
export function creditCardUpcomingDueBySlug(): Record<string, NavCardUpcomingDue[]> {
  const today = chileCalendarTodayYmd();
  const days = new Set<string>();
  for (const month of buildDashboardCcUpcomingPayments().months) {
    for (const p of month.payments) days.add(p.row.pay_by_iso);
  }
  if (days.size === 0) return {};
  const due = [...days].sort().map((due_iso) => ({ due_iso, days_until: daysBetweenIso(today, due_iso), overdue: due_iso < today }));
  return { [CREDIT_CARD_GROUP_SLUG]: due };
}
