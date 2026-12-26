import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loanFieldsBodySchema } from "nw-tracker-contracts/requests/mortgage";
import { propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { loanFieldConditionKey, settleLoanFieldConditions } from "./loanFieldConditions.js";
import { loanFieldValue, recordLenderFields, recordPersonField } from "./loanFieldStatements.js";
import { buildMortgageCompleteness, setLoanFields } from "./mortgageCompleteness.js";
import { commitMortgagePayment, previewMortgagePayment } from "./mortgagePaymentCreate.js";
import { editMortgagePaymentMinimum } from "./mortgagePaymentMinimumEdit.js";
import { createPropertyByHand } from "./realEstateSetup.js";

/** A property and loan by hand, synthetic and in 1993; every test is rolled back. */
describe("which fields of a mortgage are on file", { timeout: 60_000 }, () => {
  let loan = 0;
  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    db.prepare(`DELETE FROM mortgage_lender_readings`).run();
    db.prepare(`DELETE FROM mortgage_payment_receipts`).run();
    db.prepare(`DELETE FROM mortgage_prepayment_simulations`).run();
    for (const day of ["1993-01-05", "1993-02-11"]) {
      db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, 40000) ON CONFLICT DO UPDATE SET clp_per_uf = excluded.clp_per_uf`).run(day);
    }
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('1993-01-01', 400)`).run();
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES ('1993-01-01', 440)`).run();
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', '1993-01-01', 1.1, 'vitest')`).run();
    loan =
      createPropertyByHand({
        name: "Vitest Fields", opened_on: "1993-01-05", appraisal_currency: "uf", appraisal: 3000,
        loan: { name: "Vitest Fields Banco", currency: "uf", payment_currency: "clp", balance_loan: 2000, equity_paid_pay: 40_000_000, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
      }).loan_account_id ?? 0;
    // As a loan on file before anybody stated how its cuota is set.
    setLoanFields(loan, { payment_type: null, cuota_day: null, grace_cuotas: null, charged_outside_balance_loan: null });
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const entry = () => {
    const [only, ...more] = buildMortgageCompleteness().entries;
    if (!only || more.length > 0) throw new Error("expected one entry");
    return only;
  };
  const field = (name: string) => entry().fields.find((f) => f.field === name);

  it("has every required field of a loan made by hand, and only what a person states missing before its first payment", () => {
    expect(entry()).toMatchObject({ loan_account_id: loan, loan_currency: "uf", missing_required: ["loan.payment_type", "loan.grace_cuotas", "loan.charged_outside_balance"], stated: null, typed: [] });
    expect(field("loan.original_principal")).toMatchObject({ status: "on_file", sources: ["manual"] });
    expect(field("cuota.interest")).toMatchObject({ status: "none_yet" });
    expect(field("loan.annual_rate")).toMatchObject({ required: false, status: "missing" });
  });

  it("names the fields the loan's figures are not computed without, until a person types them", () => {
    const needed = () => entry().fields.filter((f) => f.needed_for.length > 0).map((f) => [f.field, f.needed_for]);
    expect(needed()).toEqual([
      ["loan.payment_type", ["next_cuota", "minimum_cuota", "projection"]],
      ["loan.cuota_day", ["next_cuota", "minimum_cuota", "projection"]],
      ["loan.term_cuotas", ["minimum_cuota", "projection"]],
      ["loan.grace_cuotas", ["minimum_cuota", "projection"]],
      ["loan.charged_outside_balance", ["minimum_cuota", "projection"]],
      ["loan.annual_rate", ["minimum_cuota", "projection", "benchmark"]],
      ["loan.life_insurance_factor", ["life_insurance"]],
    ]);
    setLoanFields(loan, loanFieldsBodySchema.parse({ term_cuotas: 240, annual_rate: 0.04, life_insurance_factor: 0.00005, cuota_day: 11 }));
    expect(needed().map(([f]) => f)).toEqual(["loan.payment_type", "loan.grace_cuotas", "loan.charged_outside_balance"]);
    setLoanFields(loan, loanFieldsBodySchema.parse({ payment_type: "variable" }));
    // None is an answer to both.
    setLoanFields(loan, loanFieldsBodySchema.parse({ grace_cuotas: 0, charged_outside_balance_loan: 0 }));
    expect(entry().missing_required).toEqual([]);
    expect(needed()).toEqual([]);
    expect(field("loan.first_cuota_number")).toBeUndefined();
    // Months of grace ask how the lender numbers the first cuota after them.
    setLoanFields(loan, loanFieldsBodySchema.parse({ grace_cuotas: 5 }));
    expect(needed()).toEqual([["loan.first_cuota_number", ["minimum_cuota", "projection"]]]);
    expect(() => setLoanFields(loan, { first_cuota_number: 4 })).toThrow(/number 1, or 6/);
    expect(() => setLoanFields(loan, { grace_cuotas: 240, first_cuota_number: 1 })).toThrow(/leave no cuota/);
    setLoanFields(loan, loanFieldsBodySchema.parse({ first_cuota_number: 6 }));
    expect(needed()).toEqual([]);
    // Back to none: the number stated for the months of grace goes with them.
    setLoanFields(loan, { grace_cuotas: 0 });
    expect(entry().typed.map((t) => t.field)).not.toContain("loan.first_cuota_number");
    // An amount beyond the balance asks whether it is owed, and takes the answer with it.
    expect(() => setLoanFields(loan, { outside_balance_owed: "owed" })).toThrow(/charges on more than its balance/);
    setLoanFields(loan, loanFieldsBodySchema.parse({ charged_outside_balance_loan: 7.25 }));
    expect(needed()).toEqual([["loan.outside_balance_owed", ["projection"]]]);
    expect(entry()).toMatchObject({ missing_required: ["loan.outside_balance_owed"], grace_proposal: { owed_question: { value: 7.25, currency: "uf" } } });
    setLoanFields(loan, loanFieldsBodySchema.parse({ outside_balance_owed: "owed" }));
    expect(entry()).toMatchObject({ missing_required: [], grace_proposal: null });
    setLoanFields(loan, { charged_outside_balance_loan: 0 });
    expect(entry().typed.map((t) => t.field)).not.toContain("loan.outside_balance_owed");
    expect(loanFieldsBodySchema.safeParse({ outside_balance_owed: "maybe" }).success).toBe(false);
    expect(loanFieldsBodySchema.safeParse({ grace_cuotas: -1 }).success).toBe(false);
    expect(loanFieldsBodySchema.safeParse({ charged_outside_balance_loan: -1 }).success).toBe(false);
    expect(field("loan.life_insurance_factor")).toMatchObject({ status: "on_file", sources: ["manual"] });
  });

  it("asks a fixed payment for the agreed amount", () => {
    setLoanFields(loan, loanFieldsBodySchema.parse({ payment_type: "fixed", grace_cuotas: 0 }));
    const needed = Object.fromEntries(entry().fields.filter((f) => f.needed_for.length > 0).map((f) => [f.field, f.needed_for]));
    expect(needed).toEqual({
      "loan.cuota_day": ["next_cuota", "projection"],
      "loan.agreed_payment": ["next_cuota", "projection"],
      "loan.charged_outside_balance": ["projection"],
      "loan.term_cuotas": ["projection"],
      "loan.annual_rate": ["projection", "benchmark"],
      "loan.life_insurance_factor": ["life_insurance"],
    });
    setLoanFields(loan, loanFieldsBodySchema.parse({ agreed_payment_loan: 12.5 }));
    expect(entry().typed).toContainEqual({ field: "loan.agreed_payment", value: 12.5 });
    expect(() => setLoanFields(loan, { agreed_payment_loan: 12.123456 })).toThrow(/agreed_payment_loan must have at most/);
    expect(loanFieldsBodySchema.safeParse({ cuota_day: 32 }).success).toBe(false);
    expect(loanFieldsBodySchema.safeParse({ payment_type: "mixed" }).success).toBe(false);
  });

  it("takes a typed cuota as its payment type says: refused with none, split off the minimum, or all principal", () => {
    const cuota = { occurred_on: "1993-02-11", pago_clp: 744_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: "1" };
    expect(() => previewMortgagePayment(loan, { ...cuota, min_uf: 15 })).toThrow(/payment type is needed first/);
    setLoanFields(loan, { payment_type: "variable" });
    expect(previewMortgagePayment(loan, { ...cuota, min_uf: 15 }).sheet).toMatchObject({ amortizacion_pay: 256_000, amortizacion_ext_pay: 144_000 });
    setLoanFields(loan, { payment_type: "fixed" });
    expect(() => commitMortgagePayment(loan, { ...cuota, min_uf: 15 })).toThrow(/fixed payment has no minimum/);
    commitMortgagePayment(loan, cuota);
    expect(db.prepare(`SELECT principal_minor, extra_principal_minor FROM loan_payments WHERE loan_account_id = ? AND leg = 'loan' AND cuota = '1'`).raw().get(loan)).toEqual([400_000, null]);
    expect(() => editMortgagePaymentMinimum(loan, "1", 15)).toThrow(/fixed payment has no minimum/);
    setLoanFields(loan, { payment_type: null });
    expect(() => editMortgagePaymentMinimum(loan, "1", 15)).toThrow(/payment type is needed first/);
  });

  it("says a balance the app worked out is derived, and names the figure a payment lacks", () => {
    setLoanFields(loan, { payment_type: "variable" });
    const paid = commitMortgagePayment(loan, {
      occurred_on: "1993-02-11", pago_clp: 744_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: "1",
      min_uf: null, max_uf: null, amortizacion_ext_clp: 0, credito_restante_uf: null,
    });
    expect(field("loan.current_balance")).toMatchObject({ status: "on_file", sources: ["derived"] });
    expect(field("cuota.balance_after")?.sources).toEqual(["derived"]);
    db.prepare(`UPDATE loan_payments SET interest_minor = NULL, parts_difference_reason = 'vitest' WHERE movement_id IN (?, ?)`).run(paid.mortgage_movement_id, paid.property_movement_id);
    clearAggregationCache();
    expect(field("cuota.interest")).toMatchObject({ status: "missing", missing_rows: 1 });
    expect(entry().missing_required).toEqual(["loan.grace_cuotas", "loan.charged_outside_balance", "cuota.interest"]);
  });

  it("keeps a typed value beside the lender's, reads the lender's, and asks after two readings that differ", () => {
    setLoanFields(loan, loanFieldsBodySchema.parse({ term_cuotas: 240, annual_rate: 0.04 }));
    expect(entry().typed).toEqual([{ field: "loan.annual_rate", value: 0.04 }, { field: "loan.term_cuotas", value: 240 }]);
    const key = loanFieldConditionKey(loan, "loan.term_cuotas");
    const open = () => openAppMessageKeys("mortgage-field-differs:");
    const lender = (day: string, term: number) => {
      recordLenderFields(loan, "vitest_bank", { loan: { currency: "uf", term_cuotas: term, original_principal: 2000, starts_on: "1993-01-05" } }, day);
      settleLoanFieldConditions();
    };
    lender("1993-02-01", 360);
    expect(open()).toEqual([]);
    lender("1993-02-02", 360);
    expect(open()).toEqual([key]);
    expect(loanFieldValue(loan, "loan.term_cuotas")).toMatchObject({ value: 360, source: "vitest_bank" });
    expect(field("loan.term_cuotas")?.sources).toEqual(["manual", "vitest_bank"]);
    // An older reading does not take a newer one's word back.
    lender("1993-01-20", 300);
    expect(loanFieldValue(loan, "loan.term_cuotas")?.value).toBe(360);
    setLoanFields(loan, { term_cuotas: null });
    expect(open()).toEqual([]);
  });

  it("keeps the last figure a person typed, even over one of theirs dated later", () => {
    recordPersonField(loan, "loan.cuota_day", 11, "uf", "1993-02-02");
    recordPersonField(loan, "loan.cuota_day", 5, "uf", "1993-02-01");
    expect(loanFieldValue(loan, "loan.cuota_day")).toMatchObject({ value: 5, stated_on: "1993-02-01" });
  });

  it("asks for the grace data of a loan with a ledger until it is all stated, 0 included", () => {
    const open = () => openAppMessageKeys("mortgage-grace-missing:");
    settleLoanFieldConditions();
    expect(open()).toEqual([`mortgage-grace-missing:${loan}`]);
    setLoanFields(loan, { grace_cuotas: 0 });
    expect(open()).toHaveLength(1);
    setLoanFields(loan, { charged_outside_balance_loan: 7.25 });
    expect(open()).toHaveLength(1);
    setLoanFields(loan, { outside_balance_owed: "not_owed" });
    expect(open()).toEqual([]);
    setLoanFields(loan, { grace_cuotas: 2 });
    expect(open()).toHaveLength(1);
    setLoanFields(loan, { first_cuota_number: 1 });
    expect(open()).toEqual([]);
  });

  it("asks when the ledger was opened with another amount than the one lent", () => {
    for (const day of ["1993-02-01", "1993-02-02"]) {
      recordLenderFields(loan, "vitest_bank", { loan: { currency: "uf", original_principal: 2100, starts_on: "1993-01-05" } }, day);
      settleLoanFieldConditions();
    }
    expect(openAppMessageKeys("mortgage-field-differs:")).toEqual([loanFieldConditionKey(loan, "loan.original_principal")]);
  });
});
