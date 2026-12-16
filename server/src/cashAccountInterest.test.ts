import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { foreignCashInterestThroughDate } from "./cashAccountInterest.js";

describe("cash interest net of fees", () => {
  let accountId = 0;

  afterEach(() => {
    if (accountId) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(accountId);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
      accountId = 0;
    }
  });

  function createAccount(): number {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as {
      id: number;
    };
    accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key)
           VALUES (?, 'vitest cash interest', 'vitest', 'vitest-cash-interest')`
        )
        .run(group.id).lastInsertRowid
    );
    return accountId;
  }

  it("USD: interest minus commissions with the positive single-leg convention", () => {
    const id = createAccount();
    const ins = db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind)
       VALUES (?, ?, 'usd', ?, 'vitest', ?)`
    );
    ins.run(id, 1000, "2099-02-01", "savings_earnings");
    ins.run(id, 400, "2099-02-18", "cash_fee"); // USD single-leg rows stored positive, kind carries direction
    expect(foreignCashInterestThroughDate(id, "2099-12-31", "usd")).toBe(6);
  });
});
