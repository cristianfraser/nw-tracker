/**
 * Correct a stored cuota's minimum payment (`loan_payments.min_payment`, the lender's «cuota
 * mínima» in the loan currency) — `PATCH /api/accounts/:id/mortgage-payments/:cuota/minimum`.
 *
 * - A prepago has no minimum, nor has a loan with a fixed payment: refused, as is a loan whose
 *   payment type nobody stated.
 * - A cuota logged by hand (`origin = 'manual'`) whose stored split is the one its stored minimum
 *   gives (`computeMortgagePaymentRow`) was split off that minimum, so the split is done again
 *   with the new minimum: same pesos, same parts, the stored balance after it as the stated
 *   balance (the compute's tolerance guard holds it). The two principal parts move between each
 *   other and the balance stays, so no later cuota changes. A hand-logged cuota with no minimum,
 *   or whose split is not its minimum's (the form took an explicit extra principal), keeps its
 *   split: only the minimum changes.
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
  loanPaymentMinor,
  sheetRowToPaymentRow,
  type LoanPaymentRow,
  loanPaymentRowSql,
} from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { loanPaymentType, loanTerms } from "./loanTerms.js";
import { numericCuota } from "./loanSchedule.js";
import { computeMortgagePaymentRow, requireLoanCoins } from "./mortgagePaymentCompute.js";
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
  const paymentType = loanPaymentType(loanAccountId);
  if (paymentType === "fixed") throw new InputError("a loan with a fixed payment has no minimum");
  if (paymentType == null) throw new InputError("the loan's payment type is needed first: state it in its data");
  if (!Number.isFinite(minLoan) || minLoan <= 0) throw new InputError("min_loan must be a positive number");

  const legs = db
    .prepare(`SELECT ${loanPaymentRowSql()} FROM loan_payments p WHERE p.loan_account_id = ? AND p.cuota = ? ORDER BY p.leg`)
    .all(loanAccountId, label) as LoanPaymentRow[];
  if (legs.length === 0) throw new InputError(`Loan ${loanAccountId} has no cuota ${label}`);
  if (legs.length !== 2 || legs[0]!.leg !== "loan" || legs[1]!.leg !== "property") {
    throw new Error(`loan_payments: cuota ${label} of loan ${loanAccountId} must be one loan leg and one property leg, found ${legs.map((l) => l.leg).join(", ")}`);
  }
  const [loanLeg, propertyLeg] = legs as [LoanPaymentRow, LoanPaymentRow];
  requireLoanCoins({ min_loan: minLoan }, loanLeg.loan_currency);
  if (loanLeg.origin !== propertyLeg.origin) {
    throw new Error(`loan_payments: the two legs of cuota ${label} of loan ${loanAccountId} name different origins`);
  }

  let principal = loanLeg.principal;
  let extra = loanLeg.extra_principal;
  let resplit = false;
  if (loanLeg.origin === "manual" && loanLeg.min_payment != null) {
    const ledger = [...deptoLedgerForLoan(loanAccountId)].sort(deptoLedgerChronoCompare);
    const at = ledger.findIndex((r) => r.cuota === label);
    if (at < 0) throw new Error(`depto ledger: loan ${loanAccountId} has loan_payments for cuota ${label} but no ledger row`);
    const row = ledger[at]!;
    const need = (v: number | null, field: string): number => {
      if (v == null) throw new Error(`depto ledger: cuota ${label} of loan ${loanAccountId} has no ${field}`);
      return v;
    };
    // The split a minimum gives, stored as the create path stores it (whole pesos, no extra = null).
    const splitFor = (min: number) => {
      const computed = computeMortgagePaymentRow(ledger.slice(0, at), {
        occurred_on: row.occurred_on,
        pago_clp: row.pago_clp,
        interes_clp: need(row.interes_clp, "interest"),
        incendio_clp: need(row.incendio_clp, "fire insurance"),
        desgravamen_clp: need(row.desgravamen_clp, "life insurance"),
        cuota: label,
        min_uf: min,
        max_uf: row.max_uf,
        amortizacion_ext_clp: null,
        credito_restante_uf: need(row.credito_restante_uf, "balance after"),
      }, loanTerms(loanAccountId));
      return loanPaymentColumnsFromPaymentRow(sheetRowToPaymentRow(computed.sheet), computed.sheet.loan_currency, computed.sheet.payment_currency);
    };
    const current = splitFor(loanLeg.min_payment);
    if (current.principal === loanLeg.principal && current.extra_principal === loanLeg.extra_principal) {
      const cols = splitFor(minLoan);
      principal = cols.principal;
      extra = cols.extra_principal;
      resplit = true;
    }
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE loan_payments SET min_payment_minor = ?, principal_minor = ?, extra_principal_minor = ?
       WHERE loan_account_id = ? AND cuota = ?`
    ).run(
      loanPaymentMinor(minLoan, loanLeg.loan_currency),
      loanPaymentMinor(principal, loanLeg.payment_currency),
      loanPaymentMinor(extra, loanLeg.payment_currency),
      loanAccountId,
      label
    );
    syncLoanPaymentFlowParts([]);
  })();

  return { cuota: label, min_loan: minLoan, resplit, principal_pay: principal, extra_principal_pay: extra };
}
