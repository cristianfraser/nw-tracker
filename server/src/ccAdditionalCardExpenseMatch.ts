import { getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { flowDeclinesAutoCategory, setFlowDeclinesAutoCategory } from "./flows/flowNotes.js";
import type { Database } from "better-sqlite3";
import { expenseKeyKind, isInstallmentContractKind } from "./expenseKeys.js";
import { ccCardRegistry } from "./ccCardRegistry.js";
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
import { isAdditionalCardExpenseLine } from "./ccAdditionalCardLine.js";

/**
 * The additional cardholder's card currently in use on a card account: the additional origin of
 * the account's latest statement that printed one (web-paste buckets left out — their origin is
 * this function's own answer). A listing that only says «additional» (the Santander feed) is
 * stored under it; a new plastic takes over once its first statement prints it, and the statement
 * then replaces the bucket's lines anyway. Throws when the account has none on record or two
 * share the latest statement: an «additional» line must never be stored as the holder's own.
 */
export function activeAdditionalCardLast4ForAccount(
  accountId: number,
  additionalCardLast4s: readonly string[] = ccCardRegistry().additional_card_last4s,
  dbHandle: Database = db
): string {
  if (additionalCardLast4s.length === 0) {
    throw new Error(`Card account ${accountId}: a line is marked additional, but no additional card is configured`);
  }
  const origins = latestStatementOriginPlastics(accountId, additionalCardLast4s, dbHandle);
  if (origins.length !== 1) {
    throw new Error(
      origins.length === 0
        ? `Card account ${accountId}: a line is marked additional, but no statement of this account prints an additional card`
        : `Card account ${accountId}: its latest statement prints several additional cards (${origins.join(", ")})`
    );
  }
  return origins[0]!;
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
