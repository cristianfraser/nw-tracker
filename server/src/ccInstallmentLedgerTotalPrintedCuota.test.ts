import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { installmentLedgerTotalForStatementLine } from "./ccExpenseCategories.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { db } from "./db.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * The third tier of a statement cuota line's plan total (`installmentLedgerTotalForStatementLine`):
 * two plans of one identity (card, day, merchant, cuota count) with different totals, and a printed
 * cuota line with no payment row of its own. The line's printed cuota, read in its own currency,
 * picks its plan — on a dollar card in dollars and cents, on a peso card in pesos, as before.
 */

const NOTE = "vitest-ledger-total-printed-cuota";
const DAY = "2026-03-10";
let usdCard = 0;
let clpCard = 0;

function twinPlans(card: number, totals: [number, number]): void {
  for (const total of totals) {
    createManualCcInstallmentPurchase(card, {
      purchase_date: DAY,
      total_amount: total,
      cuotas_totales: 3,
      merchant: "TWIN STORE VITEST",
      card_group: "VITEST",
    });
  }
}

const totalFor = (card: number, cuota: number, currency: string) =>
  installmentLedgerTotalForStatementLine({
    accountId: card,
    purchaseDateIso: DAY,
    cuotasTotales: 3,
    merchant: "TWIN STORE VITEST",
    parserRowId: null,
    lineCuota: { amount: cuota, currency },
  });

beforeAll(() => {
  for (const r of db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|%|${NOTE}%`) as { id: number }[]) {
    deleteTempCardMaster(r.id);
  }
  usdCard = createTempCardMaster({ issuer: "atlantic", last4: "7711", key: `${NOTE}-usd` });
  clpCard = createTempCardMaster({ issuer: "santander", last4: "7712", key: `${NOTE}-clp` });
  // 120,30 and 150,60 in 3: cuotas of 40,10 and 50,20.
  twinPlans(usdCard, [120.3, 150.6]);
  twinPlans(clpCard, [120_000, 150_000]);
  clearAggregationCache();
});

afterAll(() => {
  deleteTempCardMaster(usdCard);
  deleteTempCardMaster(clpCard);
  clearAggregationCache();
});

describe("a printed cuota picks its plan among same-identity plans of different totals", () => {
  it("on a dollar card, in dollars and cents", () => {
    expect(totalFor(usdCard, 40.1, "usd")).toBe(120.3);
    expect(totalFor(usdCard, 50.2, "usd")).toBe(150.6);
    // A cent off still picks (rounding of the split); a cuota fitting neither picks none.
    expect(totalFor(usdCard, 40.11, "usd")).toBe(120.3);
    expect(totalFor(usdCard, 45, "usd")).toBeNull();
    // A printed cuota in another currency than the plans' is no evidence.
    expect(totalFor(usdCard, 40.1, "clp")).toBeNull();
  });

  it("on a peso card, in pesos within one peso", () => {
    expect(totalFor(clpCard, 40_000, "clp")).toBe(120_000);
    expect(totalFor(clpCard, 50_001, "clp")).toBe(150_000);
    expect(totalFor(clpCard, 50_002, "clp")).toBeNull();
    // A dollar cuota line on a peso card never picked a peso plan.
    expect(totalFor(clpCard, 40, "usd")).toBeNull();
  });
});
