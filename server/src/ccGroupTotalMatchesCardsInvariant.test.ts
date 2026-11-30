import { describe, expect, it } from "vitest";
import { getGroupValuationTimeseries } from "./valuationTimeseries.js";

/**
 * Regression: the credit-card group "Total" line (`__group_val_total`) must equal the sum of the
 * per-card valuation lines at every point.
 *
 * Prior bug: the consolidated total was built via `accountMarkClpAtYmd`, whose credit-card branch was
 * gated on `categorySlug === "credit_card"` (exact string). Real bucket slugs are `credit_cards__credit_card`,
 * so the guard was false and the total fell back to (possibly stale) stored `valuations` instead of the live
 * billing ledger — while the per-card lines used the live ledger. Result: Total ≠ Σ(cards) after a payment
 * that changed the ledger without a re-import of that account.
 *
 * Every point, the current month's end included. It used to fail by file order: files that wrote
 * through the card funnel left the cards' anchors and marks behind, and the Total and the lines then
 * disagreed on months the leftovers touched (vitest.setup.ts now puts them back after each file).
 */
describe("CC group total matches sum of per-card lines", () => {
  // In dollars and euros each card's line is its own value converted (each sub-balance at the
  // day's rate), and the total is their sum: never the peso total converted at one rate.
  it.each([
    ["clp", 1],
    ["usd", 0.02],
    ["eur", 0.02],
  ] as const)("__group_val_total equals the sum of per-account data lines at every point (%s)", (unit, tolerance) => {
    const ts = getGroupValuationTimeseries("liabilities_credit_card", unit);
    const accs = ts.accounts_in_group.accounts;
    // The Vitest person has two cards, so the group draws a Total line.
    expect(accs.some((a) => a.dataKey === "__group_val_total")).toBe(true);
    const cardKeys = accs
      .filter((a) => a.dataKey !== "__group_val_total" && a.valueSeriesType === "data")
      .map((a) => a.dataKey);
    expect(cardKeys.length).toBeGreaterThanOrEqual(2);

    const mismatches: { as_of_date: string; total: number; sumCards: number; diff: number }[] = [];
    for (const p of ts.accounts_in_group.points) {
      const t = p["__group_val_total"];
      if (typeof t !== "number" || !Number.isFinite(t)) continue;
      let sum = 0;
      for (const k of cardKeys) {
        const v = p[k];
        if (typeof v === "number" && Number.isFinite(v)) sum += v;
      }
      const diff = Math.abs(t - sum);
      if (diff > tolerance) {
        mismatches.push({ as_of_date: String(p.as_of_date), total: t, sumCards: sum, diff });
      }
    }

    expect(
      mismatches,
      `credit-card group Total diverges from Σ per-card lines: ${JSON.stringify(mismatches.slice(0, 8))}`
    ).toHaveLength(0);
  });
});
