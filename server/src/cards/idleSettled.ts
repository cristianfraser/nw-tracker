/**
 * The Pasivos nav's rule for a card that is done (`cards/lifecycle.ts` holds the card's states): it
 * stopped billing and owes nothing. Apart from `lifecycle.ts` because what a card owes today is read
 * through the owed walk and the displayed balance, which themselves read the card's lifecycle.
 */
import { ccOwedByCurrencyAtYmd } from "../ccOwedWalk.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { HOME_CURRENCY, roundToCurrency } from "../displayUnits.js";
import { latestCreditCardDisplayedBalance } from "../valuationLatest.js";
import { cardStoppedBilling } from "./lifecycle.js";

/**
 * What the card owes today is nothing, in every currency: the per-currency owed walk the card's
 * value reads (`ccOwedByCurrencyAtYmd`, each sub-balance at its coin), else — a card with no walk
 * on file — today's displayed balance (`latestCreditCardDisplayedBalance`, the card page's figure).
 */
function cardOwesNothingToday(accountId: number): boolean {
  const today = chileCalendarTodayYmd();
  const mark = ccOwedByCurrencyAtYmd(accountId, today);
  if (mark != null) return Object.entries(mark.owed).every(([c, qty]) => roundToCurrency(qty, c) === 0);
  const shown = latestCreditCardDisplayedBalance(accountId, today);
  return shown == null || roundToCurrency(shown.value_clp, HOME_CURRENCY) === 0;
}

/**
 * The card stopped billing ({@link cardStoppedBilling}) and owes nothing today in any currency: it
 * leaves the Pasivos nav (`liabilityTree.ts`), like a retired card, and stays a member of its group.
 * A card that stopped billing by the statement-age rule but still owes (a revolving balance) stays.
 * Nav only: the chart rule (`CARD_CHART_INACTIVE`) and the control panel's tree keep it.
 */
export function cardIdleSettled(accountId: number): boolean {
  return dbStateMemo("card_lifecycle_idle_settled", accountId, () =>
    cardStoppedBilling(accountId) && cardOwesNothingToday(accountId)
  );
}
