/**
 * What a fixed loan's page asks after a prepayment (`loanAgreedPayment.ts`): the payment on file, stated
 * before it, and the figure the app proposes for the new one, for a person to confirm or type over
 * (`PUT /api/accounts/:id/loan-fields`). Nothing writes the proposal by itself.
 *
 * The proposal keeps the term, as the bank does: the level payment that pays today's balance off at the
 * stated rate (`loanSchedule.ts`) by the term's last cuota, plus the insurance of the last cuota paid, as the minimum of a
 * variable payment has it. Without one of those there is no proposal, and the figure is typed.
 */
import type { LoanOutdatedPaymentDto } from "nw-tracker-contracts/dto";
import { isDeptoPieCuota, isDeptoPrepagoCuota, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { roundToCurrency } from "./displayUnits.js";
import { agreedPaymentOf } from "./loanAgreedPayment.js";
import { monthlyRateOfAnnual } from "./loanRate.js";
import { chargedBase, cuotasLeft } from "./loanSchedule.js";
import { loanTerms, type LoanTerms } from "./loanTerms.js";
import { annuityPayment, isLoanPaidOff, ledgerStatedBalance, nextAgreedCuota } from "./mortgageScenarioPayments.js";

/** The new cuota at the kept term; null while something it needs is not on file. */
function proposedAgreedPayment(ledger: readonly DeptoMortgageSheetRow[], terms: LoanTerms): LoanOutdatedPaymentDto["proposal"] {
  const next = nextAgreedCuota(ledger, terms);
  const stated = ledgerStatedBalance(ledger);
  const balance = stated == null ? null : chargedBase(stated, terms);
  const insurance = ledger.filter((r) => !isDeptoPieCuota(r.cuota) && !isDeptoPrepagoCuota(r.cuota)).at(-1)?.total_seguros_uf;
  const cuotas = next == null ? null : cuotasLeft(terms, next.cuota);
  if (next == null || balance == null || insurance == null || terms.annual_rate == null || cuotas == null) return null;
  const money = (value: number) => ({ value: roundToCurrency(value, next.loan_currency), currency: next.loan_currency });
  return {
    payment: money(annuityPayment(balance, monthlyRateOfAnnual(terms.annual_rate), cuotas) + insurance),
    insurance: money(insurance),
    balance: money(balance),
    cuotas,
  };
}

/** The question of a fixed loan whose agreed payment a prepayment outdated; null while it holds, and once nothing is owed. */
export function outdatedAgreedPayment(loanAccountId: number): LoanOutdatedPaymentDto | null {
  const terms = loanTerms(loanAccountId);
  const agreed = terms.payment_type === "fixed" ? agreedPaymentOf(loanAccountId) : null;
  if (agreed?.outdated_by == null) return null;
  const ledger = deptoLedgerForLoan(loanAccountId);
  const last = ledger.at(-1);
  if (!last || isLoanPaidOff(ledger)) return null;
  return {
    stated: { value: agreed.value, currency: last.loan_currency },
    stated_on: agreed.stated_on,
    prepaid_on: agreed.outdated_by,
    proposal: proposedAgreedPayment(ledger, terms),
  };
}
