/**
 * A pending listing an automatic declared payment names (2026-11-05). The bank lists some automatic
 * charges first under another name and posts them days later under their own: the car insurance as
 * «CONVENIO P.A.T.» on the 3rd/4th, then «SEG AUTO SANTANDER» on the 6th/7th, the same pesos. Both
 * names are patterns of one automatic `recurring_payments` entry; a listing under one pattern is
 * the pending listing of a listing under another pattern of the entry, for the same pesos, 0–7 days
 * later, when those pesos fit the entry's amount (a UF entry: at the UF of the later day).
 *
 * The rule is a pass of the listing line planner (`cards/listingLinePlan.ts`, pass 4e): the pending
 * line is restated as the posted row (one line, the purchase kept), or folded into the posted row's
 * line when both are on file; a pending row listed beside its posted row writes nothing.
 */
import { recurringPatternIndex, ufAmountFits, type RecurringEntry } from "./recurringPaymentMatch.js";
import { listRecurringPayments } from "./recurringPaymentsStore.js";
import { ufProjector } from "./ufProjection.js";
import { dayWithinWindow } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { sameCoin } from "./matching/money.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import type { ListingRecurringFacts } from "./cards/listingLinePlan.js";

/** What the listing import reports of the rule (`ListingLinePlan.recurring`, as written). */
export type RecurringPendingResult = {
  replaced: { entry: string; pending_line_id: number | null; posted_line_id: number | null; outcome: "restated" | "folded" | "row_skipped" | "left_plan_line" }[];
  ambiguous: string[];
};

/**
 * Whether `pending` is the pending listing of `posted` for `entry` (pure): two different names of
 * the entry, the same pesos, the posted one within `MATCH_WINDOWS.recurring_pending` after, and its
 * pesos fitting the entry at the posted day's UF only (`daysAfter` 0 — narrower than the occurrence
 * matcher's, which lets a listing be priced up to five days later).
 */
export function recurringPendingFits(
  entry: RecurringEntry,
  pending: ListingRecurringFacts,
  posted: ListingRecurringFacts,
  ufOn: (ymd: string) => number
): boolean {
  // A UF-priced declared payment posts in pesos: only peso charges can be one.
  if (!isHomeCurrency(pending.currency) || !isHomeCurrency(posted.currency)) return false;
  if (!(pending.amount > 0) || !sameCoin(pending.amount, posted.amount, HOME_CURRENCY)) return false;
  const kp = recurringPatternIndex(entry, pending.merchant);
  const ks = recurringPatternIndex(entry, posted.merchant);
  if (kp < 0 || ks < 0 || kp === ks) return false;
  return dayWithinWindow(pending.date, posted.date, MATCH_WINDOWS.recurring_pending) && ufAmountFits(entry, Math.round(posted.amount), posted.date, ufOn, 0);
}

/**
 * The rule over the declared entries on file, for the planner: the entry's name when `pending` is
 * the pending listing of `posted` (the first entry that says so), else null. Null when no entry can
 * say it (only automatic UF entries with an amount check and two names).
 */
export function recurringPendingRule(): ((pending: ListingRecurringFacts, posted: ListingRecurringFacts) => string | null) | null {
  const entries = listRecurringPayments().filter((e) => !e.manual && e.patterns.length >= 2 && e.currency === "uf" && e.amount_tolerance_pct != null); // convention-ok: only a UF-priced declared payment has two names the bank lists under
  if (entries.length === 0) return null;
  const uf = ufProjector();
  return (pending, posted) => entries.find((e) => recurringPendingFits(e, pending, posted, uf.ufOn))?.name ?? null;
}
