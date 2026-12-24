import type { Database as DatabaseType } from "better-sqlite3";
import { reinstallMovementFlowInsertTrigger } from "./movementFlowTrigger.js";

const LOG = `INSERT INTO mark_input_changes (source, account_id, raw_date, kind) VALUES ('cash_opening_balances', NULL, NULL, 'write');`;

const WATCHED = [
  "id", "account_id", "currency", "first_day", "shortfall_day", "basis", "amount_minor", "movement_id", "manual_amount_minor",
  "manual_acquired_on", "manual_cost_minor", "manual_cost_currency", "broker_amount_minor", "broker_read_day", "detected_at", "closed_by", "closed_at",
];

/**
 * Migration 490: the write-log triggers of `cash_opening_balances`, as `writeLogTriggerSql` built
 * them then (`triggersCurrent.test.ts` compares the text), and the movements flow trigger again,
 * whose kind map the `opening_balance` flow kind joined. Pure: no `db` import.
 */
export function runCashOpeningBalances490(dbi: DatabaseType): void {
  dbi.exec(`CREATE TRIGGER write_log_cash_opening_balances_ai AFTER INSERT ON cash_opening_balances BEGIN\n  ${LOG}\nEND`);
  dbi.exec(`CREATE TRIGGER write_log_cash_opening_balances_ad AFTER DELETE ON cash_opening_balances BEGIN\n  ${LOG}\nEND`);
  dbi.exec(
    `CREATE TRIGGER write_log_cash_opening_balances_au AFTER UPDATE ON cash_opening_balances WHEN (${WATCHED.map((c) => `OLD."${c}" IS NOT NEW."${c}"`).join(" OR ")}) BEGIN\n  ${LOG}\nEND`
  );
  reinstallMovementFlowInsertTrigger(dbi, "migration 490");
}
