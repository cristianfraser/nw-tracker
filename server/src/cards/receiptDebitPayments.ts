/**
 * The bank debits a payment receipt stands for whose card statement is missing while a later one is on file
 * (`paymentOnMissingStatement`): no statement line or header will pair them (`ccPaymentMirrors.ts`), so the
 * receipt, which names the card, makes them the payment. They end as the receipt would have written them before
 * the debit was listed (`santanderCcPaymentReceipts.ts`): the transfer, its receipt's record confirmed by the
 * bank, no card line. Asked when the receipt is applied and after each statement import, as either can be last.
 */
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { paymentOnMissingStatement } from "../ccPlantedPayments.js";
import { db } from "../db.js";
import { HOME_CURRENCY } from "../displayUnits.js";
import { minorAmountSql } from "../moneySql.js";
import { bankPostedOn } from "../movementBankPostings.js";
import { FLOW_KIND_PAGO_TARJETA } from "../movementFlowType.js";
import { promoteSingleLegToTransfer } from "../movementWrites.js";
import { confirmSyntheticCcPaymentForTransferLeg, recordSyntheticCcPaymentTransfer } from "../santanderSyntheticCcPayments.js";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";

/** What a receipt says it paid: the debt's own currency and amount. */
export type ReceiptDebt = { card_last4: string; paid_on: string; currency: string; amount: number };

/** The note of a card payment written from its receipt, whichever of the receipt and the debit came first. */
export function receiptPaymentNote(debt: ReceiptDebt): string {
  return isHomeCurrency(debt.currency)
    ? `Pago tarjeta espejo (comprobante ${debt.paid_on} → abono tarjeta ·${debt.card_last4})`
    : `Pago tarjeta espejo (divisas: comprobante ${debt.paid_on} → abono tarjeta ·${debt.card_last4} US$${debt.amount.toFixed(2)})`;
}

const selClaimedDebits = db.prepare(
  `SELECT c.message_id, c.card_last4, c.paid_on, c.debt_currency AS currency, ${minorAmountSql("c.debt_amount_minor", "c.debt_currency")} AS amount,
          m.id AS movement_id, m.account_id AS paid_from_id, ${minorAmountSql("m.amount_minor", "m.currency")} AS signed_pesos, e.source_kind
   FROM card_payment_receipt_claims c JOIN movements m ON m.flow_id = c.flow_id
   LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
   WHERE c.debt_currency IS NOT NULL AND m.account_id IS NOT NULL AND m.currency = ? AND m.amount_minor < 0
   ORDER BY m.id`
);

type ClaimedDebit = ReceiptDebt & { message_id: string; movement_id: number; paid_from_id: number; signed_pesos: number; source_kind: string | null };

/** Makes those debits of the card the payments they are; returns the movements it changed. */
export function settleReceiptDebitsOfMissingStatements(cardAccountId: number): number[] {
  const changed: number[] = [];
  for (const d of selClaimedDebits.all(HOME_CURRENCY) as ClaimedDebit[]) {
    if (resolveMasterAccountIdForImportCardLast4(d.card_last4) !== cardAccountId) continue;
    if (!paymentOnMissingStatement(cardAccountId, d.currency, d.paid_on)) continue;
    if (d.source_kind !== "cartola" && d.source_kind !== "daily_listing") {
      throw new Error(`movement ${d.movement_id}: a receipt stands for it, and it is no row of a bank document (${d.source_kind ?? "no evidence"})`);
    }
    const postedOn = bankPostedOn(d.movement_id, d.paid_from_id);
    db.transaction(() => {
      const promoted = promoteSingleLegToTransfer(d.movement_id, {
        fromAccountId: d.paid_from_id,
        toAccountId: cardAccountId,
        note: receiptPaymentNote(d),
        unitsDelta: null,
        occurredOn: null,
        flowKind: FLOW_KIND_PAGO_TARJETA,
        ...(isHomeCurrency(d.currency) ? {} : { counter: { amount: d.amount, currency: d.currency } }),
      });
      if (!promoted) throw new Error(`movement ${d.movement_id} is no single-leg debit any more — not made a card payment`);
      recordSyntheticCcPaymentTransfer(d.movement_id, d.message_id, -d.signed_pesos, d.paid_on);
      confirmSyntheticCcPaymentForTransferLeg(d.movement_id, postedOn, d.source_kind === "cartola" ? "cartola" : "ultimos_xlsx");
    })();
    changed.push(d.movement_id);
  }
  return changed;
}
