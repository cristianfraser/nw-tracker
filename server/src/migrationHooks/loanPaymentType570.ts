import type { Database as DatabaseType } from "better-sqlite3";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** What the code applied to every loan before this migration, and no row held. */
const CUOTA_DAY = 11;
const MINIMUM_EXTRA_CUOTAS = 3;

/**
 * Migration 570: each loan with a ledger keeps being computed as it was, now by its own data and as a
 * person's statement: a variable payment, its cuota's day and the extra cuotas of its minimum. What is
 * already stated stays.
 */
export function runLoanPaymentType570(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('loan_field_statements')`).all() as { name: string }[]).map((c) => c.name);
  for (const sql of writeLogTriggerSql("loan_field_statements", columns, null)) dbi.exec(sql);

  const loans = dbi
    .prepare(
      `SELECT r.account_id AS id FROM account_roles r
       WHERE r.role = 'loan_of' AND EXISTS (SELECT 1 FROM loan_payments p WHERE p.loan_account_id = r.account_id)`
    )
    .all() as { id: number }[];
  const put = dbi.prepare(
    `INSERT INTO loan_field_statements (loan_account_id, field, source, number, choice, stated_on) VALUES (?, ?, 'person', ?, ?, ?)
     ON CONFLICT (loan_account_id, field, source) DO NOTHING`
  );
  const today = chileCalendarTodayYmd();
  for (const { id } of loans) {
    put.run(id, "loan.payment_type", null, "variable", today);
    put.run(id, "loan.cuota_day", CUOTA_DAY, null, today);
    put.run(id, "loan.minimum_extra_cuotas", MINIMUM_EXTRA_CUOTAS, null, today);
  }
}
