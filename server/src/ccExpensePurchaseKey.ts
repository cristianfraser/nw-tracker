import {
  resolveCcExpensePurchaseKey,
  stableInstallmentHPurchaseKeyFromLedgerArgs,
} from "./ccExpenseCategories.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { annulledPurchaseKeyFor } from "./ccAnnulledPurchasesRead.js";
import { buildExpenseKey } from "./expenseKeys.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { draftOwnCurrency } from "./cards/planLineMoney.js";

/** Stable purchase identity (installment-h / line-pr / line-fallback), shared with categories and notes. */
export function resolvePurchaseKeyForGastosLine(
  line: Pick<
    FlowCcExpenseLineRow,
    | "source"
    | "account_id"
    | "statement_line_id"
    | "category_statement_line_id"
    | "installment_flag"
    | "purchase_on"
    | "merchant_key"
    | "nro_cuota_total"
    | "installment_total_clp"
    | "billing_value"
  > & { amount_usd?: number | null; amount?: { value: number; currency: string } | null } & { checking_purchase_portion?: "deposit"; annulled?: { annulled_purchase_id: number }; annulment?: { annulled_purchase_id: number } }
): string {
  // An annulled card purchase: the key its bucket line carried (so the flow's category, note and big
  // group still reach it); its annulment is the refund line of the same purchase.
  if (line.annulment) return buildExpenseKey({ kind: "annulment", annulledPurchaseId: line.annulment.annulled_purchase_id });
  if (line.annulled) return annulledPurchaseKeyFor(line.annulled.annulled_purchase_id);
  if (line.source === "manual" && line.statement_line_id > 0) {
    return buildExpenseKey({ kind: "manual", entryId: line.statement_line_id });
  }
  if (line.source === "payslip") {
    return buildExpenseKey({ kind: "payslip", lineId: line.statement_line_id });
  }
  if (line.source === "checking" && line.statement_line_id > 0) {
    return checkingGastosMovementPurchaseKey(
      line.statement_line_id,
      line.checking_purchase_portion === "deposit" ? "deposit" : "gastos"
    );
  }
  if (line.source === "checking" && line.statement_line_id < 0) {
    // checking_gap_deposit_mirrors row id, encoded as a negative statement_line_id by
    // flowsCheckingGapDepositMirrors.ts. Real checking lines always carry a positive
    // movements.id, so this convention is unambiguous.
    return buildExpenseKey({ kind: "gap_mirror", mirrorId: -line.statement_line_id });
  }
  if (line.statement_line_id > 0) {
    return resolveCcExpensePurchaseKey(line.statement_line_id);
  }
  const anchorId = line.category_statement_line_id;
  if (anchorId != null && anchorId > 0) {
    return resolveCcExpensePurchaseKey(anchorId);
  }
  if (
    line.installment_flag === 1 &&
    line.purchase_on &&
    line.nro_cuota_total != null &&
    line.nro_cuota_total > 0 &&
    line.merchant_key
  ) {
    const hKey = stableInstallmentHPurchaseKeyFromLedgerArgs({
      accountId: line.account_id,
      purchaseDateIso: line.purchase_on,
      cuotasTotales: line.nro_cuota_total,
      // The plan's total is in the plan's currency, the line's own (`draftOwnCurrency`).
      totalAmount: line.installment_total_clp,
      totalCurrency: draftOwnCurrency(line),
      merchant: line.merchant_key,
    });
    if (hKey) return hKey;
  }
  return buildExpenseKey({
    kind: "line_fallback",
    accountId: line.account_id,
    merchantKey: line.merchant_key,
    purchaseIso: line.purchase_on ?? "",
  });
}
