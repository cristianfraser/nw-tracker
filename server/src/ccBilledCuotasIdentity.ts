import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturacionRowPlanCuotasByStream } from "./ccBillingViews.js";
import { cancelledInstallmentPurchaseIdsForAccount } from "./ccInstallmentLedgerDb.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { db } from "./db.js";
import { addStoredIn, fromMinorIn, roundToCurrency } from "./displayUnits.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies } from "./cards/cardCurrencies.js";
import { findLines } from "./cards/purchases.js";

/**
 * One facturación of one stream: every figure in the stream's currency (docs/history/card-statement-streams-plan.md
 * §C: a plan is a contract in its statement's currency, so each statement's printed cuotas are its
 * stream's cuota a pagar). The frame stream's rows carry no `currency` (they are the card's billing
 * frame, `cardBillingCurrency`); every other stream with plans states its own.
 */
export type CcBilledCuotasMonth = {
  billing_month: string;
  /** The stream, when it is not the card's frame. */
  currency?: string;
  /** Σ printed cuotas (installment lines in the stream's currency with cuota ≥ 1) on the facturación's statements of that currency. */
  billed: number;
  /** The ledger's cuota a pagar of the stream for the facturación (its plan schedule). */
  cuota_a_pagar: number;
  /** Cuotas of nota-cancelled plans billed that month: printed, but out of the schedule by design. */
  cancelled: number;
  /** billed − cuota a pagar − cancelled; 0 when the ledger carries every plan the statement bills, or no statement of the stream is on file to compare. */
  unexplained: number;
};

/**
 * Installment-ledger acceptance check: for every closed facturación of a card and every plan stream
 * (the frame's, then each other currency with plans), the cuotas its statement bills against the
 * stream's `cuota_a_pagar`. A plan the ledger lacks (or holds once for several identical purchases)
 * shows up as an unexplained residual.
 */
export function ccBilledCuotasIdentity(accountId: number): CcBilledCuotasMonth[] {
  const frame = cardBillingCurrency(accountId);
  const out: CcBilledCuotasMonth[] = [];
  for (const currency of [frame, ...cardNonFramePlanCurrencies(accountId)]) {
    for (const row of streamIdentity(accountId, currency)) out.push(currency === frame ? row : { ...row, currency });
  }
  return out;
}

function streamIdentity(accountId: number, currency: string): Omit<CcBilledCuotasMonth, "currency">[] {
  const printedByStatement = new Map<number, number>();
  for (const line of findLines({ accountId, currency, installmentFlag: 1 })) {
    if (line.nro_cuota_current == null || line.nro_cuota_current < 1) continue;
    printedByStatement.set(line.statement_id, addStoredIn(printedByStatement.get(line.statement_id) ?? 0, line.cuota_amount ?? 0, currency));
  }
  const billedByMonth = new Map<string, number>();
  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.currency !== currency || !st.billing_month || !isStatementSourceKind(st.source_kind)) continue;
    const billed = printedByStatement.get(st.id) ?? 0;
    billedByMonth.set(st.billing_month, addStoredIn(billedByMonth.get(st.billing_month) ?? 0, billed, currency));
  }

  const cancelledByMonth = new Map<string, number>();
  const cancelledIds = [...cancelledInstallmentPurchaseIdsForAccount(accountId)];
  if (cancelledIds.length > 0) {
    const rows = db
      .prepare(
        // A plan's payments are in the plan's currency (migration 396).
        `SELECT statement_period_month AS ym, SUM(amount_minor) AS amount_minor FROM cc_installment_payments
         WHERE purchase_id IN (${cancelledIds.map(() => "?").join(",")}) AND currency = ?
           AND (parser_row_id IS NULL OR parser_row_id NOT LIKE 'synthetic:%')
         GROUP BY statement_period_month`
      )
      .all(...cancelledIds, currency) as { ym: string | null; amount_minor: number }[];
    for (const r of rows) if (r.ym) cancelledByMonth.set(r.ym, fromMinorIn(r.amount_minor, currency));
  }

  // A next cycle (a Santander close day's purchases, while the closing month is still open) has no statement yet either.
  return billingDetailCacheForAccount(accountId)
    .facturaciones.filter((f) => !f.is_open_month && !f.is_provisional_close && !f.is_next_cycle)
    .map((f) => {
      const billed = billedByMonth.get(f.billing_month) ?? 0;
      // The row's cuota a pagar is every stream's in the frame: this stream's own, in its currency.
      const cuotaAPagar = facturacionRowPlanCuotasByStream(accountId, f).get(currency) ?? 0;
      const cancelled = cancelledByMonth.get(f.billing_month) ?? 0;
      return {
        billing_month: f.billing_month,
        billed,
        cuota_a_pagar: cuotaAPagar,
        cancelled,
        unexplained: billedByMonth.has(f.billing_month) ? roundToCurrency(billed - cuotaAPagar - cancelled, currency) : 0,
      };
    })
    .sort((a, b) => a.billing_month.localeCompare(b.billing_month));
}
