import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loanFieldsBodySchema } from "nw-tracker-contracts/requests/mortgage";
import { propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { loanFieldConditionKey, settleLoanFieldConditions } from "./loanFieldConditions.js";
import { loanFieldValue, recordLenderFields } from "./loanFieldStatements.js";
import { buildMortgageCompleteness, setLoanFields } from "./mortgageCompleteness.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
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
        loan: { name: "Vitest Fields Banco", currency: "uf", payment_currency: "clp", balance_loan: 2000, equity_paid_pay: 40_000_000 },
      }).loan_account_id ?? 0;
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

  it("has every required field of a loan made by hand, and nothing missing before its first payment", () => {
    expect(entry()).toMatchObject({ loan_account_id: loan, loan_currency: "uf", missing_required: [], stated: null, typed: [] });
    expect(field("loan.original_principal")).toMatchObject({ status: "on_file", sources: ["manual"] });
    expect(field("cuota.interest")).toMatchObject({ status: "none_yet" });
    expect(field("loan.annual_rate")).toMatchObject({ required: false, status: "missing" });
  });

  it("names the fields the loan's figures are not computed without, until a person types them", () => {
    const needed = () => entry().fields.filter((f) => f.needed_for.length > 0).map((f) => [f.field, f.needed_for]);
    expect(needed()).toEqual([
      ["loan.term_cuotas", ["minimum_cuota", "projection"]],
      ["loan.annual_rate", ["minimum_cuota", "projection", "benchmark"]],
      ["loan.life_insurance_factor", ["life_insurance"]],
    ]);
    setLoanFields(loan, loanFieldsBodySchema.parse({ term_cuotas: 240, annual_rate: 0.04, life_insurance_factor: 0.00005 }));
    expect(needed()).toEqual([]);
    expect(field("loan.life_insurance_factor")).toMatchObject({ status: "on_file", sources: ["manual"] });
  });

  it("says a balance the app worked out is derived, and names the figure a payment lacks", () => {
    const paid = commitMortgagePayment(loan, {
      occurred_on: "1993-02-11", pago_clp: 744_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: "1",
      min_uf: null, max_uf: null, amortizacion_ext_clp: 0, credito_restante_uf: null,
    });
    expect(field("loan.current_balance")).toMatchObject({ status: "on_file", sources: ["derived"] });
    expect(field("cuota.balance_after")?.sources).toEqual(["derived"]);
    db.prepare(`UPDATE loan_payments SET interest_minor = NULL, parts_difference_reason = 'vitest' WHERE movement_id IN (?, ?)`).run(paid.mortgage_movement_id, paid.property_movement_id);
    clearAggregationCache();
    expect(field("cuota.interest")).toMatchObject({ status: "missing", missing_rows: 1 });
    expect(entry().missing_required).toEqual(["cuota.interest"]);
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

  it("asks when the ledger was opened with another amount than the one lent", () => {
    for (const day of ["1993-02-01", "1993-02-02"]) {
      recordLenderFields(loan, "vitest_bank", { loan: { currency: "uf", original_principal: 2100, starts_on: "1993-01-05" } }, day);
      settleLoanFieldConditions();
    }
    expect(openAppMessageKeys("mortgage-field-differs:")).toEqual([loanFieldConditionKey(loan, "loan.original_principal")]);
  });
});
