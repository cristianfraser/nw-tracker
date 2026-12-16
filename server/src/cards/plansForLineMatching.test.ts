import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { plansForLineMatchingOnFile } from "./purchases.js";

/**
 * The plans the line matchers read carry what the statements printed for them: every distinct
 * indexed cuota (never a 00/N preamble or an unindexed summary row) and the issuer's split rule.
 */
describe("plansForLineMatchingOnFile", () => {
  let card = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: "9701", key: "vitest-plans-matching" });
    const planId = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
           VALUES (?, 'A', 'vitest-plans-matching', '2036-03-02', 60002, 'clp', 6, 'VITEST TIENDA', 'pdf')`
        )
        .run(card).lastInsertRowid
    );
    const pay = db.prepare(
      `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount_minor, currency, cuota_current, cuota_total) VALUES (?, ?, ?, 'clp', ?, 6)`
    );
    pay.run(planId, "2036-03-10", 60_003, 0);
    pay.run(planId, "2036-04-10", 10_001, 1);
    pay.run(planId, "2036-05-10", 10_001, 2);
    pay.run(planId, "2036-06-10", 9_000, null);
  });
  afterAll(() => deleteTempCardMaster(card));

  it("carries the plan's distinct printed cuotas and its issuer's split", () => {
    const [p] = plansForLineMatchingOnFile(card);
    expect(p!.printed_cuotas).toEqual([10_001]);
    expect(p!.cuota_split).toEqual({ split: "round_half_up_last_absorbs", evidenced: true });
  });
});
