import { afterAll, describe, expect, it } from "vitest";
import { payrollParametersKind, type PayrollParametersMonth } from "nw-tracker-contracts";
import { db } from "./db.js";
import { applyPayrollParameters } from "./payrollParametersApply.js";

const M = "2098-05";

function month(over: Partial<PayrollParametersMonth> = {}): PayrollParametersMonth {
  return {
    period_month: M,
    document: "vitest-2098-05.pdf",
    uf: 40_000.5,
    utm: 70_000,
    pension_cap_uf: 87.8,
    unemployment_cap_uf: 131.8,
    afp_worker_rates: { uno: 10.46, modelo: 10.58 },
    afp_employer_rate: 1.15,
    afc_worker_rate: 0.6,
    afc_employer_rate: 2.4,
    minimum_wage: 500_000,
    ...over,
  };
}

function apply(m: PayrollParametersMonth) {
  return applyPayrollParameters(payrollParametersKind.payload.parse({ months: [m] }));
}

function writeRows(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = ?`).get(table) as { n: number }).n;
}

function rates() {
  return db.prepare(`SELECT afp, worker_rate FROM payroll_afp_rates WHERE period_month = ? ORDER BY afp`).all(M);
}

describe("payroll.parameters apply", () => {
  afterAll(() => {
    db.prepare(`DELETE FROM payroll_parameters WHERE period_month = ?`).run(M);
  });

  it("an unchanged re-send adds no change-log rows", () => {
    expect(apply(month())).toMatchObject({ added: [M], changed: [] });
    const before = [writeRows("payroll_parameters"), writeRows("payroll_afp_rates")];
    expect(apply(month())).toMatchObject({ added: [], changed: [] });
    expect([writeRows("payroll_parameters"), writeRows("payroll_afp_rates")]).toEqual(before);
    // A payload without the minimum wage keeps the stored one and writes nothing either.
    apply(month({ minimum_wage: undefined }));
    expect([writeRows("payroll_parameters"), writeRows("payroll_afp_rates")]).toEqual(before);
  });

  it("a changed figure or rate is written, and only that rate", () => {
    apply(month());
    const before = [writeRows("payroll_parameters"), writeRows("payroll_afp_rates")];
    const d = apply(month({ utm: 70_001, afp_worker_rates: { uno: 10.5, modelo: 10.58 } }));
    expect(d.changed).toEqual([`${M}: utm 70000 → 70001`, `${M}: uno 10.46 → 10.5`]);
    expect(writeRows("payroll_parameters")).toBe(before[0]! + 1);
    expect(writeRows("payroll_afp_rates")).toBe(before[1]! + 1);
    expect(rates()).toEqual([{ afp: "modelo", worker_rate: 10.58 }, { afp: "uno", worker_rate: 10.5 }]);
  });

  it("an AFP no longer sent is removed and a new one added", () => {
    apply(month());
    apply(month({ afp_worker_rates: { uno: 10.46, habitat: 10.77 } }));
    expect(rates()).toEqual([{ afp: "habitat", worker_rate: 10.77 }, { afp: "uno", worker_rate: 10.46 }]);
  });
});
