/**
 * The Lider BCI card's own lines, as the grocery receipts (`storeReceiptApply.ts`) write them: the
 * card's master account, and the same-day-same-amount check that keeps a
 * receipt's line from duplicating a purchase the ledger already holds under another merchant
 * name.
 */
import { findLines, merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import { listCreditCardMasterAccountIdsForIssuer } from "./creditCardTree.js";
import { listingLineStoredAmount, type CcListingLine } from "./ccWebPasteParse.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";

/**
 * The BCI Lider master account; null while no statement has created it. Two or more throw: a receipt
 * could not know which card its line belongs to.
 */
export function liderMasterAccountId(): number | null {
  const masters = listCreditCardMasterAccountIdsForIssuer("bci");
  if (masters.length > 1) {
    throw new Error(`Cannot resolve the Lider master account: ${masters.length} card accounts are Lider's (${masters.join(", ")})`);
  }
  return masters[0] ?? null;
}

/**
 * A ledger line for the same day and the exact same signed amount, whatever its merchant text.
 *
 * The regular dedupe keys off (merchant, amount, date), which is right when both sides render the
 * merchant the same way — and the fetched CSV does match the PDF convention (`EXPRESS OLMO,
 * SANTIAGO` vs the statement's `EXPRESS OLMO, SANTIAGO (T)`, whose suffix the BCI normalizer
 * strips). What it cannot match is a hand-pasted line for the same purchase copied from a view
 * that names the merchant differently: a charge can sit in the open bucket as
 * «SUPERMERCADO PLAZA OLMO LTDA.» while this feed calls it «EXPRESS OLMO, SANTIAGO».
 *
 * Same card, same day, same exact peso amount is overwhelmingly the same purchase, so the feed
 * yields to whatever is already recorded. The cost of being wrong is bounded and self-correcting:
 * these lines live in the open web-paste bucket, which the month's statement settles (each billed
 * line restated as the statement's, `planBucketSettlement`) — and the statement, not this feed, is
 * what the facturación is ultimately reconciled against.
 */
export function findLedgerLineSameDayAndAmount(
  accountId: number,
  dateIso: string,
  amount: number,
  currency: string
): { merchant: string | null } | null {
  for (const row of findLines({ accountId, installmentFlag: 0, currency, amount })) {
    const rowIso =
      parseDdMmYyToIso(String(row.transaction_date ?? "")) ??
      parseDdMmYyToIso(String(row.posting_date ?? ""));
    if (rowIso === dateIso) return { merchant: row.merchant };
  }
  return null;
}

export type LiderLineClassification = {
  line: CcListingLine;
  /** Signed amount in the DB's convention (charges positive, payments negative), in the line's currency. */
  stored_amount: number;
  /** Set when an existing ledger line already covers this day+amount under another merchant. */
  same_day_amount_match: { merchant: string | null } | null;
};

/**
 * Split parsed lines into the ones to import and the ones an existing ledger line already covers
 * under a different merchant rendering. Exact-key duplicates and installment overlaps are NOT
 * filtered here — the shared import path recognises those and records them as skips, which is
 * better evidence than dropping them silently.
 */
export function classifyLiderLines(
  accountId: number,
  lines: readonly CcListingLine[]
): { importable: CcListingLine[]; sameDayAmount: LiderLineClassification[] } {
  const importable: CcListingLine[] = [];
  const sameDayAmount: LiderLineClassification[] = [];
  for (const line of lines) {
    const amountDb = listingLineStoredAmount(line);
    const match = findLedgerLineSameDayAndAmount(accountId, line.transaction_date, amountDb, line.currency);
    // A merchant the normal dedupe already matches needs no special handling — let the shared
    // path skip it as a duplicate so the reason shows up in the batch log.
    if (match && !merchantsMatchForCrossDedupe(match.merchant, line.merchant)) {
      sameDayAmount.push({ line, stored_amount: amountDb, same_day_amount_match: match });
      continue;
    }
    importable.push(line);
  }
  return { importable, sameDayAmount };
}
