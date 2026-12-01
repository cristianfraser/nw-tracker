import { buildExpenseKey } from "./expenseKeys.js";
import { paymentStatementMonthYm } from "./cards/statementMonth.js";
import {
  categoryUniqueForExpenseLine,
  loadCcExpenseCategoryMaps,
  normalizeCcExpenseMerchantKey,
  registerGenericUniquePurchaseMode,
  resolveCcExpenseCategorySlug,
  stableInstallmentHPurchaseKeyFromLedgerArgs,
} from "./ccExpenseCategories.js";
import { purchaseAmountsMatch } from "./ccCrossImportDedupe.js";
import { installmentMerchantStemsMatch } from "./matching/installmentAmount.js";
import { merchantStemForInstallmentDedupe } from "./ccInstallmentLineDedupe.js";
import type { FlowCcExpenseLineRowDraft } from "./expenseLineTypes.js";
import { draftOwnAmount, draftOwnCurrency, planLineMoney } from "./cards/planLineMoney.js";
import { roundToCurrency } from "./displayUnits.js";
import type { CcExpenseLineRole } from "./ccExpensePeriodMonth.js";
import { planCuotas, type CardPlanCuota } from "./cards/purchases.js";
import { purchaseMonthFromLine } from "./ccExpensePeriodMonth.js";

const PAYMENT_LINE_ID_OFFSET = 2_000_000_000;

export function installmentPaymentGastosLineId(paymentId: number): number {
  return -PAYMENT_LINE_ID_OFFSET - paymentId;
}

/** A cuota slot: account, purchase day, cuota number, merchant and the cuota in its own currency (a plan's is its statement's). */
function cuotaCoverageKey(opts: {
  account_id: number;
  purchase_on: string | null;
  nro_cuota_current: number | null;
  merchant_key: string;
  amount: number;
  currency: string;
}): string {
  return [
    opts.account_id,
    opts.purchase_on ?? "",
    opts.nro_cuota_current ?? "",
    opts.merchant_key,
    opts.amount,
    opts.currency,
  ].join("\t");
}

/** The cuota slots the lines already show, each in its own money (`draftOwnAmount`, the plan's currency). */
export function installmentCuotaCoverageKeys(lines: readonly FlowCcExpenseLineRowDraft[]): Set<string> {
  const keys = new Set<string>();
  for (const ln of lines) {
    if (ln.line_role !== "installment_cuota" || ln.statement_line_id <= 0) continue;
    keys.add(
      cuotaCoverageKey({
        account_id: ln.account_id,
        purchase_on: ln.purchase_on,
        nro_cuota_current: ln.nro_cuota_current,
        merchant_key: ln.merchant_key,
        amount: draftOwnAmount(ln),
        currency: draftOwnCurrency(ln),
      })
    );
    const stem = merchantStemForInstallmentDedupe(ln.merchant);
    if (stem) {
      keys.add(
        [
          ln.account_id,
          ln.purchase_on ?? "",
          ln.nro_cuota_current ?? "",
          normalizeCcExpenseMerchantKey(stem),
          draftOwnAmount(ln),
          draftOwnCurrency(ln),
        ].join("\t")
      );
    }
  }
  return keys;
}

/** Whether a plan's cuota (`amount` in `currency`, the plan's) is a slot the lines already show. */
export function installmentCuotaSlotCovered(
  pay: {
    purchase_on: string;
    cuota_current: number | null;
    amount: number;
    currency: string;
    merchant_key: string;
  },
  accountId: number,
  coverage: Set<string>
): boolean {
  const exact = cuotaCoverageKey({
    account_id: accountId,
    purchase_on: pay.purchase_on,
    nro_cuota_current: pay.cuota_current,
    merchant_key: pay.merchant_key,
    amount: pay.amount,
    currency: pay.currency,
  });
  if (coverage.has(exact)) return true;
  for (const key of coverage) {
    const [acc, purchaseOn, cuota, merchant, amt, currency] = key.split("\t");
    if (Number(acc) !== accountId) continue;
    if (currency !== pay.currency) continue;
    if (purchaseOn !== pay.purchase_on) continue;
    if (cuota !== String(pay.cuota_current ?? "")) continue;
    if (merchant !== pay.merchant_key && !installmentMerchantStemsMatch(merchant, pay.merchant_key)) continue;
    if (purchaseAmountsMatch(Number(amt), pay.amount, pay.currency)) return true;
  }
  return false;
}

/** A plan's stored cuota (`planCuotas`), in its plan's currency (its statement's). */
type PaymentRow = CardPlanCuota;

/**
 * Installment cuota lines from `cc_installment_payments` when statement PDF lines are missing
 * or sparse (e.g. a Santander ledger without full reimport), in the plan's currency
 * (`planLineMoney`).
 */
export function buildInstallmentPaymentGastosLines(
  accountIds: number[],
  existingStatementLines: readonly FlowCcExpenseLineRowDraft[]
): FlowCcExpenseLineRowDraft[] {
  if (accountIds.length === 0) return [];

  const coverage = installmentCuotaCoverageKeys(existingStatementLines);
  const { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys } =
    loadCcExpenseCategoryMaps(accountIds);

  const payments: PaymentRow[] = planCuotas(accountIds);

  const lines: FlowCcExpenseLineRowDraft[] = [];
  const seenPayment = new Set<number>();

  for (const row of payments) {
    if (seenPayment.has(row.payment_id)) continue;
    seenPayment.add(row.payment_id);

    const payByIso =
      row.pay_by_date.length >= 10 ? row.pay_by_date.slice(0, 10) : row.pay_by_date;
    // The cuota's facturación: its statement's month, else its pay-by's (`paymentStatementMonthYm`).
    const billingMonth = paymentStatementMonthYm(row);
    if (!billingMonth) continue;

    const purchaseOn =
      row.purchase_date.length >= 10 ? row.purchase_date.slice(0, 10) : row.purchase_date;
    const merchantKey = normalizeCcExpenseMerchantKey(row.merchant);
    const amount = roundToCurrency(row.amount, row.currency);

    if (
      installmentCuotaSlotCovered(
        {
          purchase_on: purchaseOn,
          cuota_current: row.cuota_current,
          amount,
          currency: row.currency,
          merchant_key: merchantKey,
        },
        row.account_id,
        coverage
      )
    ) {
      continue;
    }

    const fallbackKey = buildExpenseKey({
      kind: "line_fallback",
      accountId: row.account_id,
      merchantKey,
      purchaseIso: purchaseOn,
    });
    const purchaseKey =
      row.cuota_total != null && row.cuota_total > 0
        ? stableInstallmentHPurchaseKeyFromLedgerArgs({
            accountId: row.account_id,
            purchaseDateIso: purchaseOn,
            cuotasTotales: row.cuota_total,
            totalAmount: row.total_amount,
            totalCurrency: row.currency,
            merchant: row.merchant,
          }) ?? fallbackKey
        : fallbackKey;
    const lineId = installmentPaymentGastosLineId(row.payment_id);
    registerGenericUniquePurchaseMode(
      row.account_id,
      purchaseKey,
      merchantKey,
      uniquePurchaseModeKeys,
      { statementLineId: lineId }
    );
    const categorySlug = resolveCcExpenseCategorySlug({
      statementLineId: lineId,
      accountId: row.account_id,
      merchantKey,
      purchaseKey,
      lineOverrides,
      merchantRules,
      uniquePurchases,
      uniquePurchaseModeKeys,
    });
    const categoryUnique = categoryUniqueForExpenseLine(
      row.account_id,
      purchaseKey,
      merchantKey,
      uniquePurchases,
      uniquePurchaseModeKeys
    );

    const expenseMonth = billingMonth;
    const purchaseMonth = purchaseMonthFromLine(purchaseOn, expenseMonth);
    const lineRole: CcExpenseLineRole = "installment_cuota";
    const stmtDate = row.statement_date?.trim() ?? "";

    lines.push({
      source: "cc",
      statement_line_id: lineId,
      account_id: row.account_id,
      expense_month: expenseMonth,
      billing_month: billingMonth,
      purchase_month: purchaseMonth,
      line_role: lineRole,
      occurred_on: payByIso,
      purchase_on: purchaseOn,
      statement_date: stmtDate,
      ...planLineMoney(amount, row.currency, purchaseOn ?? payByIso, `plan cuota ${row.payment_id}`),
      merchant: row.merchant,
      installment_flag: 1,
      installment_total_clp: row.total_amount,
      nro_cuota_current: row.cuota_current,
      nro_cuota_total: row.cuota_total,
      merchant_key: merchantKey,
      category_slug: categorySlug,
      category_unique: categoryUnique,
      origin_card_last4: null,
      primary_card_last4: null,
    });
  }

  return lines;
}
