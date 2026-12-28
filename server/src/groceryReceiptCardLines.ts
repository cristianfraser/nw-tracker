/**
 * The card line of a receipt paid with its chain's own card (`CHAIN_CARD_RULES`): learned from, planted or left to
 * the bank, as a function of what is on file. Both writers that can change the answer run it, the receipt import
 * (`storeReceiptApply.ts`) and the end of every card-line write (`cards/lineWrites.ts`), so receipts and statements
 * end the same whichever came first:
 *
 *  - **No card account yet**: nothing is said of it. The card's first statement creates the account and its write
 *    settles the receipt.
 *  - **Its day is inside a closed facturación**: `covered`, the statement is what bills it, whoever wrote a line for it
 *    before. It still teaches its branch (`groceryBranchLearning.ts`): most of what a new install learns comes from here.
 *  - **Its day is in the open one**: at a branch with a merchant the line is planted (`created`), or a line on file is
 *    the purchase (`covered`); at an unknown one it waits, `pending_branch`, until any receipt of the branch teaches it.
 *    A planted line follows its purchase's cycle when a close that comes later says it is another one.
 *
 * It takes the listing writer as a parameter: the card write that ends with this pass is that writer's own.
 */
import { closeEvidenceForBillingMonth, lastPdfBillingMonthForAccount } from "./cards/facturacion.js";
import { noteCardLineWritten, withCardLineSession } from "./cards/lineWriteSession.js";
import { misfiledPlantedCharges, moveOpenBucketLinesToBillingMonth } from "./ccOpenWebPasteRepair.js";
import type { CcListingLine, CcListingParseResult } from "./ccWebPasteParse.js";
import { db } from "./db.js";
import { learnBranchForPendingReceipt, markReceiptCardLine, receiptCardLineRawLinePrefix, type GroceryCardLineStatus } from "./groceryBranchLearning.js";
import { chainBranchMerchant, GROCERY_CHAIN_LIDER } from "./groceryReceiptCardCharges.js";
import type { ImportBatchKind } from "./importBatches.js";
import { classifyLiderLines, liderMasterAccountId } from "./liderCardLines.js";

export type ChainCardRule = {
  /** The parsed payment method that is the chain's co-branded card — the only leg that becomes a card line. */
  payment_method: string;
  batch_kind: ImportBatchKind;
  /** The card's account on the purchase day; null while it has none (no statement of it imported yet), or nothing says which. */
  master_account_id: (dayIso: string) => number | null;
  classify: (accountId: number, lines: readonly CcListingLine[]) => { importable: CcListingLine[] };
  raw_line_prefix: string;
};

export const CHAIN_CARD_RULES: Readonly<Record<string, ChainCardRule>> = {
  [GROCERY_CHAIN_LIDER]: {
    payment_method: "tarjeta_lider_bci",
    batch_kind: "cc_lider_boleta",
    master_account_id: liderMasterAccountId,
    classify: classifyLiderLines,
    raw_line_prefix: receiptCardLineRawLinePrefix(GROCERY_CHAIN_LIDER),
  },
};

/** The listing writer (`insertLines`, `cards/lineWrites.ts`). */
export type InsertReceiptLine = (accountId: number, parsed: CcListingParseResult, batchKind: ImportBatchKind) => { inserted: number };

export type ReceiptCardLineOutcome =
  | { status: "no_card_account" }
  | { status: "closed_month" }
  | { status: "created" | "duplicate" | "same_day_amount" }
  | { status: "matched"; branch: string; merchant: string }
  | { status: "pending_branch"; branch: string };

type StoredReceipt = {
  id: number;
  store_chain: string;
  branch: string;
  receipt_number: string;
  purchase_ymd: string;
  card_paid_clp: number;
  card_line_status: GroceryCardLineStatus | null;
  card_line_account_id: number | null;
};

const RECEIPT_COLUMNS = `id, store_chain, branch, receipt_number, substr(purchased_at, 1, 10) AS purchase_ymd, card_paid_clp, card_line_status, card_line_account_id`;
const selReceipt = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM grocery_receipts WHERE id = ?`);
const selPaidByCard = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM grocery_receipts WHERE store_chain = ? AND card_paid_clp > 0 ORDER BY purchased_at, receipt_key`);

/** Inclusive ISO end of the last fully-closed facturación; null when no statement exists. */
export function lastClosedPeriodEndIso(accountId: number): string | null {
  const bm = lastPdfBillingMonthForAccount(accountId);
  if (!bm) return null;
  return closeEvidenceForBillingMonth(accountId, bm).close_iso;
}

function mark(r: StoredReceipt, status: GroceryCardLineStatus, accountId: number): void {
  if (r.card_line_status !== status || r.card_line_account_id !== accountId) markReceiptCardLine(r.id, status, accountId);
}

/** A line being planted ends a card write of its own, whose pass would plant it again. */
let settling = false;

function whileSettling<T>(body: () => T): T {
  const outer = settling;
  settling = true;
  try {
    return body();
  } finally {
    settling = outer;
  }
}

function settleOne(r: StoredReceipt, rule: ChainCardRule, accountId: number, closedThrough: string | null, insert: InsertReceiptLine): ReceiptCardLineOutcome {
  const learned = chainBranchMerchant(r.store_chain, r.branch)
    ? null
    : learnBranchForPendingReceipt({
        receipt_id: r.id,
        store_chain: r.store_chain,
        branch: r.branch,
        card_line_account_id: accountId,
        purchase_ymd: r.purchase_ymd,
        card_paid_clp: r.card_paid_clp,
      });
  if (learned?.status === "learned") {
    // The bank's own line is this purchase, like any other receipt's the bank listed first.
    markReceiptCardLine(r.id, "covered", accountId);
    return { status: "matched", branch: r.branch, merchant: learned.merchant };
  }
  if (closedThrough != null && r.purchase_ymd <= closedThrough) {
    mark(r, "covered", accountId);
    return { status: "closed_month" };
  }
  const merchant = chainBranchMerchant(r.store_chain, r.branch);
  if (merchant == null) {
    mark(r, "pending_branch", accountId);
    return { status: "pending_branch", branch: r.branch };
  }
  if (r.card_line_status === "matched") {
    mark(r, "covered", accountId);
    return { status: "matched", branch: r.branch, merchant };
  }
  const line: CcListingLine = {
    transaction_date: r.purchase_ymd,
    merchant,
    currency: "clp",
    amount: r.card_paid_clp,
    raw_line: `${rule.raw_line_prefix}|${r.receipt_number}|${r.purchase_ymd}|${r.card_paid_clp}`,
  };
  const { importable } = rule.classify(accountId, [line]);
  const inserted = importable.length === 0 ? 0 : insert(accountId, { lines: importable, errors: [] }, rule.batch_kind).inserted;
  // A receipt sent again finds the line it planted: still its own.
  if (inserted > 0) mark(r, "created", accountId);
  else if (r.card_line_status !== "created") mark(r, "covered", accountId);
  return { status: inserted > 0 ? "created" : importable.length === 0 ? "same_day_amount" : "duplicate" };
}

/** The receipt just written, and then the receipts of its card that what it taught lets settle. */
export function settleReceiptCardLine(receiptId: number, insert: InsertReceiptLine): ReceiptCardLineOutcome {
  const r = selReceipt.get(receiptId) as StoredReceipt | undefined;
  const rule = r && CHAIN_CARD_RULES[r.store_chain];
  if (!r || !rule) throw new Error(`grocery receipt ${receiptId} is on file for no chain with a card of its own`);
  const accountId = rule.master_account_id(r.purchase_ymd);
  if (accountId == null) return { status: "no_card_account" };
  const outcome = whileSettling(() => settleOne(r, rule, accountId, lastClosedPeriodEndIso(accountId), insert));
  if (outcome.status === "matched") settleWaitingReceiptCardLines(accountId, insert);
  return outcome;
}

/**
 * Every receipt of the card whose state the documents on file may have changed: one with no account or branch yet, one whose
 * facturación has closed since. The closed ones go first: what they teach is what the open ones wait for.
 */
export function settleWaitingReceiptCardLines(accountId: number, insert: InsertReceiptLine): void {
  if (settling) return;
  whileSettling(() => {
    for (const [chain, rule] of Object.entries(CHAIN_CARD_RULES)) {
      // Read once per day: with several accounts of the issuer it reads their statements.
      const ofAccount = new Map<string, boolean>();
      const mine = (r: StoredReceipt): boolean => {
        const known = ofAccount.get(r.purchase_ymd) ?? rule.master_account_id(r.purchase_ymd) === accountId;
        ofAccount.set(r.purchase_ymd, known);
        return known;
      };
      const receipts = (selPaidByCard.all(chain) as StoredReceipt[]).filter(mine);
      if (receipts.length === 0) continue;
      const closedThrough = lastClosedPeriodEndIso(accountId);
      const closed = (r: StoredReceipt) => closedThrough != null && r.purchase_ymd <= closedThrough;
      const waits = (r: StoredReceipt): boolean => {
        if (r.card_line_status == null || r.card_line_status === "pending_branch" || r.card_line_status === "matched") return true;
        return closed(r) && (r.card_line_status !== "covered" || chainBranchMerchant(chain, r.branch) == null);
      };
      const waiting = receipts.filter(waits);
      for (const r of [...waiting.filter(closed), ...waiting.filter((o) => !closed(o))]) settleOne(r, rule, accountId, closedThrough, insert);
    }
    const misfiled = misfiledPlantedCharges(accountId);
    if (misfiled.length === 0) return;
    withCardLineSession(accountId, "planted receipt lines, to their own facturación", () => {
      for (const l of misfiled) moveOpenBucketLinesToBillingMonth(accountId, [l.line_id], l.billing_month);
      noteCardLineWritten(accountId);
    });
  });
}
