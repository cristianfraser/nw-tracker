import type { MortgageStatedLoanDto } from "../../types";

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
