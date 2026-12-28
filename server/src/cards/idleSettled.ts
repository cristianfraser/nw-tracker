/**
 * The Pasivos nav's rule for a card that is done (`cards/lifecycle.ts` holds the card's states): it
 * stopped billing and owes nothing. Apart from `lifecycle.ts` because what a card owes today is read
 * through the owed walk, which itself reads the card's lifecycle.
 */
import { ccOwedOnFileAtYmd } from "../ccOwedOnFile.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { roundToCurrency } from "../displayUnits.js";
import { cardOwesNothingFrom } from "./cardDebtKnown.js";
import { cardStoppedBilling } from "./lifecycle.js";

/**
 * The card owes nothing today, as a positive finding: the per-currency owed walk
 * (`ccOwedOnFileAtYmd`, from the newest anchor on or before today — an anchor dated today
 * counts) exists and every sub-balance it holds rounds to exactly zero in its own coin. A negative
 * sub-balance (the card in credit) is not zero. An unknown reading — no anchor on or before today,
 * or a walk with no sub-balance — is not «owes nothing»: the card stays in the nav.
 *
 * Only the walk is read: stored anchors and evidence, never a live rate. The card's displayed
 * balance (`latestCreditCardDisplayedBalance`) is not a fallback: it reads the billing-detail
 * bundle, which prices unpaid non-frame amounts at the live rate, and this runs inside
 * `dbStateMemo`, whose builds may read no live input.
 */
export function cardOwesNothingToday(accountId: number): boolean {
  const mark = ccOwedOnFileAtYmd(accountId, chileCalendarTodayYmd(), { strictlyBefore: false });
  if (mark == null) return false;
  const subBalances = Object.entries(mark.owed);
  return subBalances.length > 0 && subBalances.every(([c, qty]) => roundToCurrency(qty, c) === 0);
}

/**
 * The card stopped billing ({@link cardStoppedBilling}) and owes nothing today in any currency
 * (`cardOwesNothingToday`): it leaves the Pasivos sidebar nav (`liabilityTree.ts`), like a retired
 * card, and stays a member of its group. A card that stopped billing by the statement-age rule but
 * still owes (a revolving balance), is in credit, or whose owed figure is unknown stays. A card whose statements stopped
 * while it owed leaves once a payment or a person's word settles it (`cardOwesNothingFrom`). Sidebar
 * only: the chart tree (`getNavChartGroupNodeBySlug`), the chart rule (`CARD_CHART_INACTIVE`) and
 * the control panel's tree keep it.
 */
export function cardIdleSettled(accountId: number): boolean {
  return dbStateMemo("card_lifecycle_idle_settled", accountId, () =>
    cardOwesNothingFrom(accountId) != null || (cardStoppedBilling(accountId) && cardOwesNothingToday(accountId))
  );
}
