/**
 * What each loan is computed by, read from its own data (`loan_field_statements`): the minimum cuota
 * and the payoff projection (rate and term), the benchmark at its rate, and the life insurance a new
 * cuota is suggested. One nobody stated is null, and what needs it is not computed: the mortgage
 * completeness names the field and those figures (`needed_for`). A leaf over the statements.
 */
import { loanFieldValue, type StatedLoanField } from "./loanFieldStatements.js";

export type LoanTerms = {
  /** A fraction: 0.04 is 4%. */
  annual_rate: number | null;
  /** The number of cuotas the loan was granted for: the minimum is the annuity that ends with them. */
  term_cuotas: number | null;
  /** A cuota's life insurance ÷ the balance before it, both in the payments' currency. */
  life_insurance_factor: number | null;
};

/** Of a property with no loan. */
export const NO_LOAN_TERMS: LoanTerms = { annual_rate: null, term_cuotas: null, life_insurance_factor: null };

function numberOf(loanAccountId: number, field: StatedLoanField): number | null {
  const value = loanFieldValue(loanAccountId, field)?.value ?? null;
  if (value != null && typeof value !== "number") throw new Error(`loan ${loanAccountId}: ${field} is not a number`);
  return value;
}

export function loanTerms(loanAccountId: number | null): LoanTerms {
  if (loanAccountId == null) return NO_LOAN_TERMS;
  return {
    annual_rate: numberOf(loanAccountId, "loan.annual_rate"),
    term_cuotas: numberOf(loanAccountId, "loan.term_cuotas"),
    life_insurance_factor: numberOf(loanAccountId, "loan.life_insurance_factor"),
  };
}
