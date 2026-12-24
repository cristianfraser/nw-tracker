import { afterAll, describe, expect, it } from "vitest";
import { accountForBankNumber } from "./bankAccountNumbers.js";
import { db } from "./db.js";

const VISTA = { issuer: "santander", product: "demand_deposit" } as const;
const NUMBERS = ["990000000011", "990000000022"];

/** Run in a transaction rolled back: the accounts of other files are neither numbered nor added to. */
function rolledBack(run: () => void): void {
  db.exec("SAVEPOINT bank_numbers");
  try {
    run();
  } finally {
    db.exec("ROLLBACK TO bank_numbers; RELEASE bank_numbers");
  }
}

const vistaIds = () =>
  (db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug = 'cash_eqs__cuenta_vista' ORDER BY a.id`).all() as { id: number }[]).map((r) => r.id);

describe("accountForBankNumber", () => {
  afterAll(() => {
    expect(db.prepare(`SELECT COUNT(*) AS n FROM bank_account_numbers WHERE number LIKE '9900000000%'`).get()).toEqual({ n: 0 });
  });

  it("gives the account with no number its first one, and each further number an account of its own", () => {
    rolledBack(() => {
      const before = vistaIds();
      expect(before).toHaveLength(1);
      const first = accountForBankNumber({ ...VISTA, number: NUMBERS[0]! });
      const second = accountForBankNumber({ ...VISTA, number: NUMBERS[1]! });
      expect(first).toBe(before[0]);
      expect(before).not.toContain(second);
      expect(vistaIds()).toEqual([first, second]);
      expect(accountForBankNumber({ ...VISTA, number: NUMBERS[0]! })).toBe(first);
      expect(accountForBankNumber({ ...VISTA, number: NUMBERS[1]! })).toBe(second);
      expect(db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(second)).toEqual({ name: "Cuenta vista ·0022" });
    });
  });

  it("refuses a number that is another product's account", () => {
    rolledBack(() => {
      accountForBankNumber({ ...VISTA, number: NUMBERS[0]! });
      expect(() => accountForBankNumber({ issuer: "santander", product: "checking", number: NUMBERS[0]! })).toThrow(/is no cuenta_corriente/);
    });
  });
});
