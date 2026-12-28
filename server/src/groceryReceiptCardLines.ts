/**
 * The card line of a receipt paid with its chain's own card (`CHAIN_CARD_RULES`): planted, annulled or left to the
 * bank, as a function of the receipts and card lines on file. Both writers that can change the answer run it, the
 * receipt import (`storeReceiptApply.ts`) and the end of every card-line write (`cards/lineWrites.ts`), so receipts and
 * statements end the same whichever came first:
 *
 *  - **No card account yet**: nothing is said of it. The card's first statement creates the account and its write
 *    settles the receipt.
 *  - **The bank lists or billed it** ({@link receiptsBilled}): `covered`. A line planted for it, of other words, folds
 *    into the bank's.
 *  - **The bank dropped it from its listing**: `covered`, by the annulled purchase it left.
 *  - **Its day is inside a closed facturación**: `covered`, the statement is what bills it. Where the statement of its
 *    own month is on file and bills it nowhere, it is kept as an annulled purchase, as the settlement of that month
 *    leaves the line it finds planted (`planBucketSettlement`).
 *  - **Its day is in the open one**: at a branch with a merchant the line is planted (`created`); at an unknown one it
 *    waits, `pending_branch`, until any receipt of the branch teaches it (`groceryBranchLearning.ts`). A planted line
 *    follows its branch's merchant when what is on file names another, and its purchase's cycle when a later close says
 *    it is another one.
 *
 * It takes the listing writer as a parameter: the card write that ends with this pass is that writer's own.
 */
import { billingMonthContainingPurchase, closeEvidenceForBillingMonth, lastPdfBillingMonthForAccount } from "./cards/facturacion.js";
import { noteCardLineWritten, withCardLineSession } from "./cards/lineWriteSession.js";
import { listPlansForLineMatching, merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import { annulOpenBucketLines, listAnnulledPurchases } from "./ccAnnulledPurchases.js";
import { ccCardRegistry } from "./ccCardRegistry.js";
import { applyCardLinePlan } from "./ccCrossImportDedupe.js";
import { misfiledPlantedCharges, moveOpenBucketLinesToBillingMonth } from "./ccOpenWebPasteRepair.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import type { CcListingLine, CcListingParseResult } from "./ccWebPasteParse.js";
import { db } from "./db.js";
import { isHomeCurrency } from "./displayUnits.js";
import {
  markReceiptCardLine,
  receiptCandidateLines,
  receiptCardLineRawLinePrefix,
  relearnGroceryBranches,
  type GroceryCardLineStatus,
  type ReceiptCandidateLine,
} from "./groceryBranchLearning.js";
import { chainBranchMerchant, GROCERY_CHAIN_LIDER } from "./groceryReceiptCardCharges.js";
import type { ImportBatchKind } from "./importBatches.js";
import { isLiderMasterAccount, liderMasterAccountId } from "./liderCardLines.js";
import { pairOneToOne } from "./matching/pairing.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { dayWithinWindow, daysBetweenIso } from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";

export type ChainCardRule = {
  /** The parsed payment method that is the chain's co-branded card — the only leg that becomes a card line. */
  payment_method: string;
  batch_kind: ImportBatchKind;
  /** Whether the account can be that card's. */
  is_card_account: (accountId: number) => boolean;
  /** The card's account on the purchase day; null while it has none (no statement of it imported yet), or nothing says which. */
  master_account_id: (dayIso: string) => number | null;
  /** Branches whose merchant is declared, not learned. */
  declared_merchants: () => Readonly<Record<string, string>>;
};

export const CHAIN_CARD_RULES: Readonly<Record<string, ChainCardRule>> = {
  [GROCERY_CHAIN_LIDER]: {
    payment_method: "tarjeta_lider_bci",
    batch_kind: "cc_lider_boleta",
    is_card_account: isLiderMasterAccount,
    master_account_id: liderMasterAccountId,
    declared_merchants: () => ccCardRegistry().boleta_sucursal_merchants,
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

/** A line being planted ends a card write of its own, whose pass would plant it again. */
let settling = false;

type SettledReceipt = StoredReceipt & { closed: boolean; merchant: string | null };

/**
 * The bank's line of each receipt, one to one, nearest day first: exactly its pesos, on its day or up to
 * `MATCH_WINDOWS.planted_charge` days later (the bank can list a Saturday purchase on Monday). On another day an open
 * month's line must be the store's by name; a closed month's statement states all it billed, under whatever name.
 */
function receiptsBilled(receipts: readonly SettledReceipt[], lines: ReadonlyMap<number, readonly ReceiptCandidateLine[]>): Map<number, ReceiptCandidateLine> {
  const amounts = new Set(receipts.map((r) => r.card_paid_clp));
  const banks = [...amounts].flatMap((a) => (lines.get(a) ?? []).filter((l) => !l.own));
  const named = (r: SettledReceipt, l: ReceiptCandidateLine) => r.merchant != null && merchantsMatchForCrossDedupe(r.merchant, l.merchant);
  const { pairs } = pairOneToOne(receipts, banks, {
    strategy: "nearest_global",
    accepts: (r, l) =>
      l.amount === r.card_paid_clp &&
      dayWithinWindow(r.purchase_ymd, l.day, MATCH_WINDOWS.planted_charge) &&
      (r.closed || l.day === r.purchase_ymd || named(r, l)),
    distance: (r, l) => daysBetweenIso(r.purchase_ymd, l.day),
    tieBreak: (a, b) => Number(named(b.left, b.right)) - Number(named(a.left, a.right)),
  });
  return new Map(pairs.map((p) => [p.left.id, p.right]));
}

/** What the pass writes; nothing here means no card write is begun. */
type Work = {
  plant: SettledReceipt[];
  /** Planted lines whose store is named otherwise now, or no longer named. */
  withdraw: ReceiptCandidateLine[];
  /** Planted lines of a purchase the bank lists under other words. */
  fold: { fromLineId: number; intoLineId: number }[];
  /** Receipts of a closed month its statement bills nowhere: annulled on its close. */
  annul: { receipt: SettledReceipt; close: string; statement: string }[];
};

function settleChain(chain: string, rule: ChainCardRule, accountId: number, insert: InsertReceiptLine): Map<number, ReceiptCardLineOutcome> {
  const outcomes = new Map<number, ReceiptCardLineOutcome>();
  // Read once per day: with several accounts of the issuer it reads their statements.
  const accountOn = new Map<string, number | null>();
  const mine = (r: StoredReceipt): boolean => {
    if (!accountOn.has(r.purchase_ymd)) accountOn.set(r.purchase_ymd, rule.master_account_id(r.purchase_ymd));
    return accountOn.get(r.purchase_ymd) === accountId;
  };
  const stored = (selPaidByCard.all(chain) as StoredReceipt[]).filter(mine);
  if (stored.length === 0) return outcomes;
  // A receipt teaches its store from its card's lines: it says which card first.
  for (const r of stored) {
    if (r.card_line_account_id === accountId) continue;
    markReceiptCardLine(r.id, r.card_line_status ?? "pending_branch", accountId);
  }
  const knownBefore = new Map([...new Set(stored.map((r) => r.branch))].map((b) => [b, chainBranchMerchant(chain, b)]));
  relearnGroceryBranches(chain, rule.declared_merchants());

  const closedThrough = lastClosedPeriodEndIso(accountId);
  const receipts = stored.map((r): SettledReceipt => ({
    ...r,
    closed: closedThrough != null && r.purchase_ymd <= closedThrough,
    merchant: chainBranchMerchant(chain, r.branch),
  }));
  const lines = receiptCandidateLines(chain, accountId);
  const billed = receiptsBilled(receipts, lines);
  const rawLineOf = (r: StoredReceipt) => `${receiptCardLineRawLinePrefix(chain)}|${r.receipt_number}|${r.purchase_ymd}|${r.card_paid_clp}`;
  const purchaseOf = (day: string, clp: number) => `${day}|${clp}`;
  const annulled = new Set(listAnnulledPurchases(accountId).filter((a) => isHomeCurrency(a.currency)).map((a) => purchaseOf(a.purchase_date, a.amount)));
  const isAnnulled = (r: StoredReceipt) => annulled.has(purchaseOf(r.purchase_ymd, r.card_paid_clp));
  const unbilled = unbilledClosedReceipts(accountId, receipts.filter((r) => r.closed && r.merchant != null && !billed.has(r.id) && !isAnnulled(r)), lines, rawLineOf);

  const work: Work = { plant: [], withdraw: [], fold: [], annul: unbilled };
  const settle = (r: SettledReceipt, status: GroceryCardLineStatus, outcome: ReceiptCardLineOutcome): void => {
    if (r.card_line_status !== status) markReceiptCardLine(r.id, status, accountId);
    outcomes.set(r.id, outcome);
  };
  for (const r of receipts) {
    const planted = (lines.get(r.card_paid_clp) ?? []).find((l) => l.own && l.raw_line === rawLineOf(r));
    const bank = billed.get(r.id);
    if (r.closed) {
      settle(r, "covered", { status: "closed_month" });
    } else if (bank && (r.merchant != null || planted)) {
      if (planted) work.fold.push({ fromLineId: planted.line_id, intoLineId: bank.line_id });
      if (knownBefore.get(r.branch) == null && r.merchant != null) settle(r, "covered", { status: "matched", branch: r.branch, merchant: r.merchant });
      else settle(r, "covered", { status: r.merchant != null && merchantsMatchForCrossDedupe(bank.merchant, r.merchant) ? "duplicate" : "same_day_amount" });
    } else if (!planted && isAnnulled(r)) {
      settle(r, "covered", { status: "duplicate" });
    } else if (r.merchant == null) {
      if (planted) work.withdraw.push(planted);
      settle(r, "pending_branch", { status: "pending_branch", branch: r.branch });
    } else if (planted ? planted.merchant === r.merchant : r.card_line_status === "covered" || r.card_line_status === "created") {
      // With no line of its own left, the bank's documents have had their say on it: never planted twice.
      outcomes.set(r.id, { status: "duplicate" });
    } else {
      if (planted) work.withdraw.push(planted);
      work.plant.push(r);
    }
  }
  if (work.plant.length + work.withdraw.length + work.fold.length + work.annul.length === 0) return outcomes;

  const plant = (r: SettledReceipt): number => {
    const line: CcListingLine = { transaction_date: r.purchase_ymd, merchant: r.merchant!, currency: HOME_CURRENCY, amount: r.card_paid_clp, raw_line: rawLineOf(r) };
    return insert(accountId, { lines: [line], errors: [] }, rule.batch_kind).inserted;
  };
  withCardLineSession(accountId, "lines of the receipts on file", () => {
    applyCardLinePlan(accountId, { deleteLineIds: work.withdraw.map((l) => l.line_id), fold: work.fold });
    for (const r of work.plant) {
      const inserted = plant(r) > 0;
      settle(r, inserted ? "created" : "covered", { status: inserted ? "created" : "duplicate" });
    }
    for (const { receipt, close, statement } of work.annul) {
      if (plant(receipt) === 0) continue;
      const line = (receiptCandidateLines(chain, accountId).get(receipt.card_paid_clp) ?? []).find((l) => l.own && l.raw_line === rawLineOf(receipt));
      if (!line) throw new Error(`grocery receipt ${receipt.id}: its planted line is not on file`);
      const { plan } = annulOpenBucketLines(accountId, [line.line_id], { annulledOn: close, basis: "statement_close", evidence: statement });
      applyCardLinePlan(accountId, plan);
    }
  });
  return outcomes;
}

/** The receipts whose own month's statement is on file and bills them nowhere: no line, no cuota plan. */
function unbilledClosedReceipts(
  accountId: number,
  receipts: readonly SettledReceipt[],
  lines: ReadonlyMap<number, readonly ReceiptCandidateLine[]>,
  rawLineOf: (r: StoredReceipt) => string
): Work["annul"] {
  if (receipts.length === 0) return [];
  const statements = listCcStatementsForAccount(accountId);
  const plans = listPlansForLineMatching(accountId);
  return receipts.flatMap((r) => {
    const near = (day: string) => dayWithinWindow(r.purchase_ymd, day, MATCH_WINDOWS.planted_charge);
    // Its settlement left the planted line in the open facturación: outside the cycle, still to be billed.
    if ((lines.get(r.card_paid_clp) ?? []).some((l) => l.own && l.raw_line === rawLineOf(r))) return [];
    if (plans.some((p) => isHomeCurrency(p.currency) && p.total_amount === r.card_paid_clp && near(p.purchase_date))) return [];
    const month = billingMonthContainingPurchase(accountId, r.purchase_ymd, statements);
    const own = statements.find((s) => s.billing_month === month && isStatementSourceKind(s.source_kind) && isHomeCurrency(s.currency));
    if (!own) return [];
    return [{ receipt: r, close: closeEvidenceForBillingMonth(accountId, month).close_iso, statement: own.source_pdf }];
  });
}

function settleAccount(accountId: number, insert: InsertReceiptLine): Map<number, ReceiptCardLineOutcome> {
  const outcomes = new Map<number, ReceiptCardLineOutcome>();
  settling = true;
  try {
    for (const [chain, rule] of Object.entries(CHAIN_CARD_RULES)) {
      if (!rule.is_card_account(accountId)) continue;
      for (const [id, outcome] of settleChain(chain, rule, accountId, insert)) outcomes.set(id, outcome);
    }
    const misfiled = misfiledPlantedCharges(accountId);
    if (misfiled.length > 0) {
      withCardLineSession(accountId, "planted receipt lines, to their own facturación", () => {
        for (const l of misfiled) moveOpenBucketLinesToBillingMonth(accountId, [l.line_id], l.billing_month);
        noteCardLineWritten(accountId);
      });
    }
  } finally {
    settling = false;
  }
  return outcomes;
}

/** The receipt just written, and the receipts of its card that what it teaches lets settle. */
export function settleReceiptCardLine(receiptId: number, insert: InsertReceiptLine): ReceiptCardLineOutcome {
  const r = selReceipt.get(receiptId) as StoredReceipt | undefined;
  const rule = r && CHAIN_CARD_RULES[r.store_chain];
  if (!r || !rule) throw new Error(`grocery receipt ${receiptId} is on file for no chain with a card of its own`);
  const accountId = rule.master_account_id(r.purchase_ymd);
  if (accountId == null) return { status: "no_card_account" };
  const outcome = settleAccount(accountId, insert).get(receiptId);
  if (!outcome) throw new Error(`grocery receipt ${receiptId} was not settled on its card account ${accountId}`);
  return outcome;
}

/** Every receipt of the card, by the documents on file now: the end of each write of its lines. */
export function settleWaitingReceiptCardLines(accountId: number, insert: InsertReceiptLine): void {
  if (!settling) settleAccount(accountId, insert);
}
