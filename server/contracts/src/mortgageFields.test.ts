import { describe, expect, it } from "vitest";
import { mortgageLoanFactsKind } from "./kinds/mortgageLoanFacts.js";
import { LOAN_PAYMENT_TYPES, figuresNeeding, isFieldOfLoan, mortgageFactsSchema, statesMortgageField, type MortgageFacts, type MortgageField } from "./mortgageFields.js";
import { MORTGAGE_SOURCES, mortgageFactsOf, mortgageFactsOfLoanFacts } from "./mortgageSources.js";

const SUPPLY = { always: ["loan.currency", "loan.payment_currency", "cuota.number", "cuota.total"], when_stated: ["cuota.balance_after", "loan.annual_rate"] } as const;
const facts: MortgageFacts = { loan: { currency: "usd", payment_currency: "usd" }, cuotas: [{ number: 1, total: 900, balance_after: 99_000 }] };

describe("the mortgage field set", () => {
  it("holds what a source sends to the fields it declares", () => {
    const schema = mortgageFactsSchema(SUPPLY);
    expect(schema.parse(facts)).toEqual(facts);
    const refused = (f: unknown) => schema.safeParse(f).success === false;
    // Claimed and left out; null for a figure it does not have; one it never declared; one that is no field.
    expect(refused({ ...facts, cuotas: [{ number: 1 }] })).toBe(true);
    expect(refused({ ...facts, loan: { currency: "usd" } })).toBe(true);
    expect(refused({ loan: facts.loan })).toBe(true);
    expect(refused({ ...facts, loan: { ...facts.loan, annual_rate: null } })).toBe(true);
    expect(refused({ ...facts, cuotas: [{ number: 1, total: 900, interest: 400 }] })).toBe(true);
    expect(refused({ ...facts, loan: { ...facts.loan, rate: 0.05 } })).toBe(true);
    expect(schema.safeParse({ ...facts, cuotas: [] }).success).toBe(true);
  });

  it("takes a source's word on the payment type, and needs of each type only what it has", () => {
    const schema = mortgageFactsSchema({ always: ["loan.payment_type"], when_stated: ["loan.cuota_day"] });
    expect(LOAN_PAYMENT_TYPES.every((payment_type) => schema.safeParse({ loan: { payment_type, cuota_day: 31 } }).success)).toBe(true);
    expect(schema.safeParse({ loan: { payment_type: "mixed" } }).success).toBe(false);
    expect(schema.safeParse({ loan: { payment_type: "fixed", cuota_day: 32 } }).success).toBe(false);
    expect(figuresNeeding("loan.cuota_day", "variable")).toContain("minimum_cuota");
    expect(figuresNeeding("loan.cuota_day", "fixed")).toEqual(["next_cuota", "projection"]);
    expect([null, ...LOAN_PAYMENT_TYPES].map((t) => isFieldOfLoan("loan.agreed_payment", { payment_type: t }))).toEqual([false, false, true]);
    expect(isFieldOfLoan("loan.cuota_day", {})).toBe(true);
    // Only months of grace leave open how the first cuota is numbered.
    expect([null, 0, 4].map((grace) => isFieldOfLoan("loan.first_cuota_number", { grace_cuotas: grace }))).toEqual([false, false, true]);
    // And only an amount charged on beyond the balance whether it is owed.
    expect([null, 0, 7.25].map((amount) => isFieldOfLoan("loan.outside_balance_owed", { charged_outside_balance: amount }))).toEqual([false, false, true]);
  });

  it("says of a list whether every entry states a field", () => {
    expect(statesMortgageField(facts, "cuota.balance_after")).toBe(true);
    expect(statesMortgageField({ ...facts, cuotas: [{ number: 1, balance_after: 1 }, { number: 2 }] }, "cuota.balance_after")).toBe(false);
    expect(statesMortgageField({ cuotas: [] }, "cuota.number")).toBe(false);
  });

  it("refuses an envelope that breaks its own declaration", () => {
    const always = [
      "loan.currency", "loan.payment_currency", "loan.current_balance", "loan.balance_on",
      "cuota.number", "cuota.paid_on", "cuota.total", "cuota.principal", "cuota.interest", "cuota.insurance_fire", "cuota.insurance_life",
    ] as MortgageField[];
    const cuota = { number: 1, paid_on: "2001-04-10", total: 900, principal: 500, interest: 390, insurance_fire: 6, insurance_life: 4 };
    const loan = { currency: "usd", payment_currency: "usd", current_balance: 99_500, balance_on: "2001-05-02" };
    const envelope = (sent: MortgageFacts = { loan, cuotas: [cuota] }, supplied: MortgageField[] = always) =>
      mortgageLoanFactsKind.payload.safeParse({
        lender: "otherbank", credit_number: "X-1", read_at: "2001-05-02T10:00:00-04:00",
        supplies: { always: supplied, when_stated: ["cuota.balance_after"] }, facts: sent,
      });
    const ok = envelope();
    expect(ok.data && mortgageFactsOfLoanFacts(ok.data).loan).toMatchObject({ lender: "otherbank", credit_number: "X-1", currency: "usd" });
    expect(envelope({ loan, cuotas: [{ ...cuota, interest: undefined }] }).success).toBe(false);
    expect(envelope({ loan, cuotas: [cuota], property: { name: "Undeclared" } }).success).toBe(false);
    expect(envelope({ loan, cuotas: [{ ...cuota, total: 1_900 }] }).success).toBe(false);
    expect(envelope(undefined, always.filter((f) => f !== "loan.balance_on")).success).toBe(false);
    expect(envelope(undefined, [...always, "loan.lender"]).success).toBe(false);
  });

  it("reads each mortgage kind's payload in these terms, leaving out what the document does", () => {
    const insurance = { fire_uf: 1, life_uf: 1, other_uf: null, fire_pesos: 40, life_pesos: 4, other_pesos: null };
    const row = { due_on: "2001-02-10", amortization_pesos: 400, extra_amortization_pesos: null, interest_pesos: 300, default_interest_pesos: null, collection_fee_pesos: null, insurance };
    const read = mortgageFactsOf("mortgage.lender_statement", {
      lender: "metlife", credit_number: "C-1", read_at: "2001-02-13T01:00:00Z",
      credit: { balance_uf: 1990, original_debt_uf: 2000, total_cuotas: null, last_paid_cuota: null, last_paid_on: null, last_paid_pesos: null },
      pending: [],
      history: [
        { ...row, cuota: 1, status: "paid", paid_on: "2001-02-09", total_pesos: 744 },
        { ...row, cuota: 2, status: "pending", paid_on: null, total_pesos: null },
      ],
    });
    // The balance is of the Chile day the portal was read.
    expect(read.loan).toEqual({ lender: "metlife", credit_number: "C-1", currency: "uf", payment_currency: "clp", original_principal: 2000, current_balance: 1990, balance_on: "2001-02-12" });
    expect(read.cuotas).toEqual([{ number: 1, due_on: "2001-02-10", paid_on: "2001-02-09", total: 744, principal: 400, interest: 300, insurance_fire: 40, insurance_life: 4 }]);
    const never = [...MORTGAGE_SOURCES["mortgage.lender_statement"].supply.always, ...MORTGAGE_SOURCES["mortgage.lender_statement"].supply.when_stated];
    expect(never.some((f) => f.startsWith("prepayment.") || f.startsWith("down_payment.") || f.startsWith("property."))).toBe(false);
    expect(
      mortgageFactsOf("mortgage.payment_receipt", { lender: "metlife", transaction_id: "T", paid_on: "2001-02-09", amount_clp: 744, credit_number: "C-1", dividend_number: "1", due_on: "2001-02-10" }).cuotas
    ).toEqual([{ due_on: "2001-02-10", paid_on: "2001-02-09", total: 744 }]);
  });
});
