import { afterEach, describe, expect, it } from "vitest";
import { rolledBack } from "./ingestReceiver.js";
import { employmentPayslipsKind, type ClPayslip } from "nw-tracker-contracts";
import { db } from "./db.js";
import { wholeYearWindow } from "./dateWindow.js";
import { chileanPayslipFacts } from "./taxFacts/salaries.js";
import { monthTaxablePay } from "./f22/salary.js";
import { loadPayslipExpenseLineDrafts } from "./payslipExpenseLines.js";
import { buildPayrollBreakdown } from "./payrollBreakdown.js";
import { buildPayslipChecks } from "./payslipChecks.js";
import { PAYSLIP_LINES_SQL } from "./payslipLines.js";
import { applyEmploymentPayslips } from "./payslipsApply.js";
import { accountIdsUnderCheckingAccounts } from "./movementBalanceCashAccounts.js";
import { dailyListingFacts } from "./movementListingFacts.js";
import { partialMovementNote } from "./checkingPartialMovementsImport.js";
import { deleteMovements, insertBankPesoMovement } from "./movementWrites.js";

const DOC = "vitest-payslips/2099-01.pdf";

const LINES: ClPayslip["lines"] = [
  { position: 0, side: "haber", section: "imponible", label: "Sueldo Base", amount: 1_000_000 },
  { position: 1, side: "haber", section: "no_imponible", label: "Colación", amount: 50_000 },
  { position: 2, side: "haber", section: "no_imponible", label: "Movilización", amount: 40_000 },
  { position: 3, side: "descuento", section: "legal", label: "AFP", amount: 110_000 },
  { position: 4, side: "descuento", section: "legal", label: "Isapre 7%", amount: 70_000 },
  { position: 5, side: "descuento", section: "legal", label: "Impuesto Unico", amount: 10_000 },
  { position: 6, side: "descuento", section: "legal", label: "Seguro de cesantía", amount: 6_000 },
  { position: 7, side: "descuento", section: "other", label: "Anticipo de sueldo", amount: 83 },
];

function lines() {
  return db
    .prepare(
      `SELECT l.position, l.side, l.section, l.label, l.amount FROM ${PAYSLIP_LINES_SQL} l
         JOIN payroll_work_earnings p ON p.id = l.payslip_id WHERE p.source_pdf = ? ORDER BY l.position`
    )
    .all(DOC);
}

function payslip(over: Partial<ClPayslip> = {}): ClPayslip {
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    document: DOC,
    period_month: "2099-01",
    employer: { name: "VITEST EMPLEADOR SPA", rut: "11.111.111-1" },
    pay_period_label: "Enero 2099",
    kind: "salary",
    pension_fund: "habitat",
    earnings: { base_salary: 1_000_000, meal_allowance: 50_000, transport_allowance: 40_000, bonus: null, taxable_total: 1_000_000, non_taxable_total: 90_000, total: 1_090_000 },
    deductions: { pension: 110_000, health: 70_000, income_tax: 10_000, unemployment_insurance: 6_000, voluntary_pension: 0, other: 83, total: 196_083 },
    // No deposit in the test DB pays this amount on any day.
    net_pay: 893_917,
    lines: LINES,
    indices: { uf: 40_000.12, utm: 70_000, pension_cap_uf: 87.8, unemployment_cap_uf: 131.8 },
    ...over,
  };
}

function apply(p: ClPayslip, write = true) {
  const send = () => applyEmploymentPayslips(employmentPayslipsKind.payload.parse({ parser_version: "vitest", payslips: [p] }));
  return write ? send() : rolledBack(send);
}

function stored() {
  return db.prepare(`SELECT * FROM payroll_work_earnings WHERE source_pdf = ?`).get(DOC) as Record<string, unknown> | undefined;
}

function writeRows(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = ?`).get(table) as { n: number }).n;
}

describe("employment.payslips apply", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf LIKE 'vitest-payslips/%'`).run();
  });

  it("stores a payslip under its document, and reports one no deposit pays", () => {
    const d = apply(payslip());
    expect(d).toMatchObject({ payslips: 1, linked: 0, links: [], ambiguous: [] });
    expect(d.unmatched).toEqual([{ document: DOC, net_pay: 893_917, period_month: "2099-01" }]);
    expect(stored()).toMatchObject({
      employer_name: "VITEST EMPLEADOR SPA",
      colacion_clp: 50_000,
      movilizacion_clp: 40_000,
      desc_cesantia_clp: 6_000,
      total_descuentos_clp: 196_083,
      liquido_minor: 893_917,
      liquido_currency: "clp",
      uf_mes: 40_000.12,
      tope_cesantia_uf: 131.8,
      parse_version: "vitest",
      movement_id: null,
      link_source: null,
    });
    expect(lines()).toEqual(LINES);
  });

  it("a dry run lists what would change and writes nothing", () => {
    expect(apply(payslip(), false).changes).toEqual([`new ${DOC}`]);
    expect(stored()).toBeUndefined();
    apply(payslip());
    const changed = LINES.map((l) => (l.position === 7 ? { ...l, amount: 82 } : l));
    const d = apply(payslip({ net_pay: 893_918, deductions: { ...payslip().deductions, other: 82, total: 196_082 }, lines: changed }), false);
    expect(d.changes).toEqual([
      `change ${DOC}: desc_other_clp 83 → 82; total_descuentos_clp 196083 → 196082; liquido 893917 → 893918`,
      `lines ${DOC}: differ → 8 line(s)`,
    ]);
    expect(stored()).toMatchObject({ liquido_minor: 893_917, desc_other_clp: 83 });
    expect(lines()).toEqual(LINES);
  });

  it("a re-import replaces the stored lines", () => {
    apply(payslip());
    const relabelled = LINES.map((l) => (l.position === 7 ? { ...l, label: "Anticipo Aguinaldo" } : l));
    apply(payslip({ lines: relabelled }));
    expect(lines()).toEqual(relabelled);
  });

  it("a re-import updates the printed fields and keeps a hand-made pairing and its earning type", () => {
    apply(payslip());
    const movementId = (db.prepare(`SELECT id FROM movements ORDER BY id LIMIT 1`).get() as { id: number }).id;
    db.prepare(`UPDATE payroll_work_earnings SET movement_id = ?, link_source = 'manual', earning_type = 'severance' WHERE source_pdf = ?`).run(movementId, DOC);
    const d = apply(payslip({ pay_period_label: "Enero de 2099" }));
    expect(d).toMatchObject({ linked: 1, unmatched: [] });
    expect(stored()).toMatchObject({ pay_period_label: "Enero de 2099", movement_id: movementId, link_source: "manual", earning_type: "severance" });
  });

  it("stores each line's kind, and a label no rule covers leaves its payslip as it was", () => {
    apply(payslip());
    const kinds = db
      .prepare(`SELECT l.kind FROM payslip_lines l JOIN payroll_work_earnings p ON p.id = l.payslip_id WHERE p.source_pdf = ? ORDER BY l.position`)
      .all(DOC)
      .map((r) => (r as { kind: string }).kind);
    expect(kinds).toEqual(["base_salary", "allowance", "allowance", "pension", "health", "income_tax", "unemployment", "advance"]);
    const unknown = LINES.map((l) => (l.position === 7 ? { ...l, label: "Concepto 417" } : l));
    expect(apply(payslip({ pay_period_label: "Otro", lines: unknown }))).toMatchObject({
      payslips: 0,
      refused: [{ document: DOC, reason: expect.stringMatching(/no cl kind for the descuento «Concepto 417»/) as string }],
    });
    expect(stored()).toMatchObject({ pay_period_label: "Enero 2099" });
    expect(lines()).toEqual(LINES);
  });

  it("an unchanged re-import adds no change-log rows; a changed amount, line or pairing does", () => {
    const tables = ["payroll_work_earnings", "payslip_lines"];
    apply(payslip());
    let before = tables.map(writeRows);
    apply(payslip());
    expect(tables.map(writeRows)).toEqual(before);
    // One line's amount and the printed total change: the row and the lines are written.
    const changed = LINES.map((l) => (l.position === 7 ? { ...l, amount: 82 } : l));
    apply(payslip({ deductions: { ...payslip().deductions, other: 82, total: 196_082 }, net_pay: 893_918, lines: changed }));
    const after = tables.map(writeRows);
    expect(after[0]).toBeGreaterThan(before[0]!);
    expect(after[1]).toBeGreaterThan(before[1]!);
    expect(lines()).toEqual(changed);
    // Only one line differs and nothing else: the row stays, the lines are written.
    before = after;
    const relabelled = changed.map((l) => (l.position === 7 ? { ...l, label: "Anticipo Aguinaldo" } : l));
    apply(payslip({ deductions: { ...payslip().deductions, other: 82, total: 196_082 }, net_pay: 893_918, lines: relabelled }));
    expect(writeRows("payroll_work_earnings")).toBe(before[0]);
    expect(writeRows("payslip_lines")).toBeGreaterThan(before[1]!);
  });

  it("an unchanged re-import of a paired payslip keeps the pairing and writes nothing", () => {
    apply(payslip());
    const movementId = (db.prepare(`SELECT id FROM movements ORDER BY id LIMIT 1`).get() as { id: number }).id;
    db.prepare(`UPDATE payroll_work_earnings SET movement_id = ?, link_source = 'manual' WHERE source_pdf = ?`).run(movementId, DOC);
    const before = writeRows("payroll_work_earnings");
    expect(apply(payslip())).toMatchObject({ linked: 1 });
    expect(writeRows("payroll_work_earnings")).toBe(before);
    expect(stored()).toMatchObject({ movement_id: movementId, link_source: "manual" });
  });

  it("a payslip marked by hand with no deposit takes the deposit that pays it, and keeps it", () => {
    const doc = "vitest-payslips/2020-03-manual-empty.pdf";
    const net = payslip().net_pay;
    const listing = { occurred_on: "2020-03-31", amount_clp: net, description: "VITEST EMPLEADOR SPA REMUNERACION", document_no: "" };
    const creditId = insertBankPesoMovement({
      accountId: accountIdsUnderCheckingAccounts()[0]!,
      amount: net,
      occurredOn: listing.occurred_on,
      note: partialMovementNote(listing),
      flowKind: null,
      listed: dailyListingFacts(listing),
    });
    const p = payslip({ document: doc, period_month: "2020-03", pay_period_label: "Marzo 2020" });
    try {
      apply(p);
      db.prepare(`UPDATE payroll_work_earnings SET movement_id = NULL, link_source = 'manual' WHERE source_pdf = ?`).run(doc);
      expect(apply(p)).toMatchObject({ linked: 1, links: [{ document: doc, movement_id: creditId }] });
      const row = () => db.prepare(`SELECT movement_id, link_source FROM payroll_work_earnings WHERE source_pdf = ?`).get(doc);
      expect(row()).toEqual({ movement_id: creditId, link_source: "auto" });
      const before = writeRows("payroll_work_earnings");
      apply(p);
      expect(writeRows("payroll_work_earnings")).toBe(before);
      expect(row()).toEqual({ movement_id: creditId, link_source: "auto" });
      // Another payslip of that pay sent without this one (not read this time): the deposit stays its own.
      expect(apply(payslip({ document: DOC, period_month: "2020-03", pay_period_label: "Marzo 2020", employer: { name: "VITEST EMPLEADOR SPA", rut: null } }))).toMatchObject({ linked: 0, unmatched: [{ document: DOC }] });
      expect(row()).toEqual({ movement_id: creditId, link_source: "auto" });
    } finally {
      db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf = ?`).run(doc);
      deleteMovements([creditId]);
    }
  });

  it("keeps what a person said a line is, how the payslip entered and which totals its lines gave", () => {
    const said = LINES.map((l) => (l.position === 7 ? { ...l, label: "Concepto 417", kind: "other_deduction" as const } : l));
    expect(apply(payslip({ lines: said, entry: "typed", computed_totals: ["total_earnings", "taxable_base"], health_provider: "fonasa" })).refused).toEqual([]);
    expect(stored()).toMatchObject({ entry: "typed", computed_totals: "taxable_base,total_earnings", health_provider: "fonasa" });
    expect(db.prepare(`SELECT kind FROM payslip_lines WHERE payslip_id = ? AND position = 7`).pluck().get(stored()!.id)).toBe("other_deduction");
  });

  it("one of any employer, its totals summed and a line told by a person, is read whole by the breakdown, the expenses, the checks and the tax return", () => {
    const lines: ClPayslip["lines"] = [
      { position: 0, side: "haber", section: null, label: "Sueldo del mes", amount: 1_000_000, kind: "base_salary" },
      { position: 1, side: "haber", section: null, label: "Concepto 12", amount: 200_000, kind: "other_taxable" },
      { position: 2, side: "haber", section: null, label: "Concepto 90", amount: 60_000, kind: "other_non_taxable" },
      { position: 3, side: "descuento", section: null, label: "AFP Habitat 11,27%", amount: 135_240, kind: "pension" },
      { position: 4, side: "descuento", section: null, label: "Fonasa", amount: 84_000, kind: "health" },
      { position: 5, side: "descuento", section: null, label: "Seguro de Cesantía", amount: 7_200 },
      { position: 6, side: "descuento", section: null, label: "Concepto 417", amount: 25_000, kind: "other_deduction" },
    ];
    const answer = apply(
      payslip({
        lines,
        entry: "confirmed",
        computed_totals: ["taxable_base", "non_taxable_total", "total_earnings", "total_deductions"],
        earnings: { base_salary: 1_000_000, meal_allowance: null, transport_allowance: null, bonus: null, taxable_total: 1_200_000, non_taxable_total: 60_000, total: 1_260_000 },
        deductions: { pension: 135_240, health: 84_000, income_tax: 0, unemployment_insurance: 7_200, voluntary_pension: 0, other: 25_000, total: 251_440 },
        net_pay: 1_008_560,
        indices: { uf: null, utm: null, pension_cap_uf: null, unemployment_cap_uf: null },
      })
    );
    expect(answer.refused).toEqual([]);
    const { id } = stored() as { id: number };
    expect(buildPayrollBreakdown().payslips.find((p) => p.period_month === "2099-01")!.values).toMatchObject({
      gross: 1_260_000, gross_taxable: 1_200_000, gross_non_taxable: 60_000, pension: 120_000, pension_commission: 15_240,
      health: 84_000, unemployment: 7_200, income_tax: 0, other_withheld: 25_000, deductions: 251_440, net: 1_008_560,
    });
    const spent = loadPayslipExpenseLineDrafts().filter((l) => l.expense_month === "2099-01");
    expect(spent.map((l) => [l.category_slug, l.amount_clp])).toEqual([["pension_fees", 15_240], ["healthcare", 84_000]]);
    // No parameters are published for its month: it waits, and stops nothing.
    expect(buildPayslipChecks().find((c) => c.payslip_id === id)).toMatchObject({ pending: true });
    const [fact] = chileanPayslipFacts(wholeYearWindow(2099)).filter((f) => f.payslipId === id);
    expect(fact).toMatchObject({ totalHaberesClp: 1_260_000, totalImponibleClp: 1_200_000, totalNoImponibleClp: 60_000 });
    expect(monthTaxablePay(stored() as never)).toBe(1_200_000 - 135_240 - 84_000 - 7_200);
  });

  it("a kind of the other side is refused by the contract", () => {
    const wrong = LINES.map((l) => (l.position === 7 ? { ...l, kind: "allowance" as const } : l));
    expect(() => apply(payslip({ lines: wrong }))).toThrow(/other side/);
  });

  it("refuses what its readers would stop at, alone", () => {
    const reasonOf = (over: Partial<ClPayslip>) => apply(payslip(over)).refused.map((r) => r.reason);
    expect(reasonOf({ pension_fund: null })).toEqual(["it has an AFP line and names no AFP"]);
    expect(reasonOf({ earnings: { ...payslip().earnings, taxable_total: null } })).toEqual(["it has an AFP line and no taxable base to split it with"]);
    expect(stored()).toBeUndefined();
  });

  it("a new one read by its columns whose tax the month does not give waits for the person; one on file or taken before does not", () => {
    db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES ('2099-01-01', 70000)`).run();
    try {
      expect(apply(payslip({ entry: "read", first_reading: true })).refused).toMatchObject([{ document: DOC, doubts: [{ code: "income_tax" }] }]);
      expect(stored()).toBeUndefined();
      expect(apply(payslip({ entry: "confirmed" })).refused).toEqual([]);
      expect(apply(payslip({ entry: "read", first_reading: true })).refused).toEqual([]);
      db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf = ?`).run(DOC);
      // A database rebuilt from what is on file.
      expect(apply(payslip({ entry: "read" })).refused).toEqual([]);
    } finally {
      db.prepare(`DELETE FROM utm_daily WHERE date = '2099-01-01'`).run();
    }
  });

  it("the same payslip under another document is not booked twice, and another one of the month is", () => {
    apply(payslip());
    const other = "vitest-payslips/2099-01-otro.pdf";
    expect(apply(payslip({ document: other })).refused).toEqual([{ document: other, reason: `the same payslip is on file as ${DOC}` }]);
    expect(apply(payslip({ document: other, employer: { name: "VITEST OTRO SPA", rut: "22.222.222-2" } })).refused).toEqual([]);
  });

  it("the payload refuses a document sent twice", () => {
    expect(() =>
      employmentPayslipsKind.payload.parse({ parser_version: "v", payslips: [payslip(), payslip()] })
    ).toThrow(/appears twice/);
  });
});
