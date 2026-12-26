import type { LoanPaymentType, OutsideBalanceAnswer } from "nw-tracker-contracts/dto/apiConstants";
import type { MortgageCompletenessEntryDto, MortgageStatedLoanDto } from "../../types";

/** What the form creates a property and its loan from; a field left out is one the person gives. */
export interface StatedLoanValues {
  name?: string;
  openedOn?: string;
  appraisal?: number;
  appraisalCurrency?: string;
  loanName?: string;
  loanCurrency?: string;
  paymentCurrency?: string;
  balance?: number;
  equityPaid?: number;
  paymentType?: LoanPaymentType;
  cuotaDay?: number;
  graceCuotas?: number;
  firstCuotaNumber?: number;
  chargedOutsideBalance?: number;
  outsideBalanceOwed?: OutsideBalanceAnswer;
  agreedPayment?: number;
}

/** What the form asks of how the cuota is set and the documents leave out: the type, or with one stated, its own fields. */
export function missingPaymentTerms(stated: MortgageStatedLoanDto): MortgageCompletenessEntryDto["missing_required"] {
  const { payment_type: type, cuota_day: day, agreed_payment: agreed } = stated.loan ?? {};
  return [
    ...(type == null ? (["loan.payment_type"] as const) : []),
    ...(day == null ? (["loan.cuota_day"] as const) : []),
    ...(type === "fixed" && agreed == null ? (["loan.agreed_payment"] as const) : []),
  ];
}

/**
 * What a lender's documents state of the form's fields, so the person is not asked for them. The form
 * holds the figures of one day: the amount lent, the property's value and the down payment are taken
 * only when they are true on it. `laterDay`: the person starts from another day than the loan's own,
 * so every figure of a day is theirs to give.
 */
export function statedLoanValues(stated: MortgageStatedLoanDto, laterDay: boolean): StatedLoanValues {
  const { property, loan, down_payment: down } = stated;
  const own: StatedLoanValues = {
    name: property?.name,
    loanName: loan?.name,
    loanCurrency: loan?.currency,
    paymentCurrency: loan?.payment_currency,
    paymentType: loan?.payment_type,
    cuotaDay: loan?.cuota_day,
    graceCuotas: loan?.grace_cuotas,
    firstCuotaNumber: loan?.first_cuota_number,
    chargedOutsideBalance: loan?.charged_outside_balance,
    outsideBalanceOwed: loan?.outside_balance_owed,
    agreedPayment: loan?.agreed_payment,
  };
  const day = loan?.starts_on;
  if (laterDay || day == null) return own;
  const valued = property?.value != null && property.value_currency != null && property.valued_on === day;
  return {
    ...own,
    openedOn: day,
    balance: loan?.original_principal,
    ...(valued ? { appraisal: property.value, appraisalCurrency: property.value_currency } : {}),
    equityPaid: down?.paid_on != null && down.paid_on <= day ? down.amount : undefined,
  };
}
