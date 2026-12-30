import { describe, expect, it } from "vitest";
import { cardStatementLayout, readCaseFile, statementLayoutFamily, type CardStatementLayoutFamily } from "nw-tracker-contracts";
import { statementChainLinesSum, sumParsedSections, type CcReconcileRow, type CcReconcileHeader } from "./ccStatementImportReconcile.js";
import { reconcileRows } from "./test/reconcileRows.js";

/**
 * Every reconcile identity holds to the statement currency's coin — a peso, a cent — never within a
 * band: one coin off fails each check the old bands let through (the issuer's 2,5 % on «Monto Total
 * Facturado», 3 % on the printed compras, 0,02 on the international identities).
 */

let rowSeq = 0;
function row(currency: string, amount: number, family: CardStatementLayoutFamily): CcReconcileRow {
  rowSeq += 1;
  return {
    currency,
    family,
    installment_flag: false,
    merchant: `VITEST SHOP ${rowSeq}`,
    amount,
    cuota_amount: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    parser_layout: family === "national" ? "compact" : "international_usd",
    dedupe_key: `vitest-exact-${rowSeq}`,
    row_id: `vitest-exact-${rowSeq}`,
    transaction_date: "01/05/2036",
    posting_date: null,
  };
}

const check = (rows: CcReconcileRow[], header: Partial<CcReconcileHeader>, code: string) =>
  reconcileRows("2036-05", rows, { monto_facturado: null, compras_cargos: null, source_pdf: "vitest-exact.pdf", ...header }).checks.find(
    (c) => c.code === code
  );

describe("reconcile identities are exact to the coin", () => {
  const pesos = () => [row("clp", 60_000, "national"), row("clp", 40_000, "national")];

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
    const lines = () => [row(currency, 30.25, "international"), row(currency, 19.75, "international")];

    it(`${currency.toUpperCase()}: the printed compras to the cent`, () => {
      expect(check(lines(), { compras_cargos: 50 }, "header_compras_vs_operaciones")?.ok).toBe(true);
      expect(check(lines(), { compras_cargos: 50.01 }, "header_compras_vs_operaciones")?.ok).toBe(false);
    });

    it(`${currency.toUpperCase()}: saldo + abono + compras = deuda to the cent (was inside 0,02)`, () => {
      const balance = { saldo_anterior: 10, abono: -10, compras_cargos: 50 };
      expect(check(lines(), { ...balance, deuda_total: 50 }, "balance_identity")?.ok).toBe(true);
      expect(check(lines(), { ...balance, deuda_total: 50.01 }, "balance_identity")?.ok).toBe(false);
    });

    it(`${currency.toUpperCase()}: with no compras printed, the monto reads the lines to the cent`, () => {
      expect(check(lines(), { monto_facturado: 50 }, "monto_facturado")?.ok).toBe(true);
      expect(check(lines(), { monto_facturado: 50.01 }, "monto_facturado")?.ok).toBe(false);
    });
  }
});

describe("a period that only pays the balance off prints a debt of zero", () => {
  const zeros: Partial<CcReconcileHeader> = { saldo_anterior: 55.06, deuda_total: 0 };
  const read = (rows: CcReconcileRow[], header: Partial<CcReconcileHeader>) =>
    reconcileRows("2036-05", rows, { monto_facturado: null, compras_cargos: null, source_pdf: "vitest-exact.pdf", ...header });

  it("is verified by that printed total when the opening balance plus the lines is exactly zero", () => {
    const paid = read([row("usd", -55.06, "international")], zeros);
    expect(paid).toMatchObject({ ok: true, skipped: false, unverified_reason: null, verified_by: "printed_total" });
    expect(paid.checks.map((c) => c.code)).toEqual(["zero_debt_lines"]);
  });

  it("stays unverified, never refused, on any other figures", () => {
    const cases: [number, CardStatementLayoutFamily, Partial<CcReconcileHeader>][] = [
      [-55.05, "international", zeros],
      [-55.06, "international", { ...zeros, deuda_total: null }],
      [-55.06, "international", { ...zeros, saldo_anterior: null }],
      [-55.06, "national", zeros],
    ];
    for (const [amount, family, header] of cases) {
      expect(read([row("usd", amount, family)], header)).toMatchObject({ ok: true, unverified_reason: "the reading found no printed total", verified_by: null });
    }
  });
});

/**
 * One reconcile for every statement: the rule set is the document's family, and a cuota line
 * counts by one rule in both — a billed cuota (1/N or later) is an operaciones charge, a 00/N row
 * is not (docs/history/card-statement-streams-plan.md E).
 */
describe("cuota lines count by one rule in both families", () => {
  const cuota = (currency: string, family: CardStatementLayoutFamily, amount: number, cuotaAmount: number, number: number): CcReconcileRow => ({
    ...row(currency, amount, family),
    installment_flag: true,
    cuota_amount: cuotaAmount,
    nro_cuota_current: number,
    nro_cuota_total: 6,
  });
  // A purchase, a billed cuota (2/6) and a plan bought in the period (00/6): operaciones 30,25 + 10.
  const international = (billed = 10) => [
    row("usd", 30.25, "international"),
    cuota("usd", "international", 60, billed, 2),
    cuota("usd", "international", 90, 15, 0),
  ];

  it("sums them alike: the billed cuota is an operaciones charge, the 00/N row only a cuota", () => {
    for (const family of ["national", "international"] as const) {
      const rows = [row("usd", 30.25, family), cuota("usd", family, 60, 10, 2), cuota("usd", family, 90, 15, 0)];
      expect(sumParsedSections(rows, "usd", family)).toMatchObject({ parsed_operaciones: 40.25, parsed_cuotas: 25 });
    }
  });

  it("an international statement with a billed cuota and printed totals reconciles; a cuota one cent off fails", () => {
    const header = { compras_cargos: 40.25, saldo_anterior: 10, abono: -10, deuda_total: 40.25, monto_facturado: 40.25 };
    const statement = { source_pdf: "vitest-exact.pdf", ...header };
    const result = reconcileRows("2036-05", international(), statement);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.code).sort()).toEqual(["balance_identity", "header_compras_vs_operaciones", "monto_facturado"]);
    const off = reconcileRows("2036-05", international(10.01), statement);
    expect(off.ok).toBe(false);
    const offCheck = off.checks.find((c) => c.code === "header_compras_vs_operaciones")!;
    expect(offCheck.ok).toBe(false);
    expect(offCheck.delta).toBeCloseTo(-0.01, 9);
  });

  it("a 00/N row on an international statement bills nothing yet", () => {
    const rows = [row("usd", 30.25, "international"), cuota("usd", "international", 90, 15, 0)];
    expect(check(rows, { compras_cargos: 30.25 }, "header_compras_vs_operaciones")?.ok).toBe(true);
  });

  it("a national-layout statement in another currency runs the national identities, to its coin", () => {
    const rows = () => [row("eur", 60.25, "national"), row("eur", 40.25, "national"), cuota("eur", "national", 30, 5, 1)];
    expect(check(rows(), { pdf_total_operaciones: 105.5 }, "operaciones_lines")?.ok).toBe(true);
    const off = check(rows(), { pdf_total_operaciones: 105.51 }, "operaciones_lines")!;
    expect(off.ok).toBe(false);
    expect(off.delta).toBeCloseTo(-0.01, 9);
    // A national document's DEUDA TOTAL holds its installment debt: no balance identity is read.
    expect(check(rows(), { pdf_total_operaciones: 105.5, saldo_anterior: 1, abono: -1, compras_cargos: 105.5, deuda_total: 999 }, "balance_identity")).toBeUndefined();
  });
});

type SectionSumCase = {
  name: string;
  currency: string;
  rows: { merchant: string; amount: number; cuota_amount?: number; cuota?: [number, number]; parser_layout: string }[];
  sums: Pick<ReturnType<typeof sumParsedSections>, "parsed_operaciones" | "parsed_cuotas" | "parsed_cargos_abonos" | "parsed_traspaso_nacional">;
  /** What the lines bill, signed (`statementChainLinesSum`). */
  chain_lines: number;
};

/** The same table is asserted by `ingest/python/cc_statement_reconcile_test.py` (`sum_parsed_sections`). */
describe("sumParsedSections (shared case table)", () => {
  it.each(readCaseFile<SectionSumCase[]>("ccParsedSectionSumCases.json"))("$name", (c) => {
    const rows = c.rows.map((r, i): CcReconcileRow => ({
      ...row(c.currency, r.amount, statementLayoutFamily(cardStatementLayout(r.parser_layout))),
      merchant: r.merchant,
      parser_layout: r.parser_layout,
      row_id: `case-${i}`,
      installment_flag: r.cuota != null,
      cuota_amount: r.cuota_amount ?? 0,
      nro_cuota_current: r.cuota?.[0] ?? null,
      nro_cuota_total: r.cuota?.[1] ?? null,
    }));
    expect(sumParsedSections(rows, c.currency, rows[0]!.family)).toMatchObject(c.sums);
    expect(statementChainLinesSum(rows, c.currency, rows[0]!.family)).toBe(c.chain_lines);
  });
});
