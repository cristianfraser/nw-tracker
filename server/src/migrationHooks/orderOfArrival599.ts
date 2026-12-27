import type { Database as DatabaseType } from "better-sqlite3";
import { recordBankCounterpart } from "../bankCounterpart.js";
import { refreshMovementFlowSql } from "../flows/movementFlowRefresh.js";

/**
 * Migration 599. A row turned into a transfer, dated again or restated in place kept a flow of what it was: every
 * movement's flow takes its accounts, day and pesos. The transfers a broker's mail wrote before the bank listed their
 * line take the counterpart that line prints, as the ones whose line came first have it.
 */
export function runOrderOfArrival599(dbi: DatabaseType): void {
  dbi.prepare(refreshMovementFlowSql("m.flow_id IS NOT NULL")).run();
  const lines = dbi
    .prepare(
      `SELECT l.movement_id AS id, l.description FROM broker_transfer_lines l
       WHERE NOT EXISTS (SELECT 1 FROM bank_row_counterparts c WHERE c.movement_id = l.movement_id)`
    )
    .all() as { id: number; description: string }[];
  for (const l of lines) recordBankCounterpart(l.id, l.description, dbi);
}
