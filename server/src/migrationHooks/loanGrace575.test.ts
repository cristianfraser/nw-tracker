import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runLoanGrace575 } from "./loanGrace575.js";
import { runLoanPaymentType570 } from "./loanPaymentType570.js";

const migration = (file: string) => readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8");

it("migration 575 drops the minimum's extra cuotas, keeps the rest, states nothing new, and marks the loan's days on a write", () => {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE currencies (code TEXT PRIMARY KEY);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT);
    CREATE TABLE loan_payments (loan_account_id INTEGER);
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    INSERT INTO accounts VALUES (1);
    INSERT INTO currencies VALUES ('uf');
    INSERT INTO account_roles VALUES (1, 'loan_of', '9');
    INSERT INTO loan_payments VALUES (1);
  `);
  for (const file of ["545_loan_field_statements.sql", "547_loan_terms.sql", "570_loan_payment_type.sql"]) dbi.exec(migration(file));
  runLoanPaymentType570(dbi);
  const insert = dbi.prepare(`INSERT INTO loan_field_statements VALUES (1, ?, 'person', ?, ?, NULL, ?, NULL, '1990-01-01')`);
  insert.run("loan.term_cuotas", null, null, 240);
  const fields = () => dbi.prepare(`SELECT field FROM loan_field_statements ORDER BY field`).pluck().all();
  expect(fields()).toContain("loan.minimum_extra_cuotas");
  dbi.exec(migration("575_loan_grace.sql"));
  runLoanGrace575(dbi);
  expect(fields()).toEqual(["loan.cuota_day", "loan.payment_type", "loan.term_cuotas"]);

  dbi.exec(`DELETE FROM mark_input_changes`);
  insert.run("loan.charged_outside_balance", 0, "uf", null);
  // A change of what is owed: the loan's days, not only the pages.
  expect(dbi.prepare(`SELECT source, account_id, kind FROM mark_input_changes`).raw().all()).toEqual([["loan_field_statements", 1, null]]);
  const choose = (field: string, choice: string | null) => () => dbi.prepare(`INSERT INTO loan_field_statements VALUES (1, ?, 'vitest', NULL, NULL, NULL, ?, ?, '1990-01-01')`).run(field, choice == null ? 1 : null, choice);
  expect(choose("loan.outside_balance_owed", "not_owed")).not.toThrow();
  for (const [field, choice] of [["loan.outside_balance_owed", "fixed"], ["loan.payment_type", "owed"], ["loan.cuota_day", "owed"], ["loan.payment_type", null]] as const) {
    expect(choose(field, choice)).toThrow(/CHECK/);
  }
  expect(() => insert.run("loan.minimum_extra_cuotas", null, null, 3)).toThrow(/CHECK/);
});
