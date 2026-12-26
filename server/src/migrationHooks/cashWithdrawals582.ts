import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 582: the write-log triggers of the new `flow_cash_withdrawals`, and the one that takes the answer back when its
 * link goes (the deposit's bank row was replaced or deleted): kept alone it would say that all of the cash was spent, while
 * the deposit is income again. What was filed on the spent part goes with it. It is the newest trigger of `flow_links`, so
 * it fires before that table's write log, which it neither reads nor changes: the others keep their order.
 */
export function runCashWithdrawals582(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("flow_cash_withdrawals", ["flow_id"], null)) dbi.exec(sql);
  dbi.exec(`CREATE TRIGGER flow_links_cash_withdrawal_ad AFTER DELETE ON flow_links
    WHEN OLD.kind = 'funded_deposit' AND OLD.link_source = 'manual' AND EXISTS (SELECT 1 FROM flow_cash_withdrawals WHERE flow_id = OLD.flow_id) BEGIN
    DELETE FROM flow_parts WHERE flow_id = OLD.flow_id;
    DELETE FROM flow_categories WHERE flow_id = OLD.flow_id;
    DELETE FROM flow_cash_withdrawals WHERE flow_id = OLD.flow_id;
  END`);
}
