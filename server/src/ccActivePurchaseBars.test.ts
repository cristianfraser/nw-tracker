import { describe, expect, it } from "vitest";
import { withActivePurchaseBars } from "./ccActivePurchaseBars.js";
import type { CcInstallmentPurchaseComputed } from "./cards/planTypes.js";

function plan(
  id: string,
  installments: number,
  progress: { total: number; paid: number; billed?: number } | null
): CcInstallmentPurchaseComputed {
  return {
    purchase_id: id,
    installment_count: installments,
    cuota_progress:
      progress == null
        ? null
        : {
            total: progress.total,
            paid: progress.paid,
            billed: progress.billed ?? 0,
            pending: progress.total - progress.paid - (progress.billed ?? 0),
            paid_count: 0,
            cuotas: [],
          },
  } as unknown as CcInstallmentPurchaseComputed;
}

describe("withActivePurchaseBars", () => {
  it("scales each money bar to the largest plan and fills it with the shares paid and billed", () => {
    const out = withActivePurchaseBars([
      plan("small", 3, { total: 30_000, paid: 10_000 }),
      plan("large", 24, { total: 1_200_000, paid: 300_000, billed: 50_000 }),
      plan("csv", 6, null),
    ]);
    expect(out.max_installments).toBe(24);
    expect(out.purchases.map((p) => p.money_bar)).toEqual([
      { share_of_largest: 0.025, paid_share: 1 / 3, billed_share: 0 },
      { share_of_largest: 1, paid_share: 0.25, billed_share: 50_000 / 1_200_000 },
      null,
    ]);
  });

  it("states no scale for an empty list", () => {
    expect(withActivePurchaseBars([])).toEqual({ purchases: [], max_installments: 0 });
  });

  it("throws on a schedule that totals nothing", () => {
    expect(() => withActivePurchaseBars([plan("empty", 3, { total: 0, paid: 0 })])).toThrow(/empty/);
  });
});
