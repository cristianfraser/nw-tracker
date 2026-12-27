/**
 * The card line of a payment the app knows before the bank lists it (a receipt, a hand entry), planted
 * unless the bank's documents bill the payment already (`cardPaymentPairing.ts`).
 *
 * The documents are paired with every payment of that money each time, so the end state is the same in any
 * order: when the new payment is the one a document bills, the payment that held it until now has none, and
 * its line is the one planted. The writer writes its transfer (and its own record) first.
 */
import { HEADER_EVIDENCE, paymentOnMissingStatement, recordPlantedPaymentLine } from "../ccPlantedPayments.js";
import { creditCardMasterMetaForAccount, webPasteLineDedupeKey, webPasteListingDedupeKeys } from "../ccWebPasteParse.js";
import { listingLineFromCardListingLine } from "../cardListingLines.js";
import { db } from "../db.js";
import { requireAt } from "../requireAt.js";
import { pairCardPayments, type CardPaymentEvidence } from "./cardPaymentPairing.js";
import { cardPaymentEvidence, cardPaymentsOnFile, sameMoney, type CardPaymentOnFile } from "./cardPaymentsOnFile.js";
import { reportCardPaymentTies } from "./cardPaymentTies.js";
import { insertLines } from "./lineWrites.js";
import { plantedPaymentListingLine } from "./plantedPaymentLine.js";

type AnnouncedPayment = { source: "cc_santander_receipt" | "cc_manual_payment"; currency: string; amount: number; paid_on: string };

export type PlantedCardPayment =
  | { card_line: "planted" | "already_planted"; line_id: number }
  /** The bank bills it: on this exact line, or on another line or only in a statement's header. */
  | { card_line: "bank_line_on_file" | "billed"; merchant: string | null }
  /** Its statement is missing and a later one, which counts it, is on file. */
  | { card_line: "statement_missing" };

const selMerchant = db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`);
const selOpenLines = db.prepare(
  `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.source_kind = 'listing_open' AND (l.dedupe_key = ? OR l.dedupe_key GLOB ?)`
);
const selTransferHand = db.prepare(`SELECT id FROM cc_manual_payments WHERE transfer_movement_id = ?`);

export function plantCardPayment(accountId: number, payment: AnnouncedPayment): PlantedCardPayment {
  const payments = cardPaymentsOnFile(accountId, [payment]);
  const own = payments.filter((p) => p.source === payment.source && p.planted_line_id == null && p.paid_on === payment.paid_on && sameMoney(p, payment)).at(-1);
  if (own == null) throw new Error(`Account ${accountId}: the payment of ${payment.paid_on} being planted has no transfer on file`);
  const evidence = cardPaymentEvidence(accountId);
  const before = pairCardPayments(payments.filter((p) => p !== own), evidence).left;
  const now = pairCardPayments(payments, evidence);
  const by = now.held.get(own);

  const displaced = [...now.left].filter(isAnnounced).find((p) => p !== own && !before.has(p) && p.planted_line_id == null);
  let result: PlantedCardPayment;
  // One the bank only listed is planted: that line's own row, or folded into it by the next listing.
  if (by == null || by.kind === "listing_line") result = plant(accountId, payment, linesOfOtherPayments(own, payments, now.held));
  else {
    if (displaced) replant(accountId, displaced, linesOfOtherPayments(displaced, payments, now.held));
    result = { card_line: "billed", merchant: by.line_id == null ? HEADER_EVIDENCE : (selMerchant.get(by.line_id) as { merchant: string | null }).merchant };
  }
  reportCardPaymentTies(accountId);
  return result;
}

/**
 * The receipts whose own statement is missing while a later one is on file: they have no planted line, and
 * need one once that statement is on file and bills them nowhere. Asked before a statement import, given back
 * to {@link plantReceiptsNotBilled} after it. One a person deleted the line of is none of these.
 */
export function receiptsWithStatementMissing(accountId: number): number[] {
  return cardPaymentsOnFile(accountId, null).flatMap((p) => (isWaiting(accountId, p) ? [p.movement_id!] : []));
}

function isWaiting(accountId: number, p: CardPaymentOnFile): boolean {
  return p.source === "cc_santander_receipt" && p.movement_id != null && p.planted_line_id == null && paymentOnMissingStatement(accountId, p.currency, p.paid_on);
}

export function plantReceiptsNotBilled(accountId: number, movementIds: readonly number[]): void {
  if (movementIds.length === 0) return;
  for (const id of movementIds) {
    // Read again each time: the line just planted is on file.
    const payments = cardPaymentsOnFile(accountId, null);
    const p = payments.find((o) => o.movement_id === id);
    if (p == null || p.planted_line_id != null || !isAnnounced(p) || isWaiting(accountId, p)) continue;
    const { left, held } = pairCardPayments(payments, cardPaymentEvidence(accountId));
    if (left.has(p)) plant(accountId, p, linesOfOtherPayments(p, payments, held));
  }
}

const isAnnounced = (p: CardPaymentOnFile): p is CardPaymentOnFile & AnnouncedPayment => p.source === "cc_santander_receipt" || p.source === "cc_manual_payment";

/** The open-bucket lines that are another payment of the same day: planted for it, or the bank's listing of it. */
function linesOfOtherPayments(p: CardPaymentOnFile, payments: readonly CardPaymentOnFile[], held: ReadonlyMap<CardPaymentOnFile, CardPaymentEvidence>): Set<number> {
  return new Set(payments.filter((o) => o !== p && o.paid_on === p.paid_on).flatMap((o) => o.planted_line_id ?? held.get(o)?.line_id ?? []));
}

/** The line of a payment whose document turned out to be another payment's: a hand entry waits for the bank again. */
function replant(accountId: number, payment: CardPaymentOnFile & AnnouncedPayment, others: ReadonlySet<number>): void {
  const planted = plant(accountId, payment, others);
  if (payment.source !== "cc_manual_payment" || payment.movement_id == null || planted.card_line !== "planted") return;
  const hand = selTransferHand.get(payment.movement_id) as { id: number };
  db.prepare(`UPDATE cc_manual_payments SET confirmed_on = NULL, confirmed_by_line_merchant = NULL, planted_line_id = ? WHERE id = ?`).run(planted.line_id, hand.id);
}

function plant(accountId: number, payment: AnnouncedPayment, linesOfOthers: ReadonlySet<number>): PlantedCardPayment {
  if (payment.source === "cc_santander_receipt" && paymentOnMissingStatement(accountId, payment.currency, payment.paid_on)) return { card_line: "statement_missing" };
  const line = listingLineFromCardListingLine(plantedPaymentListingLine(accountId, payment));
  const { cardGroup } = creditCardMasterMetaForAccount(accountId);
  // Equal payments of one day are listed as one row each, told apart by their place (`webPasteListingDedupeKeys`).
  const base = webPasteLineDedupeKey(cardGroup, line);
  const listedBefore = (selOpenLines.all(accountId, base, `${base}#dup*`) as { id: number }[]).filter((l) => linesOfOthers.has(l.id)).length;
  const lines = Array.from({ length: listedBefore + 1 }, () => ({ ...line }));
  const { inserted } = insertLines(accountId, { lines, errors: [] }, payment.source);
  // Registered as planted: a bank listing under other wording replaces it (ccPlantedPayments.ts).
  const rec = recordPlantedPaymentLine(
    accountId,
    payment.source,
    { currency: payment.currency, amount: payment.amount, paid_on: payment.paid_on },
    requireAt(webPasteListingDedupeKeys(cardGroup, lines), listedBefore, "planted payment line key"),
    inserted > 0
  );
  if (rec.kind === "planted" || rec.kind === "already_planted") return { card_line: rec.kind, line_id: rec.line_id };
  return rec.kind === "bank_line_on_file" ? { card_line: rec.kind, merchant: rec.merchant } : { card_line: "billed", merchant: null };
}
