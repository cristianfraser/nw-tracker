import { isHomeCurrency } from "../displayUnits.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { planCount } from "./purchases.js";

/**
 * Whether month-end anchors can be written from the billing detail: the card has a plan ledger, or
 * its billing frame is not the home currency. A peso statements-only master (the retired CMR card)
 * keeps its script-written peso valuations; a card in another frame cannot (a peso valuation is no
 * anchor of its per-currency walk, `assertCardFrameIsHome`), so without this it would be missing
 * from net worth until its first plan.
 */
export function cardHasBillingLedger(accountId: number): boolean {
  return planCount(accountId) > 0 || !isHomeCurrency(cardBillingCurrency(accountId));
}
