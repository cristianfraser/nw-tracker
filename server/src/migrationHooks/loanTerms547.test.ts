import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { db } from "../db.js";
import { runLoanTerms547 } from "./loanTerms547.js";

const migration = (file: string) => readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8");

/** The tables the migration touches, as migration 546 left them. */
function before(loans: number, ratePct: number | null) {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE currencies (code TEXT PRIMARY KEY);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT);
    CREATE TABLE loan_payments (loan_account_id INTEGER);
    CREATE TABLE benchmarks (slug TEXT PRIMARY KEY, rate_pct REAL);
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    INSERT INTO benchmarks VALUES ('uf', 0);
  `);
  dbi.exec(migration("545_loan_field_statements.sql"));
  if (ratePct != null) dbi.prepare(`INSERT INTO benchmarks VALUES ('mortgage', ?)`).run(ratePct);
  for (let id = 1; id <= loans; id++) {
    dbi.prepare(`INSERT INTO accounts VALUES (?)`).run(id);
    dbi.prepare(`INSERT INTO account_roles VALUES (?, 'loan_of', '9')`).run(id);
    dbi.prepare(`INSERT INTO loan_payments VALUES (?)`).run(id);
  }
  return dbi;
}

describe("migration 547", () => {
  it("gives each loan the rate the mortgage benchmark held, keeps what was typed, and drops that row", () => {
    const dbi = before(2, 6.5);
    dbi.prepare(`INSERT INTO loan_field_statements VALUES (2, 'loan.term_cuotas', 'person', NULL, NULL, NULL, 240, '1990-01-01')`).run();
    dbi.exec(migration("547_loan_terms.sql"));
    // An evening in Chile, already the next day in UTC.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-01T01:00:00Z") });
    try {
      runLoanTerms547(dbi);
    } finally {
      vi.useRealTimers();
    }
    const of = (id: number) =>
      dbi.prepare(`SELECT field, number FROM loan_field_statements WHERE loan_account_id = ? AND source = 'person' ORDER BY field`).raw().all(id);
    expect(of(1)).toEqual([["loan.annual_rate", 0.065], ["loan.life_insurance_factor", expect.any(Number)], ["loan.term_cuotas", 360]]);
    expect(of(2)[2]).toEqual(["loan.term_cuotas", 240]);
    expect(dbi.prepare(`SELECT DISTINCT stated_on FROM loan_field_statements WHERE loan_account_id = 1`).pluck().all()).toEqual(["2026-06-30"]);
    expect(dbi.prepare(`SELECT slug FROM benchmarks`).pluck().all()).toEqual(["uf"]);
    dbi.exec(`DELETE FROM mark_input_changes`);
    dbi.prepare(`UPDATE loan_field_statements SET stated_on = '1990-01-02'`).run();
    expect(dbi.prepare(`SELECT COUNT(*) FROM mark_input_changes`).pluck().get()).toBe(0);
    dbi.prepare(`UPDATE loan_field_statements SET number = 0.05 WHERE loan_account_id = 1 AND field = 'loan.annual_rate'`).run();
    expect(dbi.prepare(`SELECT source, kind FROM mark_input_changes`).raw().all()).toEqual([["loan_field_statements", "write"]]);
  });

  it("states nothing without a loan, and stops when a loan's rate is nowhere", () => {
    const run = (dbi: Database.Database) => {
      dbi.exec(migration("547_loan_terms.sql"));
      runLoanTerms547(dbi);
      return dbi.prepare(`SELECT COUNT(*) FROM loan_field_statements`).pluck().get();
    };
    expect(run(before(0, 6.5))).toBe(0);
    expect(() => run(before(1, null))).toThrow(/no mortgage benchmark/);
  });

  it("leaves a new database with no mortgage rate at all", () => {
    expect(db.prepare(`SELECT slug FROM benchmarks WHERE slug = 'mortgage'`).get()).toBeUndefined();
  });
});
