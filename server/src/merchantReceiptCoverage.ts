/**
 * Which merchant receipts no card statement on file can bill (`merchant_receipt_coverage`).
 *
 * A receipt names the card it charged. It pairs with a card line dated up to the receipt window
 * after it (`merchantExpenseNotes.ts`), so it can only ever pair when a statement of that card
 * reaches back to those days. Two states are therefore final for the documents on file, and are
 * stored instead of leaving the receipt «waiting for its charge» for ever:
 *
 * - `card_not_on_file`: no account answers to the card the receipt names;
 * - `before_first_statement`: the last day its charge can be dated is before the first day the
 *   card's statements reach back to — the earliest printed period start or line date among them.
 *   The earliest of both, so a statement that prints no period still bounds what it holds, and a
 *   cuota line dated at its purchase only moves the bound back (fewer receipts are final).
 *
 * The table is rewritten whole from the receipts and statements on file, after every merchant
 * document and every card statement import: a statement imported later that covers the receipt
 * drops its row, and the receipt waits (or pairs) again. A receipt that names no card, or whose
 * card has no statement yet, is not judged. Pairing itself stays derived and reads nothing here.
 */
import { addDaysIso } from "nw-tracker-contracts";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { statementsCoverFrom } from "./cards/statementCoverage.js";
import { db } from "./db.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

export type MerchantReceiptCoverageReason = "card_not_on_file" | "before_first_statement";

/** Why no statement on file can bill a receipt of that card issued that day, or null when one may. */
export function receiptCoverage(
  issuedOn: string,
  account: { accountId: number | null; coverFrom: string | null }
): { reason: MerchantReceiptCoverageReason; covered_from: string | null } | null {
  if (account.accountId == null) return { reason: "card_not_on_file", covered_from: null };
  if (account.coverFrom == null) return null;
  const lastChargeDay = addDaysIso(issuedOn, MATCH_WINDOWS.receipt.daysAfter);
  return lastChargeDay < account.coverFrom ? { reason: "before_first_statement", covered_from: account.coverFrom } : null;
}

/** Rewrite `merchant_receipt_coverage` from the receipts and the statements on file. */
export function settleMerchantReceiptCoverage(now: Date = new Date()): void {
  const receipts = db.prepare(`SELECT id, issued_on, card_last4 FROM merchant_receipts WHERE card_last4 IS NOT NULL`).all() as {
    id: number;
    issued_on: string;
    card_last4: string;
  }[];
  const byCard = new Map<string, { accountId: number | null; coverFrom: string | null }>();
  const cardOf = (last4: string) => {
    let known = byCard.get(last4);
    if (!known) {
      const accountId = resolveMasterAccountIdForImportCardLast4(last4);
      known = { accountId, coverFrom: accountId == null ? null : statementsCoverFrom(accountId) };
      byCard.set(last4, known);
    }
    return known;
  };
  const stored = new Map(
    (db.prepare(`SELECT receipt_id, reason, covered_from FROM merchant_receipt_coverage`).all() as { receipt_id: number; reason: string; covered_from: string | null }[]).map((r) => [
      r.receipt_id,
      r,
    ])
  );
  const upsert = db.prepare(
    `INSERT INTO merchant_receipt_coverage (receipt_id, state, reason, covered_from, settled_at) VALUES (?, 'no_statement_covers', ?, ?, ?)
     ON CONFLICT(receipt_id) DO UPDATE SET reason = excluded.reason, covered_from = excluded.covered_from, settled_at = excluded.settled_at`
  );
  const remove = db.prepare(`DELETE FROM merchant_receipt_coverage WHERE receipt_id = ?`);
  db.transaction(() => {
    for (const r of receipts) {
      const verdict = receiptCoverage(r.issued_on, cardOf(r.card_last4));
      const was = stored.get(r.id);
      stored.delete(r.id);
      if (verdict == null) {
        if (was) remove.run(r.id);
      } else if (!was || was.reason !== verdict.reason || was.covered_from !== verdict.covered_from) {
        upsert.run(r.id, verdict.reason, verdict.covered_from, now.toISOString());
      }
    }
    // A receipt that no longer names a card (none does today) keeps no row.
    for (const id of stored.keys()) remove.run(id);
  })();
}

/** The stored reason of each receipt of one source, in the receipts' order; null where a statement may cover it. */
export function receiptCoverageOfSource(sourceRef: string): (MerchantReceiptCoverageReason | null)[] {
  return (
    db
      .prepare(
        `SELECT c.reason FROM merchant_receipts r JOIN merchant_document_sources s ON s.id = r.source_id
         LEFT JOIN merchant_receipt_coverage c ON c.receipt_id = r.id
         WHERE s.source_ref = ? ORDER BY r.id`
      )
      .all(sourceRef) as { reason: MerchantReceiptCoverageReason | null }[]
  ).map((r) => r.reason);
}
