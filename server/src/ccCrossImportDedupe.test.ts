import { describe, expect, it } from "vitest";
import { purchaseAmountsMatch } from "./ccCrossImportDedupe.js";
import { merchantsMatchForCrossDedupe, planMatchesOneShotLine } from "./cards/purchases.js";

describe("ccCrossImportDedupe", () => {
  it("matches merchant stems across paste and manual labels", () => {
    expect(
      merchantsMatchForCrossDedupe("MERCADOPAGO*TIENDAEJ", "MERCADOPAGO*TIENDAEJ")
    ).toBe(true);
    expect(
      merchantsMatchForCrossDedupe(
        "MERCADOPAGO*TIENDAEJ",
        "MERCADOPAGO*TIENDAEJ 12 CUOTAS"
      )
    ).toBe(true);
    expect(
      merchantsMatchForCrossDedupe("EXPRESS PLAZA L", "RECAUDACION EX PLAZA LYON")
    ).toBe(true);
  });

  it("matches purchase total to one-shot line amount within tolerance", () => {
    expect(purchaseAmountsMatch(480_000, 480_000, "clp")).toBe(true);
    expect(purchaseAmountsMatch(480_000, 479_500, "clp")).toBe(true);
    expect(purchaseAmountsMatch(480_000, 460_000, "clp")).toBe(false);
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
      total_amount: 480_000,
      currency: "clp",
      cuotas_totales: 12,
      merchant: "MERCADOPAGO*TIENDAEJ",
      twin_index: 0,
      source: "pdf",
      cuota_split: { split: "round_half_up_last_absorbs" as const, evidenced: true },
      printed_cuotas: [],
    };
    expect(
      planMatchesOneShotLine(
        purchase,
        "MERCADOPAGO*TIENDAEJ",
        "2026-05-19",
        480_000, "clp"
      )
    ).toBe(true);
    expect(
      planMatchesOneShotLine(
        purchase,
        "MERCADOPAGO*TIENDAEJ",
        "2026-05-20",
        480_000, "clp"
      )
    ).toBe(false);
    expect(
      planMatchesOneShotLine(
        purchase,
        "JUMBO COSTANERA",
        "2026-05-19",
        480_000, "clp"
      )
    ).toBe(false);
  });

  it("matches a re-imported single cuota against the converted installment", () => {
    // BCI Lider website first lists a purchase as the full total (principal, 6 cuotas), then
    // re-lists it as the per-cuota charge (one cuota of its split). Both must dedupe.
    const purchase = {
      id: 2,
      purchase_date: "2026-06-28",
      total_amount: 90_005,
      currency: "clp",
      cuotas_totales: 6,
      merchant: "TIENDA DEMO",
      twin_index: 0,
      source: "pdf",
      cuota_split: { split: "round_half_up_last_absorbs" as const, evidenced: true },
      printed_cuotas: [],
    };
    expect(
      planMatchesOneShotLine(purchase, "TIENDA DEMO", "2026-06-28", 90_005, "clp")
    ).toBe(true);
    expect(
      planMatchesOneShotLine(purchase, "TIENDA DEMO", "2026-06-28", 15_001, "clp")
    ).toBe(true);
    // Unrelated amount at the same merchant/date is still a distinct purchase.
    expect(
      planMatchesOneShotLine(purchase, "TIENDA DEMO", "2026-06-28", 30_000, "clp")
    ).toBe(false);
  });
});
