import { isCcPaymentMerchant, isCcUsdDebtAbonoMerchant } from "nw-tracker-contracts";
import { fixedBankDescriptionPattern } from "./cards/bankDescriptionRules.js";
import { requireStoredCardLineKind } from "./cards/lineKinds.js";

/**
 * How a checking account's description names a card payment (`bankDescriptionRules.json`
 * `cc_payment`): MONTO CANCELADO, PAGO … TARJETA, a traspaso to the card or the overdraft line, a
 * divisas purchase, a CMR online payment. The card side's own names are {@link isCcPaymentMerchant}.
 */
export const CC_PAYMENT_DESC_RE = fixedBankDescriptionPattern("cc_payment");

const OVERDRAFT_LINE_PAYMENT_RE = /TRASPASO(?:\s+\w+)*\s+A\s+L[IÍ]NEA\s+CR[EÉ]DITO/i;

export function paysOverdraftLine(text: string): boolean {
  return OVERDRAFT_LINE_PAYMENT_RE.test(text);
}

/**
 * A checking debit's text that says it pays a card. Paying the overdraft line does not, though
 * {@link CC_PAYMENT_DESC_RE} keeps it: for the checking gastos it is an internal transfer all the same.
 */
export function checkingTextPaysCard(text: string): boolean {
  return CC_PAYMENT_DESC_RE.test(text) && !paysOverdraftLine(text);
}

/**
 * The previous facturación's payment date printed in a statement header
 * (`cc_statements.monto_pagado_anterior_date`, migration 166). The import stores it as ISO or
 * not at all, so every reader of header payments — the owed walk, the cuota retirement and the
 * payment-mirror evidence — takes it through here: anything else is bad stored state and
 * throws rather than being re-parsed, skipped or passed on raw.
 */
export function requireHeaderPagoIso(statementDate: string, raw: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error(`cc_statements ${statementDate}: invalid monto_pagado_anterior_date ${raw}`);
  }
  return raw;
}

/** A stored card line, as far as its kind goes (`cc_statement_lines.kind`, `cards/lineKinds.ts`). */
export type StoredLineKindRef = { id: number; kind: string | null };

/**
 * A stored line that pays the card: its kind is `card_payment` (PAGO, MONTO CANCELADO, ABONO and
 * the other stream's ABONO DE DIVISAS, decided once when the line was written). A traspaso de
 * deuda leg is `card_debt_transfer`, never a payment.
 */
export function isCardPaymentLine(line: StoredLineKindRef): boolean {
  return requireStoredCardLineKind(line.kind, line.id) === "card_payment";
}

/** A stored traspaso de deuda leg (non-frame debt moved onto the peso side; no cash moved). */
export function isCardDebtTransferLine(line: StoredLineKindRef): boolean {
  return requireStoredCardLineKind(line.kind, line.id) === "card_debt_transfer";
}

/**
 * How a line that is not stored yet (a listing row being imported) names a payment of billed debt:
 * the classifier's own payment wording, PAGO / MONTO CANCELADO / ABONO and «ABONO DE DIVISAS»
 * (substring — some formats suffix it). Stored lines are read by kind ({@link isCardPaymentLine}).
 */
export function isCcPaymentOrUsdDebtAbonoMerchant(
  merchant: string | null | undefined
): boolean {
  return isCcPaymentMerchant(merchant) || isCcUsdDebtAbonoMerchant(merchant);
}
