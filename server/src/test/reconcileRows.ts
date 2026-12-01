import {
  reconcileBillingMonthMovements,
  type CcImportReconcileResult,
  type CcReconcileHeader,
  type CcReconcileRow,
} from "../ccStatementImportReconcile.js";

/**
 * Reconciles fixture rows read from one statement: the statement's currency and document family
 * are the first row's (a test that reconciles no rows names the statement itself).
 */
export function reconcileRows(billingMonth: string, rows: readonly CcReconcileRow[], header: CcReconcileHeader): CcImportReconcileResult {
  const first = rows[0];
  if (!first) throw new Error("reconcileRows: no rows; pass the statement to reconcileBillingMonthMovements");
  return reconcileBillingMonthMovements(billingMonth, rows, header, { currency: first.currency, family: first.family });
}
