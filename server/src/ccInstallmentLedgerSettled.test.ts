import { describe, expect, it } from "vitest";
import { ledgerInstallmentsPaid } from "./ccInstallmentLedgerDb.js";
import type { LedgerPlan, LedgerPlanCuota } from "./cards/purchases.js";

/**
 * When a plan is settled (`ledgerInstallmentsPaid` returns its N): its cuota N is billed, or its billed
 * cuotas pay its principal exactly — never «within 2.000 pesos of it», which settled a plan whose last
 * cuota is small a cuota early.
 */

const plan = (total: number, cuotas: number): LedgerPlan => ({
  id: 1,
  canonical_row_id: "vitest-settled",
  card_group: "A",
  purchase_date: "2036-01-05",
  total_amount: total,
  currency: "clp",
  cuotas_totales: cuotas,
  merchant: "VITEST TIENDA",
  description_merged: null,
  matched_baseline_purchase_id: null,
  source: "pdf",
  first_due_month: null,
  twin_index: 0,
});

/** A cuota billed on the statement of `month` (YYYY-MM); `k` null = an unindexed summary row. */
const billed = (month: string, amount: number, k: number | null, n: number): LedgerPlanCuota => ({
  id: 0,
  purchase_id: 1,
  pay_by_date: `${month}-28`,
  statement_date: null,
  statement_period_month: month,
  period_to_join: null,
  source_pdf: "vitest-settled.pdf",
  amount,
  currency: "clp",
  cuota_current: k,
  cuota_total: k == null ? null : n,
});

describe("plan settlement is exact", () => {
  it("cuota N billed settles the plan", () => {
    const pays = [billed("2036-02", 1_500, 1, 3), billed("2036-03", 1_500, 2, 3), billed("2036-04", 1_500, 3, 3)];
    expect(ledgerInstallmentsPaid(plan(4_500, 3), pays, "2036-04")).toBe(3);
  });

  it("a small last cuota no longer settles the plan a cuota early", () => {
    // Two of three cuotas of 1.500 billed: 3.000 of 4.500, within the old 2.000 band of it.
    const pays = [billed("2036-02", 1_500, 1, 3), billed("2036-03", 1_500, 2, 3)];
    expect(ledgerInstallmentsPaid(plan(4_500, 3), pays, "2036-03")).toBe(2);
  });

  it("a summary row completing the contract settles it when the cuotas pay the printed principal exactly", () => {
    // The stored total is a peso above the principal the statements print beside the cuotas
    // (34.935 = 3 × 11.645); the cuotas pay the printed principal to the peso.
    const pays = [billed("2036-02", 11_645, 1, 3), billed("2036-03", 11_645, 2, 3), billed("2036-04", 11_645, null, 3)];
    expect(ledgerInstallmentsPaid(plan(34_936, 3), pays, "2036-04", "floor_last_absorbs", 34_935)).toBe(3);
    // Against the stored total alone the summary row is one more cuota, not the contract's end.
    expect(ledgerInstallmentsPaid(plan(34_936, 3), pays, "2036-04", "floor_last_absorbs", null)).toBe(2);
    // A plan billed in full by its cuota lines settles at its cuota N, a peso short or not.
    const indexed = [billed("2036-02", 11_645, 1, 3), billed("2036-03", 11_645, 2, 3), billed("2036-04", 11_645, 3, 3)];
    expect(ledgerInstallmentsPaid(plan(34_936, 3), indexed, "2036-04", "floor_last_absorbs", 34_935)).toBe(3);
  });

  it("an interest plan bills more than its principal and settles at its cuota N", () => {
    // Principal 30.000 in 3 cuotas of 10.500: two cuotas (21.000) settle nothing, the third does.
    const pays = [billed("2036-02", 10_500, 1, 3), billed("2036-03", 10_500, 2, 3), billed("2036-04", 10_500, 3, 3)];
    expect(ledgerInstallmentsPaid(plan(30_000, 3), pays, "2036-03", "floor_last_absorbs", 30_000)).toBe(2);
    expect(ledgerInstallmentsPaid(plan(30_000, 3), pays, "2036-04", "floor_last_absorbs", 30_000)).toBe(3);
  });
});
