/**
 * What each loan is computed by, read from its own data (`loan_field_statements`): its payment
 * type and its cuota's day, the minimum cuota and the payoff projection of a variable payment (rate,
 * term, extra cuotas), the agreed payment of a fixed one, the benchmark at its rate, and the life insurance a new
 * cuota is suggested. One nobody stated is null, and what needs it is not computed: the mortgage
 * completeness names the field and those figures (`needed_for`). A leaf over the statements.
 */
import { LOAN_PAYMENT_TYPES, type LoanPaymentType } from "nw-tracker-contracts";
import { agreedPaymentOf } from "./loanAgreedPayment.js";
import { loanFieldValue, type StatedLoanField } from "./loanFieldStatements.js";

export type LoanTerms = {
  /** Whether the person pays an agreed cuota or chooses above a minimum; nothing infers it. */
  payment_type: LoanPaymentType | null;
  /** The day of the month each cuota is due from (`mortgageCuotaDay.ts`). */
  cuota_day: number | null;
  /** The minimum's annuity runs over the term less the cuota's number, plus this many. */
  minimum_extra_cuotas: number | null;
  /** The whole cuota of a fixed payment, in the loan's currency. */
  agreed_payment: number | null;
  /** The day of the prepayment that payment was stated before (`loanAgreedPayment.ts`): it is the old cuota. Null while it holds. */
  agreed_payment_outdated_by: string | null;
  /** A fraction: 0.04 is 4%. */
  annual_rate: number | null;
  /** The number of cuotas the loan was granted for. */
  term_cuotas: number | null;
  /** The day the first cuota that paid something was due: where the schedule counts from (`mortgageScenarioPayments.ts`). */
  first_cuota_on: string | null;
  /** A cuota's life insurance ÷ the balance before it, both in the payments' currency. */
  life_insurance_factor: number | null;
};

/** Of a property with no loan. */
export const NO_LOAN_TERMS: LoanTerms = {
  payment_type: null,
  cuota_day: null,
  minimum_extra_cuotas: null,
  agreed_payment: null,
  agreed_payment_outdated_by: null,
  annual_rate: null,
  term_cuotas: null,
  first_cuota_on: null,
  life_insurance_factor: null,
};

function numberOf(loanAccountId: number, field: StatedLoanField): number | null {
  const value = loanFieldValue(loanAccountId, field)?.value ?? null;
  if (value != null && typeof value !== "number") throw new Error(`loan ${loanAccountId}: ${field} is not a number`);
  return value;
}

function dayOf(loanAccountId: number, field: StatedLoanField): string | null {
  const value = loanFieldValue(loanAccountId, field)?.value ?? null;
  if (value != null && typeof value !== "string") throw new Error(`loan ${loanAccountId}: ${field} is not a day`);
  return value;
}

/** The loan's stated payment type, or null while nobody stated it. */
export function loanPaymentType(loanAccountId: number): LoanPaymentType | null {
  const value = loanFieldValue(loanAccountId, "loan.payment_type")?.value ?? null;
  if (value == null) return null;
  const type = LOAN_PAYMENT_TYPES.find((t) => t === value);
  if (!type) throw new Error(`loan ${loanAccountId}: «${value}» is no payment type`);
  return type;
}

export function loanTerms(loanAccountId: number | null): LoanTerms {
  if (loanAccountId == null) return NO_LOAN_TERMS;
  const agreed = agreedPaymentOf(loanAccountId);
  return {
    payment_type: loanPaymentType(loanAccountId),
    cuota_day: numberOf(loanAccountId, "loan.cuota_day"),
    minimum_extra_cuotas: numberOf(loanAccountId, "loan.minimum_extra_cuotas"),
    agreed_payment: agreed?.value ?? null,
    agreed_payment_outdated_by: agreed?.outdated_by ?? null,
    annual_rate: numberOf(loanAccountId, "loan.annual_rate"),
    term_cuotas: numberOf(loanAccountId, "loan.term_cuotas"),
    first_cuota_on: dayOf(loanAccountId, "loan.first_cuota_on"),
    life_insurance_factor: numberOf(loanAccountId, "loan.life_insurance_factor"),
  };
}
