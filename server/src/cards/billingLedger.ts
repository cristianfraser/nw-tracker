import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { isHomeCurrency } from "../displayUnits.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { planCount } from "./purchases.js";

const selectStatement = db.prepare(`SELECT 1 FROM cc_statements WHERE account_id = ? LIMIT 1`);
const selectValuation = db.prepare(`SELECT 1 FROM valuations WHERE account_id = ? LIMIT 1`);
const selectAnchor = db.prepare(`SELECT 1 FROM cc_owed_anchors WHERE account_id = ? LIMIT 1`);

/**
 * The card's peso values were written apart from its statements (the retired CMR card, whose billing the detail does not
 * model): every value the app writes comes with its anchor (`cc_owed_anchors`), and those have none.
 */
const valuesWrittenApart = (accountId: number): boolean => selectValuation.get(accountId) != null && selectAnchor.get(accountId) == null;

/**
 * Whether month-end anchors can be written from the billing detail: a statement or the bank's listing of the card is on
 * file (each states what was owed, plans or not), or it has a plan, or its billing frame is not the home currency (a peso
 * valuation is no anchor of its per-currency walk, `assertCardFrameIsHome`). Not a card whose peso values were
 * written apart ({@link valuesWrittenApart}): those stand as they are.
 */
export function cardHasBillingLedger(accountId: number): boolean {
  return dbStateMemo("card_has_billing_ledger", accountId, () => {
    if (planCount(accountId) > 0 || !isHomeCurrency(cardBillingCurrency(accountId))) return true;
    return selectStatement.get(accountId) != null && !valuesWrittenApart(accountId);
  });
}

/** Whether nothing on file says what the card owes: no ledger, no value written apart from one, no anchor. */
export function cardDebtNeverStated(accountId: number): boolean {
  return !cardHasBillingLedger(accountId) && selectValuation.get(accountId) == null && selectAnchor.get(accountId) == null;
}

/** Whether the card's month ends are still to be written from what is on file (a database from before statements alone were enough). */
export function cardAnchorsMissing(accountId: number): boolean {
  return cardHasBillingLedger(accountId) && selectAnchor.get(accountId) == null;
}
