/**
 * The expense-assignment write funnel (docs/untangle-plan.md F11): a category set on an expense
 * line — a card line, a checking movement, a plan's line — goes through one executor, and every
 * write that can change an expense deposit link (a line import, a movement, a category, a manual
 * link) re-syncs the links here, after it. Reading the expense lines never writes.
 */
import { deleteFlowCategory, getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { InputError } from "./inputError.js";
import { db, dbInTransaction } from "./db.js";
import {
  ccExpenseLineCategoryTarget,
  ccPlanCategoryTarget,
  ccStatementLineBelongsToCreditCardGroup,
  DEPOSITS_CC_EXPENSE_SLUG,
  getCcExpenseCategoryBySlug,
  isCcExpenseTotalsExcludedSlug,
  normalizeCcExpenseMerchantKey,
  UNCLASSIFIED_CC_EXPENSE_SLUG,
  type ExpenseCategoryTargetFacts,
} from "./ccExpenseCategories.js";
import { clearUserDeclinedAutoCategory, markUserDeclinedAutoCategory } from "./ccAdditionalCardExpenseMatch.js";
import {
  checkingGastosMovementBelongs,
  checkingGastosMovementCategoryTarget,
  checkingGastosMovementPurchaseKey,
} from "./flowsCheckingGastos.js";
import { isCheckingExpenseRefund, setCheckingExpenseRefundCategory } from "./checkingExpenseRefunds.js";
import { movementDescription } from "./bankRowFacts.js";
import { clearExpenseCategoryRule, generalRuleFilesUnder, setExpenseCategoryRule, type CategoryRuleLink } from "./expenseCategoryRules.js";
import { annulledPurchaseOfLineId, annulledPurchaseRowsForAccount } from "./ccAnnulledPurchasesRead.js";
import { purchaseIdFromPlanGastosLineId } from "./ccInstallmentPlanGastosLines.js";
import { planOfConvertedLine } from "./cards/purchases.js";
import { endSettledDepositTies } from "./depositLineTies.js";
import { anyDepositLinkOnPurchase, syncExpenseDepositLinksFromGastosLines } from "./expenseDepositLinks.js";
import { expenseLinesForDepositLinkSync, expenseLinesForDepositLinkSyncInPieces } from "./flowsExpenses.js";
import { depositsTheirMailDecides } from "./brokerMailTransfers.js";
import { changeLogHeadId } from "./markInputChanges.js";
import { settleWithdrawalAnswerConditions } from "./withdrawalAnswers.js";
import { settleCardClosings } from "./cards/cardClosedByHand.js";
import { registerExpenseLinkSync, requestExpenseLinkSync } from "./expenseLinkSync.js";

// ---------------------------------------------------------------------------------------------
// Expense deposit links: synced after the writes that can change them
// ---------------------------------------------------------------------------------------------

/** Re-syncs the expense deposit links from the lines on file (churn-free: unchanged rows stay), says which answers the write undid, and judges again what a payment written or gone does to a card whose statements stopped. */
export function syncExpenseLinksNow(): void {
  syncExpenseDepositLinksFromGastosLines(expenseLinesForDepositLinkSync());
  settleWithdrawalAnswerConditions();
  endSettledDepositTies();
  settleCardClosings();
}

/** How many times {@link syncExpenseLinksInPieces} builds the lines before it syncs in one go. */
const SYNC_IN_PIECES_ATTEMPTS = 3;

/**
 * {@link syncExpenseLinksNow} with the lines built in pieces, `between()` awaited after each (the
 * event loop given back), then the links written in one synchronous step. When a logged table was
 * written in a gap (the change log moved) the lines may be stale: built again, and after
 * {@link SYNC_IN_PIECES_ATTEMPTS} tries synced in one go.
 */
export async function syncExpenseLinksInPieces(between: () => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < SYNC_IN_PIECES_ATTEMPTS; attempt += 1) {
    if (dbInTransaction()) throw new Error("expense link sync: built in pieces inside a transaction");
    const head = changeLogHeadId();
    const lines = await expenseLinesForDepositLinkSyncInPieces(between);
    if (changeLogHeadId() === head && !dbInTransaction()) {
      syncExpenseDepositLinksFromGastosLines(lines);
      settleWithdrawalAnswerConditions();
      endSettledDepositTies();
      settleCardClosings();
      return;
    }
  }
  syncExpenseLinksNow();
}
registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces);

// ---------------------------------------------------------------------------------------------
// Category assignment
// ---------------------------------------------------------------------------------------------

/**
 * Where a category change lands, resolved by the line's own module: the purchase key it is filed
 * under, the sibling keys the same purchase carries (a checking movement's deposit portion), the
 * card lines whose own category row the change replaces, the merchant whose rule a comercio-wide
 * change writes, and the user-declined marker a card line keeps.
 */
export type ExpenseCategoryTarget = ExpenseCategoryTargetFacts;

export type ExpenseCategoryAssignment = {
  category_slug: string;
  unique: boolean;
  merchant_key: string;
  purchase_key: string;
};

type AssignOpts = {
  unique: boolean;
  categorySlug?: string | null;
  clearCategory?: boolean;
  /** «Específico»: the rule for the merchant + this link instead of the general one. */
  ruleLink?: CategoryRuleLink | null;
};

/**
 * Whether a category change can move an expense deposit link, so the links must re-sync after it
 * (the sync builds every expense line: seconds). Read before the change is written.
 *
 * - The sync reads a line's category only to find the `deposits` ones, and only a checking line pairs
 *   by it: a card line's link is its mortgage cuota's, found by amount and day. A linked purchase
 *   syncs all the same, since the change deletes the line category the sync files a cuota under.
 * - A general rule reaches the checking lines of its vendor: it matters when it files, or filed, under
 *   `deposits`. A specific rule is applied after the lines the sync reads.
 * - A checking line's own category decides whether its automatic deposit match stands. An «Único» one
 *   that counts as spending leaves an unlinked line unlinked, unless it is a line a broker's deposit waits
 *   for (that deposit is then open to the other lines); a merchant's rule leaves the line's own
 *   category as it was unless there was one to take away.
 */
function categoryChangeCanMoveDepositLinks(
  target: ExpenseCategoryTarget,
  opts: { unique: boolean; categorySlug: string | null; ruleLink: CategoryRuleLink | null }
): boolean {
  if (opts.categorySlug === DEPOSITS_CC_EXPENSE_SLUG) return true;
  if (anyDepositLinkOnPurchase([target.purchaseKey, ...target.siblingPurchaseKeys], target.lineCategoryRowIds)) return true;
  if (target.source === "checking") {
    if (opts.unique) {
      return opts.categorySlug == null || isCcExpenseTotalsExcludedSlug(opts.categorySlug) || depositsTheirMailDecides().size > 0;
    }
    if ([target.purchaseKey, ...target.siblingPurchaseKeys].some((key) => getFlowCategory(target.accountId, key))) return true;
  }
  return !opts.unique && opts.ruleLink == null && generalRuleFilesUnder(target.merchantKey, DEPOSITS_CC_EXPENSE_SLUG);
}

/** The one executor: «Único» row, merchant rule, line rows, declined marker. Throws on bad input. */
export function assignExpenseCategory(target: ExpenseCategoryTarget, given: AssignOpts): ExpenseCategoryAssignment {
  // An additional cardholder's line writes its own category, never the merchant's rule.
  const opts: AssignOpts = target.ownCategoryOnly ? { ...given, unique: true, ruleLink: null } : given;
  const categorySlug = opts.categorySlug != null ? String(opts.categorySlug).trim() : "";
  const hasCategory = categorySlug.length > 0;
  const clearCategory = opts.clearCategory === true;
  const ruleLink = opts.ruleLink ?? null;
  if (hasCategory && categorySlug === UNCLASSIFIED_CC_EXPENSE_SLUG) {
    throw new InputError("cannot assign unclassified category");
  }
  const { accountId, merchantKey, purchaseKey } = target;
  if (!opts.unique && hasCategory && !merchantKey) {
    throw new InputError("merchant required for comercio-wide category");
  }
  let catId: number | null = null;
  let resolvedSlug = UNCLASSIFIED_CC_EXPENSE_SLUG;
  if (hasCategory) {
    const cat = getCcExpenseCategoryBySlug(categorySlug);
    if (!cat) throw new InputError("unknown category");
    catId = cat.id;
    resolvedSlug = cat.slug;
  }
  const keys = [purchaseKey, ...target.siblingPurchaseKeys];
  const linksCanMove = categoryChangeCanMoveDepositLinks(target, {
    unique: opts.unique,
    categorySlug: hasCategory && !clearCategory ? resolvedSlug : null,
    ruleLink,
  });
  const delLine = db.prepare(`DELETE FROM cc_expense_line_categories WHERE statement_line_id = ?`);
  const delUnique = { run: (account: number, key: string) => deleteFlowCategory(account, key) };
  const upsertUnique = {
    run: (account: number, key: string, category: number | null) => putFlowCategory(account, key, category, "replace", "person"),
  };
  db.transaction(() => {
    for (const lineId of target.lineCategoryRowIds) delLine.run(lineId);
    if (clearCategory) {
      if (opts.unique) {
        for (const key of keys) upsertUnique.run(accountId, key, null);
      } else {
        for (const key of keys) delUnique.run(accountId, key);
        if (merchantKey) clearExpenseCategoryRule(merchantKey, ruleLink);
        if (target.marksDeclinedAuto) markUserDeclinedAutoCategory(accountId, purchaseKey);
      }
      return;
    }
    if (target.clearsDeclinedAuto) clearUserDeclinedAutoCategory(accountId, purchaseKey);
    for (const key of keys) delUnique.run(accountId, key);
    if (opts.unique) {
      upsertUnique.run(accountId, purchaseKey, catId);
    } else if (catId != null && merchantKey) {
      setExpenseCategoryRule(merchantKey, ruleLink, catId);
    }
  })();
  if (linksCanMove) requestExpenseLinkSync();
  return {
    category_slug: clearCategory ? UNCLASSIFIED_CC_EXPENSE_SLUG : resolvedSlug,
    unique: opts.unique,
    merchant_key: merchantKey,
    purchase_key: purchaseKey,
  };
}

/**
 * Where a category change on an annulled purchase lands: the «Único» row or merchant rule of the
 * purchase key its bucket line carried (the line, and so its per-line override, is gone).
 */
function annulledPurchaseCategoryTarget(annulledPurchaseId: number): ExpenseCategoryTarget {
  const row = db.prepare(`SELECT account_id FROM cc_annulled_purchases WHERE id = ?`).get(annulledPurchaseId) as
    | { account_id: number }
    | undefined;
  if (!row) throw new InputError("annulled purchase not found");
  const a = annulledPurchaseRowsForAccount(row.account_id).find((r) => r.id === annulledPurchaseId)!;
  return {
    source: "cc",
    accountId: a.account_id,
    merchantKey: normalizeCcExpenseMerchantKey(a.merchant),
    purchaseKey: a.purchase_key,
    siblingPurchaseKeys: [],
    lineCategoryRowIds: [],
    marksDeclinedAuto: true,
    clearsDeclinedAuto: true,
  };
}

export type FlowExpenseLineCategorySource = "cc" | "checking" | "manual" | "payslip";

/** A category change on an expense line of the Expenses page (`PATCH /api/flows/expenses/…/category`). */
export function assignFlowExpenseLineCategory(opts: AssignOpts & {
  lineId: number;
  /** Required when the same numeric id exists on cuenta corriente and tarjeta. */
  source?: FlowExpenseLineCategorySource;
}): ExpenseCategoryAssignment {
  if (opts.source === "manual") {
    throw new InputError("manual expense entries are not editable");
  }
  if (opts.source === "payslip") {
    throw new InputError("payslip deductions have a fixed category");
  }

  // An annulled purchase (either of its lines — the annulment's category follows the purchase)
  // files its category under the key its deleted bucket line carried.
  const annulled = annulledPurchaseOfLineId(opts.lineId);
  if (annulled != null) return assignExpenseCategory(annulledPurchaseCategoryTarget(annulled.annulledPurchaseId), opts);

  if (opts.lineId < 0) {
    const purchaseId = purchaseIdFromPlanGastosLineId(opts.lineId) ?? -opts.lineId;
    return assignExpenseCategory(ccPlanCategoryTarget(purchaseId), opts);
  }

  // A refund's category lives on the refund (`checkingExpenseRefunds.ts`); it is always its own.
  if (opts.source === "checking" && isCheckingExpenseRefund(opts.lineId)) {
    const slug = opts.clearCategory ? "unclassified" : (opts.categorySlug ?? "unclassified");
    setCheckingExpenseRefundCategory(opts.lineId, slug);
    requestExpenseLinkSync();
    return {
      category_slug: slug,
      unique: true,
      merchant_key: normalizeCcExpenseMerchantKey(movementDescription(opts.lineId)),
      purchase_key: checkingGastosMovementPurchaseKey(opts.lineId),
    };
  }

  const checking = checkingGastosMovementBelongs(opts.lineId);
  const cc = ccStatementLineBelongsToCreditCardGroup(opts.lineId);
  let source = opts.source;
  if (source == null) {
    if (checking.ok && cc.ok) throw new InputError("ambiguous expense line id; pass source cc or checking");
    if (checking.ok) source = "checking";
    else if (cc.ok) source = "cc";
    else throw new InputError("expense line not found");
  }
  if (source === "checking") {
    if (!checking.ok) throw new InputError("checking gastos movement not found");
    return assignExpenseCategory(checkingGastosMovementCategoryTarget(opts.lineId), opts);
  }
  if (!cc.ok) throw new InputError("statement line not in credit card group");
  // A card line converted to cuotas is its plan's «Total» row: its category is the plan's.
  const plan = planOfConvertedLine(opts.lineId);
  if (plan != null) return assignExpenseCategory(ccPlanCategoryTarget(plan), opts);
  return assignExpenseCategory(ccExpenseLineCategoryTarget(opts.lineId), opts);
}
