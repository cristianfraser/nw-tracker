import { billingDetailCacheForAccount } from "../../src/ccBillingDetailCache.js";
import { facturacionRowPlanCuotasByStream } from "../../src/ccBillingViews.js";
import { cancelledInstallmentPurchaseIdsForAccount } from "../../src/ccInstallmentLedgerDb.js";
import { isStatementSourceKind } from "../../src/ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "../../src/ccStatementsDb.js";
import { db } from "../../src/db.js";
import { fromMinorIn, roundToCurrency } from "../../src/displayUnits.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies } from "../../src/cards/cardCurrencies.js";

/**
 * One facturación of one stream: every figure in the stream's currency (docs/card-statement-streams-plan.md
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
  /** billed − cuota a pagar − cancelled; 0 when the ledger carries every plan the statement bills. */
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
  const sumPrintedCuotas = db.prepare(
    `SELECT COALESCE(SUM(cuota_amount_minor), 0) AS billed_minor FROM cc_statement_lines
     WHERE statement_id = ? AND currency = ? AND installment_flag = 1 AND nro_cuota_current >= 1`
  );
  /** Printed cuotas per facturación, in coins. */
  const billedByMonth = new Map<string, number>();
  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.currency !== currency || !st.billing_month || !isStatementSourceKind(st.source_kind)) continue;
    const { billed_minor } = sumPrintedCuotas.get(st.id, currency) as { billed_minor: number };
    billedByMonth.set(st.billing_month, (billedByMonth.get(st.billing_month) ?? 0) + billed_minor);
  }

  const cancelledByMonth = new Map<string, number>();
  const cancelledIds = [...cancelledInstallmentPurchaseIdsForAccount(accountId)];
  if (cancelledIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT c.statement_period_month AS ym, SUM(c.amount_minor) AS amount_minor FROM cc_installment_payments c
         JOIN cc_installment_purchases p ON p.id = c.purchase_id
         WHERE c.purchase_id IN (${cancelledIds.map(() => "?").join(",")}) AND p.currency = ? AND c.currency = p.currency
           AND (c.parser_row_id IS NULL OR c.parser_row_id NOT LIKE 'synthetic:%')
         GROUP BY c.statement_period_month`
      )
      .all(...cancelledIds, currency) as { ym: string | null; amount_minor: number }[];
    for (const r of rows) if (r.ym) cancelledByMonth.set(r.ym, fromMinorIn(r.amount_minor, currency));
  }

  return billingDetailCacheForAccount(accountId)
    .facturaciones.filter((f) => !f.is_open_month && !f.is_provisional_close)
    .map((f) => {
      const billed = fromMinorIn(billedByMonth.get(f.billing_month) ?? 0, currency);
      // The row's cuota a pagar is every stream's in the frame: this stream's own, in its currency.
      const cuotaAPagar = facturacionRowPlanCuotasByStream(accountId, f).get(currency) ?? 0;
      const cancelled = cancelledByMonth.get(f.billing_month) ?? 0;
      return {
        billing_month: f.billing_month,
        billed,
        cuota_a_pagar: cuotaAPagar,
        cancelled,
        unexplained: roundToCurrency(billed - cuotaAPagar - cancelled, currency),
      };
    })
    .sort((a, b) => a.billing_month.localeCompare(b.billing_month));
}
