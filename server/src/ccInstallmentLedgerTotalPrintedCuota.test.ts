import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { installmentLedgerTotalForStatementLine, resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { buildExpenseKey, parseExpenseKey } from "./expenseKeys.js";
import { resolveExpenseKey } from "./flows/flowKeyResolve.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * The second and third tiers of a statement cuota line's plan total (`installmentLedgerTotalForStatementLine`):
 * the statement plans of one identity (card, day, merchant, cuota count) and a printed cuota line
 * with no payment row of its own. One total → that total; several → the line's printed cuota, read in
 * its own currency, picks its plan when it is one of that plan's cuotas, to the coin — an amount the
 * issuer's split of the total gives (the regular cuota or the last), or a cuota statements printed for
 * the plan (interest). A plan not from a statement answers to its id and is no candidate. The key
 * resolver (`flowKeyResolve.ts`) reads the same candidates: the key a line is given and the lines a
 * stored key names agree.
 */

const NOTE = "vitest-ledger-total-printed-cuota";
const DAY = "2026-03-10";
const MERCHANT = "TWIN STORE VITEST";
let usdCard = 0;
let clpCard = 0;
let twinCard = 0;

let canonical = 0;
/** A statement plan (`source = 'pdf'`) of the identity, with its twin occurrence. */
function statementPlan(card: number, total: number, currency: string, twin = 0): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source, twin_index)
         VALUES (?, 'A', ?, ?, ?, ?, 3, ?, 'pdf', ?)`
      )
      .run(card, `${NOTE}-${++canonical}`, DAY, toMinorIn(total, currency), currency, MERCHANT, twin).lastInsertRowid
  );
}

const totalFor = (card: number, cuota: number, currency: string) =>
  installmentLedgerTotalForStatementLine({
    accountId: card,
    purchaseDateIso: DAY,
    cuotasTotales: 3,
    merchant: MERCHANT,
    parserRowId: null,
    lineCuota: { amount: cuota, currency },
  });

/** A printed cuota line of the identity with no payment row (a 00/N row, or one the ledger merge did not pay). */
function cuotaLine(card: number, cuota: number, currency: string, k: number): number {
  const statementId = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, currency, layout)
         VALUES (?, 'A', ?, '24/03/2026', ?, 'compact')`
      )
      .run(card, `${NOTE}-${card}-${cuota}-${k}.pdf`, currency).lastInsertRowid
  );
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, posting_date, merchant, amount_minor, currency, installment_flag,
           nro_cuota_current, nro_cuota_total, cuota_amount_minor, kind, dedupe_key, raw_line)
         VALUES (?, '10/03/2026', '10/03/2026', ?, ?, ?, 1, ?, 3, ?, 'installment_cuota', ?, 'vitest')`
      )
      .run(statementId, MERCHANT, toMinorIn(cuota, currency), currency, k, toMinorIn(cuota, currency), `${NOTE}-${card}-${cuota}-${k}`).lastInsertRowid
  );
}

beforeAll(() => {
  for (const r of db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|%|${NOTE}%`) as { id: number }[]) {
    deleteTempCardMaster(r.id);
  }
  usdCard = createTempCardMaster({ issuer: "atlantic", last4: "7711", key: `${NOTE}-usd` });
  clpCard = createTempCardMaster({ issuer: "santander", last4: "7712", key: `${NOTE}-clp` });
  twinCard = createTempCardMaster({ issuer: "santander", last4: "7713", key: `${NOTE}-twin` });
  // Atlantic splits by the floor (not evidenced: either split matches): 120,31 in 3 is 40,10 + 40,10 +
  // 40,11 either way; 150,60 is 3 × 50,20.
  statementPlan(usdCard, 120.31, "usd");
  statementPlan(usdCard, 150.6, "usd");
  // Santander rounds half up: 120.002 in 3 is 40.001 + 40.001 + 40.000; 150.000 is 3 × 50.000. The
  // plan of 90.000 carries interest: its statements printed cuotas of 31.500 (no split of 90.000).
  statementPlan(clpCard, 120_002, "clp");
  statementPlan(clpCard, 150_000, "clp");
  const interestPlan = statementPlan(clpCard, 90_000, "clp");
  db.prepare(
    `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, statement_date, amount_minor, currency, cuota_current, cuota_total)
     VALUES (?, '2026-04-10', '24/03/2026', 31500, 'clp', 1, 3)`
  ).run(interestPlan);
  // A hand-entered plan of the identity (answers to its id): never a candidate, whatever its total.
  createManualCcInstallmentPurchase(clpCard, { purchase_date: DAY, total_amount: 60_000, cuotas_totales: 3, merchant: MERCHANT, card_group: "VITEST" });
  // Twin statement plans of one total, beside a hand-entered plan of another.
  statementPlan(twinCard, 120_000, "clp", 0);
  statementPlan(twinCard, 120_000, "clp", 1);
  createManualCcInstallmentPurchase(twinCard, { purchase_date: DAY, total_amount: 99_000, cuotas_totales: 3, merchant: MERCHANT, card_group: "VITEST" });
  clearAggregationCache();
});

afterAll(() => {
  deleteTempCardMaster(usdCard);
  deleteTempCardMaster(clpCard);
  deleteTempCardMaster(twinCard);
  clearAggregationCache();
});

describe("a printed cuota picks its plan among same-identity statement plans of different totals", () => {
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
    // The hand-entered plan's cuota names nothing: that plan answers to its id.
    expect(totalFor(clpCard, 20_000, "clp")).toBeNull();
    // A dollar cuota line on a peso card never picked a peso plan.
    expect(totalFor(clpCard, 40, "usd")).toBeNull();
  });

  it("twin statement plans share one total; a hand-entered plan beside them does not make two", () => {
    expect(totalFor(twinCard, 40_000, "clp")).toBe(120_000);
    expect(totalFor(twinCard, 33_000, "clp")).toBe(120_000);
  });
});

describe("the key a cuota line is given and the lines a stored key names agree", () => {
  it("over statement plans of different totals, an interest plan, a hand-entered plan and twins", () => {
    const lines = [
      cuotaLine(clpCard, 40_001, "clp", 1),
      cuotaLine(clpCard, 40_000, "clp", 3),
      cuotaLine(clpCard, 50_000, "clp", 2),
      cuotaLine(clpCard, 31_500, "clp", 2),
      cuotaLine(clpCard, 20_000, "clp", 1),
      cuotaLine(clpCard, 39_999, "clp", 1),
      cuotaLine(twinCard, 40_000, "clp", 1),
      cuotaLine(twinCard, 33_000, "clp", 2),
      cuotaLine(usdCard, 40.11, "usd", 3),
      cuotaLine(usdCard, 45, "usd", 1),
    ];
    clearAggregationCache();
    let withTotal = 0;
    let identityOnly = 0;
    for (const id of lines) {
      const key = resolveCcExpensePurchaseKey(id);
      const parsed = parseExpenseKey(key);
      expect(parsed?.kind).toBe("installment_h");
      if (parsed?.kind !== "installment_h") continue;
      const identityKey = buildExpenseKey({ ...parsed, totalMinor: null, twin: undefined });
      const namedByIdentity = resolveExpenseKey(db, identityKey)!.rows.some((r) => r.table === "cc_statement_lines" && r.id === id);
      if (parsed.totalMinor == null) {
        identityOnly += 1;
        // The line keeps the identity-only key: that key names it.
        expect(namedByIdentity).toBe(true);
      } else {
        withTotal += 1;
        // The line's key states a total: the identity-only key does not name it, and its own key names a plan of that total.
        expect(namedByIdentity).toBe(false);
        expect(resolveExpenseKey(db, key)!.rows.some((r) => r.table === "cc_installment_purchases")).toBe(true);
      }
    }
    // 40.001, 40.000, 50.000, 31.500 and both twin lines pick a total; 20.000, 39.999 and 45 do not;
    // 40,11 picks its dollar plan.
    expect(withTotal).toBe(7);
    expect(identityOnly).toBe(3);
  });
});
