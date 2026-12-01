import { describe, expect, it } from "vitest";
import { purchaseAmountsMatch } from "./ccCrossImportDedupe.js";
import { merchantsMatchForCrossDedupe, planMatchesOneShotLine } from "./cards/purchases.js";

describe("ccCrossImportDedupe", () => {
  it("matches merchant stems across paste and manual labels", () => {
    expect(
      merchantsMatchForCrossDedupe("MERCADOPAGO*MIBICIO", "MERCADOPAGO*MIBICIO")
    ).toBe(true);
    expect(
      merchantsMatchForCrossDedupe(
        "MERCADOPAGO*MIBICIO",
        "MERCADOPAGO*MIBICIO 12 CUOTAS"
      )
    ).toBe(true);
    expect(
      merchantsMatchForCrossDedupe("EXPRESS PLAZA L", "RECAUDACION EX PLAZA LYON")
    ).toBe(true);
  });

  it("matches purchase total to one-shot line amount within tolerance", () => {
    expect(purchaseAmountsMatch(492_000, 492_000, "clp")).toBe(true);
    expect(purchaseAmountsMatch(492_000, 491_500, "clp")).toBe(true);
    expect(purchaseAmountsMatch(492_000, 480_000, "clp")).toBe(false);
  });

  it("scales the absolute floor to the currency: 500 pesos, 0,50 of a dollar", () => {
    expect(purchaseAmountsMatch(10_000, 10_500, "clp")).toBe(true);
    expect(purchaseAmountsMatch(10_000, 10_501, "clp")).toBe(false);
    expect(purchaseAmountsMatch(10, 10.5, "usd")).toBe(true);
    expect(purchaseAmountsMatch(10, 10.51, "usd")).toBe(false);
    // Above the floor the 2 % rule decides, rounded to the coin.
    expect(purchaseAmountsMatch(100, 102, "usd")).toBe(true);
    expect(purchaseAmountsMatch(100, 102.1, "usd")).toBe(false);
  });

  it("requires same purchase date and principal for overlap", () => {
    const purchase = {
      id: 1,
      purchase_date: "2026-05-19",
      total_amount: 492_000,
      currency: "clp",
      cuotas_totales: 12,
      merchant: "MERCADOPAGO*MIBICIO",
      twin_index: 0,
      source: "pdf",
      cuota_split: "round_half_up_last_absorbs" as const,
    };
    expect(
      planMatchesOneShotLine(
        purchase,
        "MERCADOPAGO*MIBICIO",
        "2026-05-19",
        492_000
      )
    ).toBe(true);
    expect(
      planMatchesOneShotLine(
        purchase,
        "MERCADOPAGO*MIBICIO",
        "2026-05-20",
        492_000
      )
    ).toBe(false);
    expect(
      planMatchesOneShotLine(
        purchase,
        "JUMBO COSTANERA",
        "2026-05-19",
        492_000
      )
    ).toBe(false);
  });

  it("matches a re-imported single cuota against the converted installment", () => {
    // BCI Lider website first lists a purchase as the full total (9x.xxx, 6 cuotas), then
    // re-lists it as the per-cuota charge (9x.xxx / 6 ≈ 1x.xxx). Both must dedupe.
    const purchase = {
      id: 2,
      purchase_date: "2026-06-28",
      total_amount: 92_918,
      currency: "clp",
      cuotas_totales: 6,
      merchant: "TGR",
      twin_index: 0,
      source: "pdf",
      cuota_split: "round_half_up_last_absorbs" as const,
    };
    expect(
      planMatchesOneShotLine(purchase, "TGR", "2026-06-28", 92_918)
    ).toBe(true);
    expect(
      planMatchesOneShotLine(purchase, "TGR", "2026-06-28", 15_486)
    ).toBe(true);
    // Unrelated amount at the same merchant/date is still a distinct purchase.
    expect(
      planMatchesOneShotLine(purchase, "TGR", "2026-06-28", 30_000)
    ).toBe(false);
  });
});
