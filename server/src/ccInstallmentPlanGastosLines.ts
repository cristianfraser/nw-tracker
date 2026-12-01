import {
  categoryUniqueForExpenseLine,
  loadCcExpenseCategoryMaps,
  normalizeCcExpenseMerchantKey,
  registerGenericUniquePurchaseMode,
  resolveCcExpenseCategorySlug,
  planPurchaseKey,
  stableInstallmentHPurchaseKeyFromLedgerArgs,
} from "./ccExpenseCategories.js";
import { buildExpenseKey } from "./expenseKeys.js";
import { ccLedgerMonthEndIso, installmentPlanBreakdownByMonth } from "./ccInstallmentLedgerDb.js";
import {
  installmentCuotaCoverageKeys,
  installmentCuotaSlotCovered,
} from "./ccInstallmentPaymentGastosLines.js";
import type { FlowCcExpenseLineRowDraft } from "./expenseLineTypes.js";
import { planLineMoney } from "./cards/planLineMoney.js";
import { roundToCurrency } from "./displayUnits.js";
import { purchaseMonthFromLine } from "./ccExpensePeriodMonth.js";
import { planRows } from "./cards/purchases.js";

const PLAN_LINE_ID_OFFSET = 3_000_000_000;

export function installmentPlanGastosLineId(purchaseDbId: number, installmentIndex: number): number {
  return -PLAN_LINE_ID_OFFSET - purchaseDbId * 1_000 - installmentIndex;
}

/** Returns the cc_installment_purchases.id encoded in a plan gastos line id, or null if not a plan line. */
export function purchaseIdFromPlanGastosLineId(lineId: number): number | null {
  if (lineId >= -PLAN_LINE_ID_OFFSET) return null;
  return Math.floor((-lineId - PLAN_LINE_ID_OFFSET) / 1_000);
}

type PurchaseMeta = {
  id: number;
  account_id: number;
  source: string;
  twin_index: number;
  canonical_row_id: string;
  purchase_date: string;
  merchant: string | null;
  cuotas_totales: number;
  /** In `currency`, the plan's (its card's frame). */
  total_amount: number;
  currency: string;
};

function loadPurchaseMetaByCanonicalId(accountIds: number[]): Map<string, PurchaseMeta> {
  if (accountIds.length === 0) return new Map();
  const rows: PurchaseMeta[] = planRows(accountIds);
  const out = new Map<string, PurchaseMeta>();
  for (const row of rows) {
    out.set(row.canonical_row_id, row);
  }
  return out;
}

/**
 * Scheduled installment cuotas from the purchase plan when no statement PDF or
 * ledger payment row covers that slot (e.g. open billing month before next PDF), in the plan's
 * currency (`planLineMoney`).
 */
export function buildInstallmentPlanGastosLines(
  accountIds: number[],
  existingLines: readonly FlowCcExpenseLineRowDraft[]
): FlowCcExpenseLineRowDraft[] {
  if (accountIds.length === 0) return [];

  const coverage = installmentCuotaCoverageKeys(existingLines);
  const purchaseByCanonicalId = loadPurchaseMetaByCanonicalId(accountIds);
  const { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys } =
    loadCcExpenseCategoryMaps(accountIds);

  const lines: FlowCcExpenseLineRowDraft[] = [];

  for (const accountId of accountIds) {
    const breakdownByMonth = installmentPlanBreakdownByMonth(accountId);
    for (const [billingMonth, breakdown] of breakdownByMonth) {
      const occurredOn = ccLedgerMonthEndIso(billingMonth);
      for (const slot of breakdown) {
        const purchase = purchaseByCanonicalId.get(slot.purchase_id);
        if (!purchase || purchase.account_id !== accountId) continue;

        const purchaseOn =
          purchase.purchase_date.length >= 10
            ? purchase.purchase_date.slice(0, 10)
            : purchase.purchase_date;
        const merchant = slot.label.trim() || purchase.merchant;
        const merchantKey = normalizeCcExpenseMerchantKey(merchant);
        const amount = roundToCurrency(slot.amount, purchase.currency);
        const cuotaCurrent = slot.installment_index + 1;
        const cuotaTotal = slot.installment_count;

        if (
          installmentCuotaSlotCovered(
            {
              purchase_on: purchaseOn,
              cuota_current: cuotaCurrent,
              amount,
              currency: purchase.currency,
              merchant_key: merchantKey,
            },
            accountId,
            coverage
          )
        ) {
          continue;
        }

        // A plan not from a statement is keyed by its id, a statement's second or later identical
        // purchase by its twin occurrence (`planPurchaseKey`).
        const ownKey = purchase.source === "manual" || purchase.twin_index > 0 ? planPurchaseKey(accountId, purchase) : null;
        const purchaseKey =
          ownKey ??
          stableInstallmentHPurchaseKeyFromLedgerArgs({
            accountId,
            purchaseDateIso: purchaseOn,
            cuotasTotales: cuotaTotal,
            totalAmount: purchase.total_amount,
            totalCurrency: purchase.currency,
            merchant,
          }) ??
          buildExpenseKey({
            kind: "installment_h",
            accountId,
            purchaseIso: purchaseOn,
            cuotasTotal: cuotaTotal,
            totalMinor: null,
            merchantKey,
          });
        const lineId = installmentPlanGastosLineId(purchase.id, slot.installment_index);
        registerGenericUniquePurchaseMode(
          accountId,
          purchaseKey,
          merchantKey,
          uniquePurchaseModeKeys,
          { statementLineId: lineId }
        );
        const categorySlug = resolveCcExpenseCategorySlug({
          statementLineId: lineId,
          accountId,
          merchantKey,
          purchaseKey,
          lineOverrides,
          merchantRules,
          uniquePurchases,
          uniquePurchaseModeKeys,
        });
        const categoryUnique = categoryUniqueForExpenseLine(
          accountId,
          purchaseKey,
          merchantKey,
          uniquePurchases,
          uniquePurchaseModeKeys
        );

        const purchaseMonth = purchaseMonthFromLine(purchaseOn, billingMonth);
        lines.push({
          source: "cc",
          statement_line_id: lineId,
          account_id: accountId,
          expense_month: billingMonth,
          billing_month: billingMonth,
          purchase_month: purchaseMonth,
          line_role: "installment_cuota",
          occurred_on: occurredOn,
          purchase_on: purchaseOn,
          statement_date: "",
          ...planLineMoney(amount, purchase.currency, purchaseOn ?? occurredOn, `plan ${purchase.id} cuota ${cuotaCurrent}`),
          merchant,
          installment_flag: 1,
          installment_total_clp: purchase.total_amount,
          nro_cuota_current: cuotaCurrent,
          nro_cuota_total: cuotaTotal,
          merchant_key: merchantKey,
          category_slug: categorySlug,
          category_unique: categoryUnique,
          origin_card_last4: null,
          primary_card_last4: null,
          ...(ownKey ? { plan_purchase_key: ownKey } : {}),
        });
      }
    }
  }

  return lines;
}
