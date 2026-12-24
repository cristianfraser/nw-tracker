import type { Database as DatabaseType } from "better-sqlite3";
import { reinstallMovementFlowInsertTrigger } from "./movementFlowTrigger.js";

const LOG = `INSERT INTO mark_input_changes (source, account_id, raw_date, kind) VALUES ('position_opening_holdings', NULL, NULL, 'write');`;

const WATCHED = [
  "id", "account_id", "cash_account_id", "known_from_day", "basis", "units", "movement_id", "manual_units",
  "manual_acquired_on", "manual_cost_minor", "manual_cost_currency", "broker_units", "broker_read_day", "detected_at", "closed_by", "closed_at",
];

/**
 * Migration 510: the write-log triggers of `position_opening_holdings`, as `writeLogTriggerSql`
 * built them then (`triggersCurrent.test.ts` compares the text), and the movements flow trigger
 * again, whose kind map the `opening_units` flow kind joined. Pure: no `db` import.
 */
export function runPositionOpeningHoldings510(dbi: DatabaseType): void {
  dbi.exec(`CREATE TRIGGER write_log_position_opening_holdings_ai AFTER INSERT ON position_opening_holdings BEGIN\n  ${LOG}\nEND`);
  dbi.exec(`CREATE TRIGGER write_log_position_opening_holdings_ad AFTER DELETE ON position_opening_holdings BEGIN\n  ${LOG}\nEND`);
  dbi.exec(
    `CREATE TRIGGER write_log_position_opening_holdings_au AFTER UPDATE ON position_opening_holdings WHEN (${WATCHED.map((c) => `OLD."${c}" IS NOT NEW."${c}"`).join(" OR ")}) BEGIN\n  ${LOG}\nEND`
  );
  reinstallMovementFlowInsertTrigger(dbi, "migration 510");
}
