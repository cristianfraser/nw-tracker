/**
 * Correct a stored cuota's minimum payment (`loan_payments.min_payment`, the lender's «cuota
 * mínima» in the loan currency) — `PATCH /api/accounts/:id/mortgage-payments/:cuota/minimum`.
 *
 * - A prepago has no minimum: refused.
 * - A cuota logged by hand (`origin = 'manual'`) was split into scheduled and extra principal off
 *   its minimum (`computeMortgagePaymentRow`), so the split is done again with the new minimum:
 *   same pesos, same parts, the stored balance after it as the stated balance (the compute's
 *   tolerance guard holds it). The two principal parts move between each other and the balance
 *   stays, so no later cuota changes.
 * - A cuota the lender's portal wrote (`origin = 'import'`) carries the lender's own extra
 *   principal: only the minimum changes.
 *
 * Both legs (loan and property) carry the same figures and are written together; the property
 * leg's flow parts follow (`syncLoanPaymentFlowParts`).
 */
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import {
  deptoLedgerChronoCompare,
  loanPaymentColumnsFromPaymentRow,
  sheetRowToPaymentRow,
  type LoanPaymentRow,
} from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { computeMortgagePaymentRow, numericCuota } from "./mortgagePaymentCompute.js";
import { requireDeptoMortgageAccount } from "./mortgagePaymentCreate.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";

export type MortgageMinimumEditResult = {
  cuota: string;
  min_loan: number;
  /** Whether the principal split was done again (a hand-logged cuota). */
  resplit: boolean;
  principal_pay: number | null;
  extra_principal_pay: number | null;
};

export function editMortgagePaymentMinimum(loanAccountId: number, cuota: string, minLoan: number): MortgageMinimumEditResult {
  requireDeptoMortgageAccount(loanAccountId);
  const label = cuota.trim();
  if (numericCuota(label) == null) throw new InputError(`Cuota ${label} has no minimum payment (only a regular cuota has one)`);
  if (!Number.isFinite(minLoan) || minLoan <= 0) throw new InputError("min_loan must be a positive number");

  const legs = db
    .prepare(`SELECT * FROM loan_payments WHERE loan_account_id = ? AND cuota = ? ORDER BY leg`)
    .all(loanAccountId, label) as LoanPaymentRow[];
  if (legs.length === 0) throw new InputError(`Loan ${loanAccountId} has no cuota ${label}`);
  if (legs.length !== 2 || legs[0]!.leg !== "loan" || legs[1]!.leg !== "property") {
    throw new Error(`loan_payments: cuota ${label} of loan ${loanAccountId} must be one loan leg and one property leg, found ${legs.map((l) => l.leg).join(", ")}`);
  }
  const [loanLeg, propertyLeg] = legs as [LoanPaymentRow, LoanPaymentRow];
  if (loanLeg.origin !== propertyLeg.origin) {
    throw new Error(`loan_payments: the two legs of cuota ${label} of loan ${loanAccountId} name different origins`);
  }

  let principal = loanLeg.principal;
  let extra = loanLeg.extra_principal;
  const resplit = loanLeg.origin === "manual";
  if (resplit) {
    const ledger = [...deptoLedgerForLoan(loanAccountId)].sort(deptoLedgerChronoCompare);
    const at = ledger.findIndex((r) => r.cuota === label);
    if (at < 0) throw new Error(`depto ledger: loan ${loanAccountId} has loan_payments for cuota ${label} but no ledger row`);
    const row = ledger[at]!;
    const need = (v: number | null, field: string): number => {
      if (v == null) throw new Error(`depto ledger: cuota ${label} of loan ${loanAccountId} has no ${field}`);
      return v;
    };
    const computed = computeMortgagePaymentRow(ledger.slice(0, at), {
      occurred_on: row.occurred_on,
      pago_clp: row.pago_clp,
      interes_clp: need(row.interes_clp, "interest"),
      incendio_clp: need(row.incendio_clp, "fire insurance"),
      desgravamen_clp: need(row.desgravamen_clp, "life insurance"),
      cuota: label,
      min_uf: minLoan,
      max_uf: row.max_uf,
      amortizacion_ext_clp: null,
      credito_restante_uf: need(row.credito_restante_uf, "balance after"),
    });
    // Stored as the create path stores them (whole pesos, no extra = null).
    const cols = loanPaymentColumnsFromPaymentRow(sheetRowToPaymentRow(computed.sheet));
    principal = cols.principal;
    extra = cols.extra_principal;
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE loan_payments SET min_payment = ?, principal = ?, extra_principal = ?
       WHERE loan_account_id = ? AND cuota = ?`
    ).run(minLoan, principal, extra, loanAccountId, label);
    syncLoanPaymentFlowParts([]);
  })();

  return { cuota: label, min_loan: minLoan, resplit, principal_pay: principal, extra_principal_pay: extra };
}
