import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { runLoanPaymentType570 } from "./loanPaymentType570.js";

const migration = (file: string) => readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8");

it("migration 570 gives each loan with a ledger what the code used for all, keeps what was stated, and logs writes again", () => {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE currencies (code TEXT PRIMARY KEY);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT);
    CREATE TABLE loan_payments (loan_account_id INTEGER);
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    INSERT INTO accounts VALUES (1), (2), (3);
    INSERT INTO account_roles VALUES (1, 'loan_of', '9'), (2, 'loan_of', '8'), (3, 'loan_of', '7');
    INSERT INTO loan_payments VALUES (1), (1), (2);
  `);
  dbi.exec(migration("545_loan_field_statements.sql"));
  dbi.exec(migration("547_loan_terms.sql"));
  dbi.prepare(`INSERT INTO loan_field_statements VALUES (2, 'loan.term_cuotas', 'vitest_bank', NULL, NULL, NULL, 240, '1990-01-01')`).run();
  dbi.exec(migration("570_loan_payment_type.sql"));
  // An evening in Chile, already the next day in UTC.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-01T01:00:00Z") });
  try {
    runLoanPaymentType570(dbi);
  } finally {
    vi.useRealTimers();
  }
  const of = (id: number) => dbi.prepare(`SELECT field, source, number, choice FROM loan_field_statements WHERE loan_account_id = ? ORDER BY field`).raw().all(id);
  const carried = [
    ["loan.cuota_day", "person", 11, null],
    ["loan.minimum_extra_cuotas", "person", 3, null],
    ["loan.payment_type", "person", null, "variable"],
  ];
  expect(of(1)).toEqual(carried);
  expect(dbi.prepare(`SELECT DISTINCT stated_on FROM loan_field_statements WHERE loan_account_id = 1`).pluck().all()).toEqual(["2026-06-30"]);
  expect(of(2)).toEqual([...carried, ["loan.term_cuotas", "vitest_bank", 240, null]]);
  // No ledger yet: a person states it.
  expect(of(3)).toEqual([]);
  dbi.exec(`DELETE FROM mark_input_changes`);
  dbi.prepare(`UPDATE loan_field_statements SET choice = 'fixed' WHERE loan_account_id = 1 AND field = 'loan.payment_type'`).run();
  expect(dbi.prepare(`SELECT source, kind FROM mark_input_changes`).raw().all()).toEqual([["loan_field_statements", "write"]]);
  expect(() => dbi.prepare(`UPDATE loan_field_statements SET choice = NULL, number = 1 WHERE field = 'loan.payment_type'`).run()).toThrow(/CHECK/);
});
