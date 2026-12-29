import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { payslipConfirmSchema, type PayslipPageDraft } from "nw-tracker-contracts/payslipUpload";
import { setDecimalSeparatorForFormatting } from "./format";
import { emptyPayslipForm, newPayslipLine, payslipFormOfDraft, payslipFormToBody, payslipSums, withLineKind } from "./payslipForm";

const t = (key: string) => key;
/** Invented. */
const draft = (over: Partial<PayslipPageDraft["form"]> = {}): Pick<PayslipPageDraft, "form"> => ({
  form: {
    period_month: "2031-03", employer_name: "Taller Inventado", employer_rut: "76.543.210-3", kind: "salary", pension_fund: "habitat", health_provider: "fonasa",
    taxable_base: 1_000_000, total_earnings: 1_050_000, total_deductions: 180_000, net_pay: 870_000,
    lines: [
      { side: "haber", section: "imponible", label: "Sueldo", amount: 1_000_000, kind: "base_salary" },
      { side: "haber", section: "no_imponible", label: "Colación", amount: 50_000, kind: "allowance" },
      { side: "descuento", section: "legal", label: "AFP", amount: 110_000, kind: "pension" },
      { side: "descuento", section: "legal", label: "Fonasa", amount: 70_000, kind: "health" },
    ],
    ...over,
  },
});

describe.each(["comma", "period"] as const)("the payslip form with a decimal %s", (separator) => {
  beforeEach(() => setDecimalSeparatorForFormatting(separator));
  afterEach(() => setDecimalSeparatorForFormatting("comma"));

  it("gives back what was read, in the shape the server takes", () => {
    const r = payslipFormToBody(payslipFormOfDraft(draft()), t);
    expect(r).toEqual({ ok: true, body: draft().form });
    expect(payslipConfirmSchema.safeParse({ id: null, form: r.ok ? r.body : null }).success).toBe(true);
  });

  it("reads a net pay below zero and grouped amounts", () => {
    const form = { ...payslipFormOfDraft(draft({ net_pay: null, total_earnings: null, total_deductions: null })), netPayText: separator === "comma" ? "870.000" : "870,000" };
    expect(payslipFormToBody(form, t)).toMatchObject({ ok: true, body: { net_pay: 870_000, total_earnings: null } });
    expect(payslipFormToBody({ ...form, netPayText: "-5" }, t)).toMatchObject({ ok: false, errors: { sums: "payslipIntake.errors.sums" } });
  });
});

it("holds the lines to every figure stated, and to none that is left empty", () => {
  const form = payslipFormOfDraft(draft());
  const off = { ...form, lines: form.lines.map((l) => (l.label === "Colación" ? { ...l, amountText: "60000" } : l)) };
  expect(payslipSums(off)).toEqual([
    { figure: "earnings", lines: 1_060_000, stated: 1_050_000 },
    { figure: "deductions", lines: 180_000, stated: 180_000 },
    { figure: "net", lines: 880_000, stated: 870_000 },
  ]);
  expect(payslipFormToBody(off, t)).toEqual({ ok: false, errors: { sums: "payslipIntake.errors.sums" } });
  expect(payslipFormToBody({ ...off, totalEarningsText: "", netPayText: "880000" }, t)).toMatchObject({ ok: true });
  expect(payslipSums({ ...form, netPayText: "870.000,5" })).toBeNull();
});

it("names each field that is missing, and passes over a row nobody used", () => {
  const form = payslipFormOfDraft(draft({ period_month: null, pension_fund: null, employer_rut: "76.543.210-4" }));
  const unknown = { ...newPayslipLine("haber"), label: "Concepto 9", amountText: "0" };
  expect(payslipFormToBody({ ...form, lines: [...form.lines, newPayslipLine("descuento"), unknown] }, t)).toEqual({
    ok: false,
    errors: { period_month: "payslipIntake.errors.month", employer_rut: "payslipIntake.errors.rut", pension_fund: "payslipIntake.errors.pensionFund", [`line.${unknown.key}.kind`]: "payslipIntake.errors.kind" },
  });
  expect(payslipFormToBody(emptyPayslipForm(), t)).toMatchObject({ ok: false, errors: { sums: "payslipIntake.errors.noLines", net_pay: "payslipIntake.errors.required" } });
});

it("a kind the person picks takes the line out of the heading it was read under", () => {
  const [line] = payslipFormOfDraft(draft()).lines;
  expect(withLineKind(line!, "other_non_taxable")).toMatchObject({ kind: "other_non_taxable", section: null });
});
