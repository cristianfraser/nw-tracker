import { describe, expect, it } from "vitest";
import type { MortgageStatedLoanDto } from "../../types";
import { missingPaymentTerms, statedLoanValues } from "./statedLoan";

const stated: MortgageStatedLoanDto = {
  lender: "vitest_bank",
  credit_number: "VB-1",
  property: { value: 3000, value_currency: "uf", valued_on: "1995-01-05" },
  loan: { currency: "uf", payment_currency: "clp", starts_on: "1995-01-05", original_principal: 2000 },
  down_payment: { paid_on: "1994-12-20", amount: 40_000_000 },
};

describe("statedLoanValues", () => {
  it("takes the figures of the loan's own day", () => {
    expect(statedLoanValues(stated, false)).toEqual({
      name: undefined, loanName: undefined, loanCurrency: "uf", paymentCurrency: "clp",
      openedOn: "1995-01-05", balance: 2000, appraisal: 3000, appraisalCurrency: "uf", equityPaid: 40_000_000,
    });
  });
  it("leaves every figure of a day to the person who starts from a later one", () => {
    expect(statedLoanValues(stated, true)).toEqual({ name: undefined, loanName: undefined, loanCurrency: "uf", paymentCurrency: "clp" });
  });
  it("takes how the cuota is set, true on any day, and names what the documents leave out of it", () => {
    const fixed = { ...stated, loan: { ...stated.loan, payment_type: "fixed" as const, cuota_day: 5 } };
    expect(statedLoanValues(fixed, true)).toMatchObject({ paymentType: "fixed", cuotaDay: 5 });
    expect(missingPaymentTerms(fixed)).toEqual(["loan.agreed_payment"]);
    expect(missingPaymentTerms(stated)).toEqual(["loan.payment_type", "loan.cuota_day"]);
    expect(missingPaymentTerms({ ...stated, loan: { ...stated.loan, payment_type: "variable" as const, cuota_day: 5, minimum_extra_cuotas: 1 } })).toEqual([]);
  });
  it("asks for the value when the documents' one is of another day", () => {
    const values = statedLoanValues({ ...stated, property: { ...stated.property, valued_on: "1995-03-01" } }, false);
    expect(values).toMatchObject({ balance: 2000 });
    expect(values).not.toHaveProperty("appraisal");
  });
});
