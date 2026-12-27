/**
 * The card's credit line for a payment the app plants, as a listing line (debt-positive, a credit negative):
 * a receipt's as Santander's feed will list it, a hand entry's under the bank's usual wording.
 */
import { ddMmYyyyFromIso, type CardListingLine } from "nw-tracker-contracts";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { cardPrimaryStatementCurrency } from "./cardCurrencies.js";

/** The amount as the feed writes an `Importe`: dots between thousands, a comma before the decimals, no symbol. */
function santanderImporteToken(amount: number, decimals: 0 | 2): string {
  const fixed = amount.toFixed(decimals);
  const [intPart, fraction] = fixed.split(".");
  const grouped = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return fraction != null ? `${grouped},${fraction}` : grouped;
}

/**
 * The card's credit line for a receipt, exactly as the Santander feed will list the same payment
 * (merchant «PAGO» / «ABONO DE DIVISAS», dated the payment day, the feed's raw rendering), so the
 * feed row dedupes on the one-shot key. Mirrors `santanderMovementRowToLine` in
 * `ingest/src/santander/cardFeed.ts` for a `Comercio`-less `H` row; a test holds the two together.
 */
export function santanderReceiptCardLine(receipt: {
  paid_on: string;
  amount_clp: number;
  amount_usd: number | null;
}): CardListingLine {
  const isUsd = receipt.amount_usd != null;
  const merchant = isUsd ? "ABONO DE DIVISAS" : "PAGO";
  const importe = isUsd ? santanderImporteToken(receipt.amount_usd!, 2) : santanderImporteToken(receipt.amount_clp, 0);
  const magnitude = isUsd ? Number(receipt.amount_usd!.toFixed(2)) : Math.round(receipt.amount_clp);
  const fecha = ddMmYyyyFromIso(receipt.paid_on);
  return {
    date: receipt.paid_on,
    merchant,
    currency: isUsd ? "usd" : "clp",
    amount: -magnitude,
    raw_text: [fecha, merchant, merchant, importe].join(" "),
    // The feed lists every payment as the holder's.
    holder: "titular",
  };
}

/** The credit line of a payment entered by hand on `accountId`. */
function manualPaymentListingLine(accountId: number, payment: { currency: string; amount: number; paid_on: string }): CardListingLine {
  // A payment in the currency the card's main statement is in is its «PAGO»; one of a debt billed
  // in another currency is that side's «ABONO DE DIVISAS» (the bank's own wording).
  const merchant = payment.currency === cardPrimaryStatementCurrency(accountId) ? "PAGO" : "ABONO DE DIVISAS";
  return {
    date: payment.paid_on,
    merchant,
    currency: payment.currency,
    amount: -payment.amount,
    raw_text: `${ddMmYyyyFromIso(payment.paid_on)} ${merchant} (pago ingresado a mano)`,
    holder: "titular",
  };
}

/** The line of a payment a receipt (`cc_santander_receipt`) or a person (`cc_manual_payment`) announced. */
export function plantedPaymentListingLine(
  accountId: number,
  payment: { source: "cc_santander_receipt" | "cc_manual_payment"; currency: string; amount: number; paid_on: string }
): CardListingLine {
  if (payment.source === "cc_manual_payment") return manualPaymentListingLine(accountId, payment);
  const home = isHomeCurrency(payment.currency);
  return santanderReceiptCardLine({ paid_on: payment.paid_on, amount_clp: home ? payment.amount : 0, amount_usd: home ? null : payment.amount });
}
