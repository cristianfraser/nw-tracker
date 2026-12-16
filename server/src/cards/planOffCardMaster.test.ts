import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { planCuotas, planRows } from "./purchases.js";

/**
 * A cuota plan lives on a card master: its writers read the plan currency from the card's config
 * row, and only the account's deletion removes that row (with the plans). A plan on an account with
 * no config row is a broken store, which the plan readers refuse naming the plan and the account.
 */
describe("a plan on an account that is not a card master", () => {
  let account = 0;
  let planId = 0;
  beforeAll(() => {
    account = createTempCardMaster({ issuer: "santander", last4: "9620", key: "vitest-plan-off-master" });
    planId = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases
             (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
           VALUES (?, 'A', 'vitest-plan-off-master|plan', '2026-06-30', 90000, 'clp', 3, 'TIENDA EJEMPLO', 'pdf')`
        )
        .run(account).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount_minor, currency, cuota_current, cuota_total)
       VALUES (?, '2026-08-10', 30000, 'clp', 1, 3)`
    ).run(planId);
    // The broken store: the account is no card master any more.
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(account);
  });
  afterAll(() => deleteTempCardMaster(account));

  it("is refused by the readers, naming the plan and the account", () => {
    const message = `plan ${planId} is on account ${account}, which is not a card master`;
    expect(() => planRows([account])).toThrow(message);
    expect(() => planRows()).toThrow(message);
    expect(() => planCuotas([account])).toThrow(/the plan of cuota \d+ is on account \d+, which is not a card master/);
  });
});
