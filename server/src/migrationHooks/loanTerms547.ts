import type { Database as DatabaseType } from "better-sqlite3";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** What the code applied to every loan before this migration, and no row held. */
const LIFE_INSURANCE_FACTOR = 0.00003961;
const TERM_CUOTAS = 360;

/**
 * Migration 547: each loan with a ledger keeps the figures it was computed by, now as its own data and
 * as a person's statement (a lender's word replaces it, and it can be corrected on the loan's page).
 * The rate is the one stored in the `mortgage` benchmark; the term and the insurance factor were
 * constants in the code and are here only for this carry-over. What is already stated stays.
 */
export function runLoanTerms547(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('loan_field_statements')`).all() as { name: string }[]).map((c) => c.name);
  for (const sql of writeLogTriggerSql("loan_field_statements", columns, null)) dbi.exec(sql);

  const loans = dbi
    .prepare(
      `SELECT r.account_id AS id FROM account_roles r
       WHERE r.role = 'loan_of' AND EXISTS (SELECT 1 FROM loan_payments p WHERE p.loan_account_id = r.account_id)`
    )
    .all() as { id: number }[];
  if (loans.length > 0) {
    const benchmark = dbi.prepare(`SELECT rate_pct FROM benchmarks WHERE slug = 'mortgage'`).get() as { rate_pct: number } | undefined;
    if (!benchmark) throw new Error("migration 547: a loan is on file and no mortgage benchmark says the rate it was computed by");
    const put = dbi.prepare(
      `INSERT INTO loan_field_statements (loan_account_id, field, source, number, stated_on) VALUES (?, ?, 'person', ?, ?)
       ON CONFLICT (loan_account_id, field, source) DO NOTHING`
    );
    const today = chileCalendarTodayYmd();
    for (const { id } of loans) {
      put.run(id, "loan.annual_rate", benchmark.rate_pct / 100, today);
      put.run(id, "loan.life_insurance_factor", LIFE_INSURANCE_FACTOR, today);
      put.run(id, "loan.term_cuotas", TERM_CUOTAS, today);
    }
  }
  dbi.prepare(`DELETE FROM benchmarks WHERE slug = 'mortgage'`).run();
}
