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
 * picks its plan when it is one of that plan's cuotas, to the coin — on a dollar card in dollars and
 * cents, on a peso card in pesos: an amount the issuer's split of the total gives (the regular cuota or
 * the last, which absorbs the remainder), or a cuota statements printed for the plan (interest).
 */

const NOTE = "vitest-ledger-total-printed-cuota";
const DAY = "2026-03-10";
let usdCard = 0;
let clpCard = 0;

function twinPlans(card: number, totals: number[]): void {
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
  // Atlantic splits by the floor: 120,31 in 3 is 40,10 + 40,10 + 40,11; 150,60 is 3 × 50,20.
  twinPlans(usdCard, [120.31, 150.6]);
  // Santander rounds half up: 120.002 in 3 is 40.001 + 40.001 + 40.000; 150.000 is 3 × 50.000. The
  // plan of 90.000 carries interest: its statements printed cuotas of 31.500 (no split of 90.000).
  twinPlans(clpCard, [120_002, 150_000, 90_000]);
  const interestPlan = (
    db.prepare(`SELECT id FROM cc_installment_purchases WHERE account_id = ? AND total_amount = 90000`).get(clpCard) as { id: number }
  ).id;
  db.prepare(
    `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, statement_date, amount, currency, cuota_current, cuota_total)
     VALUES (?, '2026-04-10', '24/03/2026', 31500, 'clp', 1, 3)`
  ).run(interestPlan);
  clearAggregationCache();
});

afterAll(() => {
  deleteTempCardMaster(usdCard);
  deleteTempCardMaster(clpCard);
  clearAggregationCache();
});

describe("a printed cuota picks its plan among same-identity plans of different totals", () => {
  it("on a dollar card (floor split), in dollars and cents", () => {
    expect(totalFor(usdCard, 40.1, "usd")).toBe(120.31);
    // The last cuota (the split's remainder) picks its plan too.
    expect(totalFor(usdCard, 40.11, "usd")).toBe(120.31);
    expect(totalFor(usdCard, 50.2, "usd")).toBe(150.6);
    // A cent off any of the plan's cuotas picks none; nor does a cuota fitting neither plan.
    expect(totalFor(usdCard, 40.12, "usd")).toBeNull();
    expect(totalFor(usdCard, 50.21, "usd")).toBeNull();
    expect(totalFor(usdCard, 45, "usd")).toBeNull();
    // A printed cuota in another currency than the plans' is no evidence.
    expect(totalFor(usdCard, 40.1, "clp")).toBeNull();
  });

  it("on a peso card (round-half-up split), in pesos", () => {
    expect(totalFor(clpCard, 40_001, "clp")).toBe(120_002);
    // The last cuota, a peso under the regular one, is the same plan's.
    expect(totalFor(clpCard, 40_000, "clp")).toBe(120_002);
    expect(totalFor(clpCard, 50_000, "clp")).toBe(150_000);
    // A peso off is no cuota of either plan.
    expect(totalFor(clpCard, 39_999, "clp")).toBeNull();
    expect(totalFor(clpCard, 50_001, "clp")).toBeNull();
    // An interest plan's cuota is none of its total's split; its printed cuotas name it.
    expect(totalFor(clpCard, 31_500, "clp")).toBe(90_000);
    expect(totalFor(clpCard, 31_501, "clp")).toBeNull();
    // A dollar cuota line on a peso card never picked a peso plan.
    expect(totalFor(clpCard, 40, "usd")).toBeNull();
  });
});
