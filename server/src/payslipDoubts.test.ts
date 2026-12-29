import { afterAll, beforeAll, expect, it } from "vitest";
import type { PayslipForm } from "nw-tracker-contracts";
import { db } from "./db.js";
import { iuscTax } from "./legalParameters.js";
import { payslipDoubts } from "./payslipDoubts.js";

/** A month far from any real one; every figure is invented. */
const MONTH = "2097-03";
const UTM = 70_000;
beforeAll(() => {
  db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES (?, ?)`).run(`${MONTH}-01`, UTM);
  db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, 40000)`).run(`${MONTH}-31`);
});
afterAll(() => {
  db.prepare(`DELETE FROM utm_daily WHERE date LIKE '2097-%'`).run();
  db.prepare(`DELETE FROM uf_daily WHERE date LIKE '2097-%'`).run();
});

const line = (side: "haber" | "descuento", kind: PayslipForm["lines"][number]["kind"], amount: number) => ({ side, section: null, label: kind, amount, kind });
/** 2.000.000 of taxable pay, its AFP, health and unemployment. */
const slip = (extra: ReturnType<typeof line>[], over: Partial<Pick<PayslipForm, "period_month" | "kind" | "taxable_base">> = {}) => ({
  period_month: MONTH,
  kind: "salary" as const,
  taxable_base: null,
  lines: [line("haber", "base_salary", 2_000_000), line("descuento", "pension", 220_000), line("descuento", "health", 140_000), line("descuento", "unemployment", 12_000), ...extra],
  ...over,
});
const TAXABLE = 2_000_000 - 220_000 - 140_000 - 12_000;
const TAX = Math.round(iuscTax(TAXABLE, UTM, 2097));
const codes = (s: ReturnType<typeof slip>) => payslipDoubts(s).map((d) => d.code);

it("the tax the month's table gives holds, one exchanged with another deduction does not", () => {
  expect(TAX).toBeGreaterThan(20_000);
  expect(codes(slip([line("descuento", "income_tax", TAX), line("descuento", "other_deduction", 5_000)]))).toEqual([]);
  expect(codes(slip([line("descuento", "income_tax", 5_000), line("descuento", "other_deduction", TAX)]))).toEqual(["income_tax"]);
  expect(codes(slip([]))).toEqual(["income_tax"]);
});

it("an APV may lower it or not", () => {
  const lower = Math.round(iuscTax(TAXABLE - 100_000, UTM, 2097));
  for (const tax of [TAX, lower]) expect(codes(slip([line("descuento", "income_tax", tax), line("descuento", "voluntary_pension", 100_000)]))).toEqual([]);
  expect(codes(slip([line("descuento", "income_tax", lower - 1_000), line("descuento", "voluntary_pension", 100_000)]))).toEqual(["income_tax"]);
});

it("a base below the pay is the year's cap or in doubt", () => {
  // The newest cap on file, some 90 UF.
  const over = [line("haber", "other_taxable", 3_000_000), line("descuento", "income_tax", TAX)];
  expect(codes(slip(over, { taxable_base: 90 * 40_000 }))).not.toContain("taxable_base");
  expect(codes(slip(over, { taxable_base: 2_000_000 }))).toContain("taxable_base");
});

it("says nothing without the month's figures, of a finiquito or of a line nobody knows", () => {
  expect(codes(slip([], { period_month: "2098-01" }))).toEqual([]);
  expect(codes(slip([], { kind: "severance" }))).toEqual([]);
  expect(payslipDoubts({ ...slip([]), lines: [...slip([]).lines, { ...line("descuento", "other_deduction", 1), kind: null }] })).toEqual([]);
});
