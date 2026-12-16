import { minorAmountSql } from "../moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planPurchaseKey } from "../ccExpenseCategories.js";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { planKeyTotalIn, pesoScaledCardThreshold } from "./planScale.js";
import { planRows } from "./purchases.js";

describe("pesoScaledCardThreshold", () => {
  it("states each card threshold in pesos exactly and in a cent currency at a thousandth", () => {
    expect([500, 2000, 10_000].map((n) => pesoScaledCardThreshold(n, "clp"))).toEqual([500, 2000, 10_000]);
    expect([500, 2000, 10_000].map((n) => pesoScaledCardThreshold(n, "usd"))).toEqual([0.5, 2, 10]);
    expect([500, 2000, 10_000].map((n) => pesoScaledCardThreshold(n, "eur"))).toEqual([0.5, 2, 10]);
  });

  it("refuses a currency no card frame is in (the UF, counted in ten-thousandths)", () => {
    expect(() => pesoScaledCardThreshold(500, "uf")).toThrow(/no card threshold scale for UF/);
  });
});

describe("planKeyTotalIn", () => {
  it("states a peso total in whole pesos and a dollar total in cents", () => {
    expect(planKeyTotalIn(84_800, "clp")).toBe(84_800);
    expect(planKeyTotalIn(309.04, "usd")).toBe(30_904);
    expect(planKeyTotalIn(100.2, "usd")).not.toBe(planKeyTotalIn(100.45, "usd"));
  });
});

describe("a peso plan's key from its stored row", () => {
  let card = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: "9610", key: "vitest-plan-scale-key" });
  });
  afterAll(() => deleteTempCardMaster(card));

  it("states whole pesos though the column is REAL (migration 396): never «96300.0»", () => {
    db.prepare(
      `INSERT INTO cc_installment_purchases
         (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
       VALUES (?, 'A', 'vitest-plan-scale-key|plan', '2026-06-30', 96300, 'clp', 3, 'TIENDA EJEMPLO', 'pdf')`
    ).run(card);
    // SQLite stores the amount as a REAL: its text in SQL would carry «.0», so no key is built in SQL.
    expect(db.prepare(`SELECT typeof(${minorAmountSql("total_amount_minor", "currency")}) AS t FROM cc_installment_purchases WHERE account_id = ?`).get(card)).toEqual({ t: "real" });
    const plan = planRows([card])[0]!;
    expect(planPurchaseKey(card, plan)).toBe(`installment-h:${card}:2026-06-30:3:96300:TIENDA EJEMPLO`);
  });
});
