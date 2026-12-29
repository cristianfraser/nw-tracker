import { afterEach, describe, expect, it } from "vitest";
import { employmentPayslipsKind, PAYSLIP_DESCUENTO_KINDS, PAYSLIP_HABER_KINDS, type ClPayslip } from "nw-tracker-contracts";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { db } from "./db.js";
import { buildFlowsExpensesPayload } from "./flowsExpenses.js";
import { buildPayrollBreakdown } from "./payrollBreakdown.js";
import { loadPayslipExpenseLineDrafts, loadPayslipSavingsLines } from "./payslipExpenseLines.js";
import { applyEmploymentPayslips } from "./payslipsApply.js";

const DOC = "vitest-payslip-expenses/2099-02.pdf";

const PAYSLIP: ClPayslip = {
  jurisdiction: "cl",
  pay_period: "monthly",
  document: DOC,
  period_month: "2099-02",
  employer: { name: "VITEST EMPLEADOR SPA", rut: null },
  pay_period_label: null,
  kind: "salary",
  pension_fund: "habitat",
  earnings: { base_salary: 1_000_000, meal_allowance: null, transport_allowance: null, bonus: null, taxable_total: 1_000_000, non_taxable_total: 0, total: 1_000_000 },
  deductions: { pension: 104_600, health: 80_000, income_tax: 10_000, unemployment_insurance: 6_000, voluntary_pension: 50_000, other: 20_000, total: 270_600 },
  net_pay: 729_400,
  lines: [
    { position: 0, side: "haber", section: "imponible", label: "Sueldo Base", amount: 1_000_000 },
    { position: 1, side: "descuento", section: null, label: "Descuento AFP", amount: 104_600 },
    { position: 2, side: "descuento", section: null, label: "Cotizacion Salud", amount: 70_000 },
    { position: 3, side: "descuento", section: null, label: "Cotizacion Adicional Isapre", amount: 10_000 },
    { position: 4, side: "descuento", section: null, label: "Seguro de Desempleo", amount: 6_000 },
    { position: 5, side: "descuento", section: null, label: "Impuesto Unico", amount: 10_000 },
    { position: 6, side: "descuento", section: null, label: "APV 2", amount: 50_000 },
    { position: 7, side: "descuento", section: null, label: "Anticipo Aguinaldo", amount: 20_000 },
  ],
  indices: { uf: null, utm: null, pension_cap_uf: null, unemployment_cap_uf: null },
};

describe("payslip deductions as expense lines", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf LIKE 'vitest-payslip-expenses/%'`).run();
  });

  it("health, the AFP commission and the tax are gastos in the payslip's month; savings and advances are not", () => {
    applyEmploymentPayslips(employmentPayslipsKind.payload.parse({ parser_version: "vitest", payslips: [PAYSLIP] }));
    const lines = loadPayslipExpenseLineDrafts().filter((l) => l.expense_month === "2099-02");
    expect(lines.map((l) => [l.category_slug, l.amount_clp, (l.merchant ?? "").split(" · ")[0]])).toEqual([
      ["pension_fees", 4_600, "Comisión AFP"],
      ["healthcare", 70_000, "Cotizacion Salud"],
      ["healthcare", 10_000, "Cotizacion Adicional Isapre"],
      ["taxes", 10_000, "Impuesto Unico"],
    ]);
    expect(lines.every((l) => l.source === "payslip" && l.occurred_on === "2099-02-28" && l.category_unique)).toBe(true);
    const inPayload = buildFlowsExpensesPayload().lines.filter((l) => l.source === "payslip" && l.expense_month === "2099-02");
    expect(inPayload.map((l) => [l.purchase_key.startsWith("payslip:"), l.origin_label])).toEqual(
      Array(4).fill([true, "Liquidación"])
    );
    expect(() =>
      assignFlowExpenseLineCategory({ lineId: inPayload[0]!.statement_line_id, source: "payslip", unique: true, categorySlug: "food" })
    ).toThrow(/fixed category/);
  });

  it("an AFP commission printed on a line of its own is the whole commission, and the two lines save the 10 %", () => {
    const [salary, afp, ...rest] = PAYSLIP.lines as [ClPayslip["lines"][number], ClPayslip["lines"][number], ...ClPayslip["lines"]];
    const lines = [salary, { ...afp, amount: 100_000 }, { ...afp, label: "Comisión AFP", amount: 4_600 }, ...rest].map((l, position) => ({ ...l, position }));
    applyEmploymentPayslips(employmentPayslipsKind.payload.parse({ parser_version: "vitest", payslips: [{ ...PAYSLIP, lines }] }));
    const fees = loadPayslipExpenseLineDrafts().filter((l) => l.expense_month === "2099-02" && l.category_slug === "pension_fees");
    expect(fees.map((l) => l.amount_clp)).toEqual([4_600]);
    const saved = loadPayslipSavingsLines().filter((l) => l.expense_month === "2099-02" && l.destination === "payroll_account");
    expect(saved.map((l) => l.position)).toEqual([1, 5]);
  });

  it("every kind a payslip's line can be has its place in the breakdown", () => {
    const haberes = PAYSLIP_HABER_KINDS.map((kind, i) => ({ side: "haber" as const, section: null, label: `h${i}`, amount: 1_000_000, kind }));
    const descuentos = PAYSLIP_DESCUENTO_KINDS.map((kind, i) => ({ side: "descuento" as const, section: null, label: `d${i}`, amount: 1_000, kind }));
    const gross = haberes.length * 1_000_000;
    const taken = descuentos.length * 1_000;
    applyEmploymentPayslips(
      employmentPayslipsKind.payload.parse({
        parser_version: "vitest",
        payslips: [{ ...PAYSLIP, net_pay: gross - taken, earnings: { ...PAYSLIP.earnings, total: gross }, deductions: { ...PAYSLIP.deductions, total: taken }, lines: [...haberes, ...descuentos].map((l, position) => ({ ...l, position })) }],
      })
    );
    const { values } = buildPayrollBreakdown().payslips.find((p) => p.period_month === "2099-02")!;
    expect(values).toMatchObject({ gross, deductions: taken, net: gross - taken, other_withheld: 2_000 });
    expect(loadPayslipExpenseLineDrafts().some((l) => l.expense_month === "2099-02" && /^d(10|11) /.test(l.merchant ?? ""))).toBe(false);
  });
});
