import { billingDetailCacheForAccount } from "../../src/ccBillingDetailCache.js";
import { cancelledInstallmentPurchaseIdsForAccount } from "../../src/ccInstallmentLedgerDb.js";
import { isStatementSourceKind } from "../../src/ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "../../src/ccStatementsDb.js";
import { db } from "../../src/db.js";
import { roundToCurrency } from "../../src/displayUnits.js";
import { cardBillingCurrency } from "../../src/cards/cardCurrencies.js";

/** Every figure in the card's billing frame (`cardBillingCurrency`), the currency its plans state. */
export type CcBilledCuotasMonth = {
  billing_month: string;
  /** Σ printed cuotas (installment lines in the frame with cuota ≥ 1) on the facturación's frame statements. */
  billed: number;
  /** The ledger's cuota a pagar for the facturación (plan schedule). */
  cuota_a_pagar: number;
  /** Cuotas of nota-cancelled plans billed that month: printed, but out of the schedule by design. */
  cancelled: number;
  /** billed − cuota a pagar − cancelled; 0 when the ledger carries every plan the statement bills. */
  unexplained: number;
};

/**
 * Installment-ledger acceptance check: for every closed facturación of a card, the cuotas its
 * statement bills against the ledger's `cuota_a_pagar`. A plan the ledger lacks (or holds
 * once for several identical purchases) shows up as an unexplained residual.
 */
export function ccBilledCuotasIdentity(accountId: number): CcBilledCuotasMonth[] {
  const frame = cardBillingCurrency(accountId);
  const sumPrintedCuotas = db.prepare(
    `SELECT COALESCE(SUM(cuota_amount), 0) AS billed FROM cc_statement_lines
     WHERE statement_id = ? AND currency = ? AND installment_flag = 1 AND nro_cuota_current >= 1`
  );
  const billedByMonth = new Map<string, number>();
  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.currency !== frame || !st.billing_month || !isStatementSourceKind(st.source_kind)) continue;
    const { billed } = sumPrintedCuotas.get(st.id, frame) as { billed: number };
    billedByMonth.set(st.billing_month, roundToCurrency((billedByMonth.get(st.billing_month) ?? 0) + billed, frame));
  }

  const cancelledByMonth = new Map<string, number>();
  const cancelledIds = [...cancelledInstallmentPurchaseIdsForAccount(accountId)];
  if (cancelledIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT statement_period_month AS ym, SUM(amount) AS amount FROM cc_installment_payments
         WHERE purchase_id IN (${cancelledIds.map(() => "?").join(",")})
           AND (parser_row_id IS NULL OR parser_row_id NOT LIKE 'synthetic:%')
         GROUP BY statement_period_month`
      )
      .all(...cancelledIds) as { ym: string | null; amount: number }[];
    for (const r of rows) if (r.ym) cancelledByMonth.set(r.ym, roundToCurrency(r.amount, frame));
  }

  return billingDetailCacheForAccount(accountId)
    .facturaciones.filter((f) => !f.is_open_month && !f.is_provisional_close)
    .map((f) => {
      const billed = billedByMonth.get(f.billing_month) ?? 0;
      const cuotaAPagar = f.cuota_a_pagar ?? 0;
      const cancelled = cancelledByMonth.get(f.billing_month) ?? 0;
      return {
        billing_month: f.billing_month,
        billed,
        cuota_a_pagar: cuotaAPagar,
        cancelled,
        unexplained: roundToCurrency(billed - cuotaAPagar - cancelled, frame),
      };
    })
    .sort((a, b) => a.billing_month.localeCompare(b.billing_month));
}
