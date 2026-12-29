import { getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { flowDeclinesAutoCategory, setFlowDeclinesAutoCategory } from "./flows/flowNotes.js";
import type { Database } from "better-sqlite3";
import { expenseKeyKind, isInstallmentContractKind } from "./expenseKeys.js";
import { db } from "./db.js";
import { latestStatementOriginPlastics } from "./cards/purchases.js";
import {
  ADDITIONAL_CARD_CC_EXPENSE_SLUG,
  getCcExpenseCategoryBySlug,
  loadCcStatementLineExpenseCtx,
  resolveCcExpensePurchaseKey,
} from "./ccExpenseCategories.js";

/**
 * Whether the user cleared the purchase to «Sin clasificar» so no automatic category (the
 * additional card's) is filed on it again: `flow_notes.declines_auto_category` (migration 411).
 */
export function userDeclinedAutoCategoryForPurchase(
  accountId: number,
  purchaseKey: string,
  dbHandle: Database = db
): boolean {
  return flowDeclinesAutoCategory(accountId, purchaseKey, dbHandle);
}

export function markUserDeclinedAutoCategory(
  accountId: number,
  purchaseKey: string,
  dbHandle: Database = db
): void {
  setFlowDeclinesAutoCategory(accountId, purchaseKey, true, dbHandle);
}

export function clearUserDeclinedAutoCategory(
  accountId: number,
  purchaseKey: string,
  dbHandle: Database = db
): void {
  setFlowDeclinesAutoCategory(accountId, purchaseKey, false, dbHandle);
}

export function isInstallmentContractPurchaseKey(purchaseKey: string): boolean {
  return isInstallmentContractKind(expenseKeyKind(purchaseKey));
}

export { isAdditionalCardExpenseLine } from "./ccAdditionalCardLine.js";
import { additionalCardLast4s, isAdditionalCardExpenseLine, UNNAMED_ADDITIONAL_CARD } from "./ccAdditionalCardLine.js";

/**
 * The plastic an «additional» listing row of a card account is stored under: the additional card in
 * use, the one additional origin of the account's latest statement that printed one (listing
 * buckets left out — their origin is this function's own answer). A new plastic takes over once its
 * first statement prints it, and the statement then replaces the bucket's lines anyway. When none
 * is known yet, or that statement prints several, the row names none (`UNNAMED_ADDITIONAL_CARD`):
 * still an additional card's, never the holder's own and never a guess.
 */
export function additionalCardOriginForAccount(accountId: number): string {
  const origins = latestStatementOriginPlastics(accountId, additionalCardLast4s());
  return origins.length === 1 ? origins[0]! : UNNAMED_ADDITIONAL_CARD;
}

export type ApplyAdditionalCardNoCuentaResult = {
  applied: boolean;
  skippedUserCleared: boolean;
  /** Unique purchase already has a category (user or prior auto) — never overwrite. */
  skippedExistingCategory: boolean;
  /** User cleared to Sin clasificar — do not re-apply the auto category (one-shot only). */
  skippedUserDeclinedAuto: boolean;
  /** Installment contracts — the adicional auto category never applies; use line-level cuota rules. */
  skippedInstallment: boolean;
  purchaseKey: string;
};

export function applyAdditionalCardNoCuentaForLine(opts: {
  accountId: number;
  statementLineId: number;
  originCardLast4: string | null | undefined;
  primaryCardLast4: string | null | undefined;
  skipIfUserCleared?: boolean;
  dbHandle?: Database;
}): ApplyAdditionalCardNoCuentaResult {
  const dbHandle = opts.dbHandle ?? db;
  const origin = String(opts.originCardLast4 ?? "").trim();
  const primary = String(opts.primaryCardLast4 ?? "").trim();
  const purchaseKey = resolveCcExpensePurchaseKey(opts.statementLineId);

  const lineCtx = loadCcStatementLineExpenseCtx(opts.statementLineId);
  if (lineCtx?.installment_flag === 1 || isInstallmentContractPurchaseKey(purchaseKey)) {
    return {
      applied: false,
      skippedUserCleared: false,
      skippedExistingCategory: false,
      skippedUserDeclinedAuto: false,
      skippedInstallment: true,
      purchaseKey,
    };
  }

  if (!isAdditionalCardExpenseLine(origin, primary)) {
    return {
      applied: false,
      skippedUserCleared: false,
      skippedExistingCategory: false,
      skippedUserDeclinedAuto: false,
      skippedInstallment: false,
      purchaseKey,
    };
  }

  if (userDeclinedAutoCategoryForPurchase(opts.accountId, purchaseKey, dbHandle)) {
    return {
      applied: false,
      skippedUserCleared: false,
      skippedExistingCategory: false,
      skippedUserDeclinedAuto: true,
      skippedInstallment: false,
      purchaseKey,
    };
  }

  const existingUnique = getFlowCategory(opts.accountId, purchaseKey, dbHandle);

  if (existingUnique != null) {
    if (existingUnique.category_id == null) {
      // «Único» with no category that no person filed is overwritten.
      if (existingUnique.set_by === "person" && opts.skipIfUserCleared !== false) {
        return {
          applied: false,
          skippedUserCleared: true,
          skippedExistingCategory: false,
          skippedUserDeclinedAuto: false,
          skippedInstallment: false,
              purchaseKey,
        };
      }
    } else {
      return {
        applied: false,
        skippedUserCleared: false,
        skippedExistingCategory: true,
        skippedUserDeclinedAuto: false,
        skippedInstallment: false,
        purchaseKey,
      };
    }
  }

  const additionalCard = getCcExpenseCategoryBySlug(ADDITIONAL_CARD_CC_EXPENSE_SLUG);
  if (!additionalCard) {
    throw new Error("additional_card expense category missing; run migrations first");
  }

  putFlowCategory(opts.accountId, purchaseKey, additionalCard.id, "replace", "automatic", dbHandle);

  return {
    applied: true,
    skippedUserCleared: false,
    skippedExistingCategory: false,
    skippedUserDeclinedAuto: false,
    skippedInstallment: false,
    purchaseKey,
  };
}
