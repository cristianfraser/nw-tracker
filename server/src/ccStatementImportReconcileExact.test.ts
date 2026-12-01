import { describe, expect, it } from "vitest";
import { reconcileBillingMonthMovements, type CcReconcileRow, type CcReconcileHeader } from "./ccStatementImportReconcile.js";

/**
 * Every reconcile identity holds to the statement currency's coin — a peso, a cent — never within a
 * band: one coin off fails each check the old bands let through (the issuer's 2,5 % on «Monto Total
 * Facturado», 3 % on the printed compras, 0,02 on the international identities).
 */

let rowSeq = 0;
function row(currency: string, amount: number): CcReconcileRow {
  rowSeq += 1;
  const home = currency === "clp"; // convention-ok: the national statement layout is in pesos; this fixture builds both layouts
  return {
    currency,
    installment_flag: false,
    merchant: `VITEST SHOP ${rowSeq}`,
    amount_clp: home ? amount : 0,
    amount_usd: home ? 0 : amount,
    valor_cuota_mensual_clp: 0,
    valor_cuota_mensual_usd: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    parser_layout: "compact",
    dedupe_key: `vitest-exact-${rowSeq}`,
    row_id: `vitest-exact-${rowSeq}`,
    transaction_date: "01/05/2036",
    posting_date: null,
  };
}

const check = (rows: CcReconcileRow[], header: Partial<CcReconcileHeader>, code: string) =>
  reconcileBillingMonthMovements("2036-05", rows, { monto_facturado: null, compras_cargos: null, source_pdf: "vitest-exact.pdf", ...header }).checks.find(
    (c) => c.code === code
  );

describe("reconcile identities are exact to the coin", () => {
  const pesos = () => [row("clp", 60_000), row("clp", 40_000)];

  it("pesos, TOTAL OPERACIONES: the parsed lines equal it to the peso", () => {
    expect(check(pesos(), { pdf_total_operaciones: 100_000 }, "operaciones_lines")?.ok).toBe(true);
    expect(check(pesos(), { pdf_total_operaciones: 100_001 }, "operaciones_lines")).toMatchObject({ ok: false, delta: -1 });
  });

  it("pesos, Santander «Monto Total Facturado»: a peso off fails (was inside the 2,5 % band)", () => {
    expect(check(pesos(), { monto_facturado: 100_000 }, "monto_facturado")?.ok).toBe(true);
    expect(check(pesos(), { monto_facturado: 100_001 }, "monto_facturado")).toMatchObject({ ok: false, delta: -1 });
  });

  it("pesos, printed compras: a peso off fails (was inside the 3 % band)", () => {
    expect(check(pesos(), { compras_cargos: 100_000 }, "header_compras_vs_operaciones")?.ok).toBe(true);
    expect(check(pesos(), { compras_cargos: 100_001 }, "header_compras_vs_operaciones")).toMatchObject({ ok: false, delta: 1 });
  });

  for (const currency of ["usd", "eur"]) {
    const lines = () => [row(currency, 30.25), row(currency, 19.75)];

    it(`${currency.toUpperCase()}: the printed compras to the cent`, () => {
      expect(check(lines(), { compras_cargos: 50 }, "header_compras_vs_operaciones")?.ok).toBe(true);
      expect(check(lines(), { compras_cargos: 50.01 }, "header_compras_vs_operaciones")?.ok).toBe(false);
    });

    it(`${currency.toUpperCase()}: saldo + abono + compras = deuda to the cent (was inside 0,02)`, () => {
      const balance = { saldo_anterior: 10, abono: -10, compras_cargos: 50 };
      expect(check(lines(), { ...balance, deuda_total: 50 }, "usd_balance")?.ok).toBe(true);
      expect(check(lines(), { ...balance, deuda_total: 50.01 }, "usd_balance")?.ok).toBe(false);
    });

    it(`${currency.toUpperCase()}: with no compras printed, the monto reads the lines to the cent`, () => {
      expect(check(lines(), { monto_facturado: 50 }, "monto_facturado")?.ok).toBe(true);
      expect(check(lines(), { monto_facturado: 50.01 }, "monto_facturado")?.ok).toBe(false);
    });
  }
});
