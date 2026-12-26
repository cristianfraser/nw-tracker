import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import {
  computeMortgagePaymentRow,
  defaultDesgravamenClp,
} from "./mortgagePaymentCompute.js";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";

const PLAIN = { grace_cuotas: 0, first_cuota_number: null, charged_outside_balance: 0, outside_balance_owed: null };
const TERMS = { annual_rate: 0.06, life_insurance_factor: 0.00005, ...PLAIN };

// Controlled UF rate on a far-future date so the split math is deterministic regardless of
// what uf_daily holds in the synthetic test DB. on-or-before this date returns exactly this
// row (nothing later exists).
const TEST_UF_YMD = "2099-01-11";
const TEST_UF_CLP = 40_125.5;

function basePrior(overrides: Partial<DeptoMortgageSheetRow> = {}): DeptoMortgageSheetRow {
  return {
    cuota: "7",
    loan_currency: "uf",
    payment_currency: "clp",
    occurred_on: "2031-04-05",
    pago_clp: 2_500_000,
    pago_uf: 62.5,
    pct_dividendo: null,
    uf_clp_day: 40_000,
    mm_pct: null,
    yy_pct: null,
    tasa_plus: null,
    owed_uf: 2000,
    credito_restante_uf: 2000,
    pct_credito_uf: null,
    restante_clp: 80_000_000,
    pct_de_total: null,
    delta_credito_clp: null,
    valor_neto_uf: 3000,
    valor_neto_clp: 120_000_000,
    pagado_neto_uf: 1500,
    delta_valor_neto_clp: null,
    valor_vivienda_uf: 5000,
    valor_vivienda_clp: null,
    min_uf: null,
    max_uf: null,
    incendio_clp: 30_000,
    incendio_uf: null,
    desgravamen_clp: 4_000,
    desgravamen_uf: null,
    total_seguros_uf: null,
    total_seguros_clp: null,
    seguros_interes_uf: null,
    seguros_interes_clp: null,
    amortizacion_total_uf: null,
    amortizacion_total_clp: null,
    amortizacion_clp: 120_000,
    amortizacion_uf: 3,
    amortizacion_ext_clp: 2_096_000,
    amortizacion_ext_uf: 52.4,
    interes_clp: 250_000,
    interes_uf: null,
    delta_credito_amort_clp: null,
    interes_oculto_clp: null,
    interes_oculto_b_clp: null,
    interes_real_clp: null,
    interes_calculado_uf: null,
    amort_interes_text: null,
    pago_acumulado_clp: 100,
    amort_acum_clp: 50,
    interes_acum_clp: 40,
    prepayment_charge_clp: null,
    prepayment_charge_uf: null,
    ...overrides,
  };
}

describe("mortgagePaymentCompute", () => {
  beforeAll(() => {
    db.prepare(`INSERT OR REPLACE INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`).run(
      TEST_UF_YMD,
      TEST_UF_CLP
    );
  });
  afterAll(() => {
    db.prepare(`DELETE FROM uf_daily WHERE date = ?`).run(TEST_UF_YMD);
  });

  it("splits amortización exactly from the bank minimum installment (regression)", () => {
    // A modeled min payment (scenario formula) misallocates pesos between amortización and
    // prepago. With the lender's cuota mínima as input, the split is exact.
    const prior = basePrior({
      cuota: "8",
      occurred_on: "2031-05-05",
      credito_restante_uf: 2000,
      valor_vivienda_uf: 5000,
      uf_clp_day: TEST_UF_CLP,
    });
    const result = computeMortgagePaymentRow([prior], {
      occurred_on: TEST_UF_YMD,
      pago_clp: 812_000,
      interes_clp: 312_000,
      incendio_clp: 40_000,
      desgravamen_clp: 4_000,
      min_uf: 14.5,
      cuota: "9",
    }, TERMS);
    expect(result.sheet.cuota).toBe("9");
    expect(result.sheet.amortizacion_clp).toBe(225_818);
    expect(result.sheet.amortizacion_ext_clp).toBe(230_182);
    expect(result.sheet.min_uf).toBe(14.5);
    expect(result.sheet.credito_restante_uf).toBe(1988.6356);
    // Components still reconcile to pago exactly.
    expect(
      312_000 + 40_000 + 4_000 + (result.sheet.amortizacion_clp ?? 0) + (result.sheet.amortizacion_ext_clp ?? 0)
    ).toBe(812_000);
  });

  it("throws when neither min_uf nor amortización extra is supplied", () => {
    const prior = basePrior({
      cuota: "8",
      occurred_on: "2031-05-05",
      credito_restante_uf: 2000,
      uf_clp_day: TEST_UF_CLP,
    });
    expect(() =>
      computeMortgagePaymentRow([prior], {
        occurred_on: TEST_UF_YMD,
        pago_clp: 812_000,
        interes_clp: 312_000,
        incendio_clp: 40_000,
        desgravamen_clp: 4_000,
        cuota: "9",
      }, TERMS)
    ).toThrow(/cuota mínima/);
  });

  it("refuses a typed UF figure finer than the UF's stored 4 decimals", () => {
    const prior = basePrior({
      cuota: "8",
      occurred_on: "2031-05-05",
      credito_restante_uf: 2000,
      uf_clp_day: TEST_UF_CLP,
    });
    expect(() =>
      computeMortgagePaymentRow([prior], {
        occurred_on: TEST_UF_YMD,
        pago_clp: 812_000,
        interes_clp: 312_000,
        incendio_clp: 40_000,
        desgravamen_clp: 4_000,
        cuota: "9",
        min_uf: 18.12345,
      }, TERMS)
    ).toThrow(/min_uf must have at most 4 decimals/);
  });

  it("uses explicit amortización extra when given (min_uf display-only)", () => {
    const prior = basePrior({
      cuota: "8",
      occurred_on: "2031-05-05",
      credito_restante_uf: 2000,
      valor_vivienda_uf: 5000,
      uf_clp_day: TEST_UF_CLP,
    });
    const result = computeMortgagePaymentRow([prior], {
      occurred_on: TEST_UF_YMD,
      pago_clp: 812_000,
      interes_clp: 312_000,
      incendio_clp: 40_000,
      desgravamen_clp: 4_000,
      amortizacion_ext_clp: 230_180,
      min_uf: 14.5,
      cuota: "9",
    }, TERMS);
    // Explicit prepago drives the split; amortización is the remainder.
    expect(result.sheet.amortizacion_ext_clp).toBe(230_180);
    expect(result.sheet.amortizacion_clp).toBe(812_000 - 312_000 - 40_000 - 4_000 - 230_180);
    expect(result.sheet.min_uf).toBe(14.5);
  });

  it("a cuota's life insurance is the balance before it in pesos × the loan's factor", () => {
    const priorUf = 1987.6543;
    const ufDay = 40_123.45;
    const expected = defaultDesgravamenClp(priorUf, ufDay, TERMS.life_insurance_factor);
    expect(expected).toBeCloseTo(3987.5774, 3);
  });

  it("works the life insurance out only with the loan's factor; a typed one needs none", () => {
    const prior = basePrior({ cuota: "8", occurred_on: "2031-05-05", credito_restante_uf: 2000, uf_clp_day: TEST_UF_CLP });
    const input = { occurred_on: TEST_UF_YMD, pago_clp: 812_000, interes_clp: 312_000, incendio_clp: 40_000, min_uf: 14.5, cuota: "9" };
    const none = { ...PLAIN, annual_rate: null, life_insurance_factor: null };
    expect(computeMortgagePaymentRow([prior], input, TERMS).sheet.desgravamen_clp).toBe(Math.round(2000 * TEST_UF_CLP * 0.00005));
    expect(() => computeMortgagePaymentRow([prior], input, none)).toThrow(/life insurance is needed/);
    expect(computeMortgagePaymentRow([prior], { ...input, desgravamen_clp: 4_000 }, none)).toMatchObject({ desgravamen_default_clp: null, sheet: { desgravamen_clp: 4_000 } });
  });

  it("throws when UF rate is missing", () => {
    const ledger = [basePrior({ occurred_on: "1900-01-01", credito_restante_uf: 1000 })];
    expect(() =>
      computeMortgagePaymentRow(ledger, {
        occurred_on: "1900-02-01",
        pago_clp: 100_000,
        interes_clp: 50_000,
        incendio_clp: 1000,
        cuota: "99",
      }, TERMS)
    ).toThrow(/No uf rate/);
  });

  it("bank-stated crédito restante overrides the derived balance within tolerance", () => {
    // The bank amortizes in UF at higher precision than the
    // CLP components can express, so its printed balance sits 0,0001 UF above the derived
    // one. The stated figure wins; downstream fields (restante_clp, valor neto) use it.
    const prior = basePrior({
      cuota: "9",
      occurred_on: "2031-06-05",
      credito_restante_uf: 1988.6357,
      valor_vivienda_uf: 5000,
      uf_clp_day: TEST_UF_CLP,
    });
    const input = {
      occurred_on: TEST_UF_YMD,
      pago_clp: 900_000,
      interes_clp: 260_000,
      incendio_clp: 40_000,
      desgravamen_clp: 4_000,
      min_uf: 14.25,
      cuota: "10",
    };
    const derived = computeMortgagePaymentRow([prior], input, TERMS);
    expect(derived.credito_restante_used_override).toBe(false);
    expect(derived.sheet.credito_restante_uf).toBe(derived.credito_restante_derived_uf);

    const stated = derived.credito_restante_derived_uf + 0.0001;
    const result = computeMortgagePaymentRow([prior], {
      ...input,
      credito_restante_uf: stated,
    }, TERMS);
    expect(result.credito_restante_used_override).toBe(true);
    expect(result.credito_restante_derived_uf).toBe(derived.credito_restante_derived_uf);
    expect(result.sheet.credito_restante_uf).toBeCloseTo(stated, 8);
    expect(result.sheet.restante_clp).toBe(Math.round(stated * TEST_UF_CLP));
    expect(result.sheet.valor_neto_uf).toBeCloseTo(5000 - stated, 4);
    // The split itself is untouched — only the balance re-syncs to the statement.
    expect(result.sheet.amortizacion_clp).toBe(derived.sheet.amortizacion_clp);
    expect(result.sheet.amortizacion_ext_clp).toBe(derived.sheet.amortizacion_ext_clp);
  });

  it("throws when the stated crédito restante is too far from the derived balance", () => {
    const prior = basePrior({
      cuota: "9",
      occurred_on: "2031-06-05",
      credito_restante_uf: 1988.6357,
      valor_vivienda_uf: 5000,
      uf_clp_day: TEST_UF_CLP,
    });
    expect(() =>
      computeMortgagePaymentRow([prior], {
        occurred_on: TEST_UF_YMD,
        pago_clp: 900_000,
        interes_clp: 260_000,
        incendio_clp: 40_000,
        desgravamen_clp: 4_000,
        min_uf: 14.25,
        cuota: "10",
        credito_restante_uf: 1980,
      }, TERMS)
    ).toThrow(/away from the derived/);
  });

  it("throws when payment is too small for scheduled cuota split", () => {
    const ledger = [basePrior()];
    expect(() =>
      computeMortgagePaymentRow(ledger, {
        occurred_on: "2031-05-05",
        pago_clp: 10_000,
        interes_clp: 50_000,
        incendio_clp: 1000,
        desgravamen_clp: 1000,
        min_uf: 11.0,
        cuota: "8",
      }, TERMS)
    ).toThrow(/Payment too small for scheduled cuota/);
  });
});
