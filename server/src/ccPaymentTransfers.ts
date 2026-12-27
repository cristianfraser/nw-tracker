/** The payments into a card by the transfers on file, for the planners that say which one a statement bills. */
import { cardCreditedOnSql } from "./ccPaymentMirrorEvidence.js";
import type { CardPaymentMade } from "./cards/plantedPaymentHolders.js";
import { db } from "./db.js";
import { sameCoin } from "./matching/money.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_PAGO_TARJETA } from "./movementFlowType.js";

// Every `pago_tarjeta` transfer into the card, in the currency of the debt it paid (the counter leg of a
// divisas payment).
const selPaymentsIntoCard = db.prepare(
  `SELECT m.id, ${cardCreditedOnSql("m")} AS paid_on, COALESCE(m.counter_currency, m.currency) AS currency,
          CASE WHEN m.counter_currency IS NULL THEN ${minorAmountSql("m.amount_minor", "m.currency")}
               ELSE ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} END AS amount
   FROM movements m
   WHERE m.to_account_id = ? AND m.account_id IS NULL AND m.flow_kind = ?
   ORDER BY m.id DESC`
);

/**
 * The card's payments on file of the money the planted payments pay, each planted one's own left out:
 * a planting writer writes its transfer first, so a payment's own is the newest of its day.
 */
export function otherPaymentsInto(accountId: number, planted: readonly CardPaymentMade[]): CardPaymentMade[] {
  if (planted.length === 0) return [];
  const onFile = (selPaymentsIntoCard.all(accountId, FLOW_KIND_PAGO_TARJETA) as { id: number; paid_on: string; currency: string; amount: number }[]).map(
    (p) => ({ ...p, own: false })
  );
  const pays = (r: CardPaymentMade, p: { currency: string; amount: number }) => p.currency === r.currency && sameCoin(p.amount, r.amount, r.currency);
  for (const r of planted) {
    const own = onFile.find((p) => !p.own && p.paid_on === r.paid_on && pays(r, p));
    if (own) own.own = true;
  }
  return onFile
    .filter((p) => !p.own && planted.some((r) => pays(r, p)))
    .map((p) => ({ currency: p.currency, amount: p.amount, paid_on: p.paid_on }));
}
