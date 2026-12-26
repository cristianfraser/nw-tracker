import { describe, expect, it } from "vitest";
import {
  balanceUfBeforePayment,
  computeMortgagePaymentAnalytics,
  formatSheetPercent,
  mortgageAnalyticsMetaFromLedger,
} from "./mortgagePaymentAnalytics.js";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { monthlyRateOfAnnual } from "./loanRate.js";

const meta = {
  hipoteca_tras_pie_uf: 3000,
  pie_restante_clp: 120_000_000,
  annual_rate: 0.06,
  charged_outside_balance: 0,
};

function cuota27Row(): DeptoMortgageSheetRow {
  return {
    cuota: "27",
    loan_currency: "uf",
    payment_currency: "clp",
    occurred_on: "2036-05-11",
    pago_clp: 2_954_500,
    pago_uf: 72.061,
    uf_clp_day: 41_000,
    credito_restante_uf: 1437,
    owed_uf: 1437,
    restante_clp: 58_917_000,
    amortizacion_clp: 123_000,
    amortizacion_uf: 3,
    amortizacion_ext_clp: 2_460_000,
    amortizacion_ext_uf: 60,
    interes_clp: 328_000,
    interes_uf: 8,
    valor_neto_clp: 187_083_000,
    delta_credito_clp: -1_083_000,
    delta_valor_neto_clp: null,
    incendio_clp: 40_000,
    desgravamen_clp: 3_500,
    total_seguros_clp: 43_500,
    seguros_interes_uf: null,
    seguros_interes_clp: null,
    amortizacion_total_uf: null,
    amortizacion_total_clp: null,
    min_uf: 12.061,
    max_uf: null,
    pagado_neto_uf: 1563,
    valor_neto_uf: 4563,
    valor_vivienda_uf: 6000,
    valor_vivienda_clp: 246_000_000,
    pago_acumulado_clp: 150_000_000,
    amort_acum_clp: 64_000_000,
    interes_acum_clp: 11_000_000,
    prepayment_charge_clp: null,
    prepayment_charge_uf: null,
    pct_dividendo: null,
    mm_pct: null,
    yy_pct: null,
    tasa_plus: null,
    pct_credito_uf: null,
    pct_de_total: null,
    delta_credito_amort_clp: null,
    interes_oculto_clp: null,
    interes_oculto_b_clp: null,
    interes_real_clp: null,
    interes_calculado_uf: null,
    amort_interes_text: null,
    incendio_uf: null,
    desgravamen_uf: null,
    total_seguros_uf: null,
  };
}

function cuota26Row(): DeptoMortgageSheetRow {
  return {
    ...cuota27Row(),
    cuota: "26",
    occurred_on: "2036-04-11",
    uf_clp_day: 40_000,
    credito_restante_uf: 1500,
    restante_clp: 60_000_000,
    pago_uf: 72.5,
    amortizacion_ext_uf: 60.5,
    amortizacion_ext_clp: 2_420_000,
    interes_clp: 330_000,
    delta_credito_clp: -1_500_000,
  };
}

function cuota15Row(): DeptoMortgageSheetRow {
  return {
    ...cuota27Row(),
    cuota: "15",
    occurred_on: "2035-05-11",
    uf_clp_day: 39_000,
  };
}

describe("monthlyRateOfAnnual", () => {
  it("matches cuota 27 reference interest", () => {
    const bal = 1500;
    const calc = Math.round(bal * monthlyRateOfAnnual(0.06) * 1e4) / 1e4;
    expect(calc).toBeCloseTo(7.3013, 4);
  });
});

describe("computeMortgagePaymentAnalytics", () => {
  it("fills cuota 27 analytics, the two rate figures at the loan's own rate", () => {
    const prior = cuota26Row();
    const row = cuota27Row();
    const ledger = [cuota15Row(), prior, row];
    const a = computeMortgagePaymentAnalytics(row, prior, ledger, meta);

    expect(a.pct_dividendo).toBe(formatSheetPercent(4.8));
    expect(a.mm_pct).toBe(formatSheetPercent(2.5));
    expect(a.yy_pct).toBe(formatSheetPercent(5.1));
    expect(a.tasa_plus).toBeCloseTo(11.13, 2);
    expect(a.pct_credito_uf).toBe(formatSheetPercent(47.9));
    expect(a.pct_de_total).toBe(formatSheetPercent(49.1));
    expect(a.interes_calculado_uf).toBeCloseTo(7.3013, 4);
    expect(a.delta_credito_amort_clp).toBe(1_083_000);
    expect(a.interes_oculto_clp).toBe(1_500_000);
    expect(a.interes_real_clp).toBe(1_828_000);
    expect(a.interes_oculto_b_clp).toBe(-1_500_000);
    const amortInt = Number(a.amort_interes_text?.replace(",", ".") ?? "0");
    expect(amortInt).toBeCloseTo(7.875, 4);
  });

  it("leaves the two rate figures out of a loan with no rate on file, and nothing else", () => {
    const prior = cuota26Row();
    const row = cuota27Row();
    const at = (annual_rate: number | null) => computeMortgagePaymentAnalytics(row, prior, [cuota15Row(), prior, row], { ...meta, annual_rate });
    expect(at(null)).toEqual({ ...at(0.06), tasa_plus: null, interes_calculado_uf: null });
  });

  it("balance before payment matches ledger roll-forward", () => {
    const row = cuota27Row();
    expect(balanceUfBeforePayment(row)).toBeCloseTo(1500, 4);
  });
});

describe("mortgageAnalyticsMetaFromLedger", () => {
  it("reads pie row", () => {
    const pie: DeptoMortgageSheetRow = {
      ...cuota27Row(),
      cuota: "pie",
      credito_restante_uf: 3000,
      restante_clp: 120_000_000,
    };
    const m = mortgageAnalyticsMetaFromLedger([pie], { annual_rate: 0.06, charged_outside_balance: 0 });
    expect(m.hipoteca_tras_pie_uf).toBe(3000);
    expect(m.pie_restante_clp).toBe(120_000_000);
  });
});
