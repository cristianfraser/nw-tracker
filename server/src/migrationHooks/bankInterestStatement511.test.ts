import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { classifySavingsCredits } from "./bankInterestStatement511.js";

function ledger(notes: (string | null)[]) {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE asset_groups (id INTEGER PRIMARY KEY, slug TEXT);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, asset_group_id INTEGER);
    CREATE TABLE movements (id INTEGER PRIMARY KEY, account_id INTEGER, flow_kind TEXT, note TEXT);
    CREATE TABLE movement_interest_parts (movement_id INTEGER PRIMARY KEY, part TEXT);
    INSERT INTO asset_groups VALUES (1, 'cash_eqs__cuenta_ahorro_vivienda'), (2, 'cash_eqs__dap');
    INSERT INTO accounts VALUES (1, 1), (2, 2);
    INSERT INTO movements VALUES (100, 2, 'savings_earnings', 'import:dap|interes'), (101, 1, NULL, 'a deposit');
  `);
  for (const note of notes) dbi.prepare(`INSERT INTO movements (account_id, flow_kind, note) VALUES (1, 'savings_earnings', ?)`).run(note);
  return dbi;
}

it("migration 511 marks each savings credit by its spreadsheet label, and refuses one with none", () => {
  const prefix = "import:excel|csv|cash|ahorro-vivienda|";
  const dbi = ledger([`${prefix}Abonos`, `${prefix}Intereses`]);
  expect(classifySavingsCredits(dbi)).toEqual({ interest: 1, inflation_adjustment: 1 });
  expect(dbi.prepare(`SELECT part FROM movement_interest_parts ORDER BY movement_id`).all()).toEqual([{ part: "inflation_adjustment" }, { part: "interest" }]);
  expect(() => classifySavingsCredits(ledger([`${prefix}Otro`]))).toThrow(/neither/);
  expect(() => classifySavingsCredits(ledger([null]))).toThrow(/neither/);
});
