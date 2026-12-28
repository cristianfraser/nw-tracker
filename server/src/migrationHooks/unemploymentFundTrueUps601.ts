import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

const TABLE = "unemployment_fund_statement_movements";

/** Migration 601: the true-ups and the contributions on file, read from their notes this once, and the rebuilt table's write log. */
export function runUnemploymentFundTrueUps601(dbi: DatabaseType): void {
  const fund = `m.account_id IN (SELECT id FROM accounts WHERE fund_series_key IS NOT NULL)`;
  dbi.exec(`INSERT INTO ${TABLE} (movement_id, part) SELECT m.id, 'true_up' FROM movements m WHERE ${fund} AND m.note LIKE 'AFC ajuste cartola — saldo %'`);
  const month = `substr(m.note, length('AFC cotización — período ') + 1, 7)`;
  dbi.exec(
    `INSERT OR IGNORE INTO pension_contribution_periods (movement_id, period_month)
     SELECT m.id, ${month} FROM movements m WHERE ${fund} AND m.note LIKE 'AFC cotización — período ____-__ (pago %'`
  );
  for (const sql of writeLogTriggerSql(TABLE, ["movement_id", "part"], null)) dbi.exec(sql);
}
