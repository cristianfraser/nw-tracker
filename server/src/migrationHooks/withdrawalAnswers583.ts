import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 583: the write-log triggers of `flow_withdrawal_answers`, and the trigger that takes an answer back when one of
 * its links goes, in place of migration 582's, which knew only a cash withdrawal with one link. An answer is taken back
 * whole: its other links go too and, of a cash withdrawal, what was filed on the spent part. The row stays, marked. Who
 * changes an answer on purpose takes the row off first (`capitalReturnAnswers.ts`). A database that ran 582 before its hook
 * had that trigger has none to drop. The new one is the newest trigger of
 * `flow_links`, as 582's was, so the others keep their order.
 */
export function runWithdrawalAnswers583(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("flow_withdrawal_answers", ["flow_id", "state"], null)) dbi.exec(sql);
  dbi.exec(`DROP TRIGGER IF EXISTS flow_links_cash_withdrawal_ad`);
  dbi.exec(`CREATE TRIGGER flow_links_withdrawal_answer_ad AFTER DELETE ON flow_links
    WHEN OLD.kind = 'funded_deposit' AND OLD.link_source = 'manual' AND EXISTS (SELECT 1 FROM flow_withdrawal_answers WHERE flow_id = OLD.flow_id AND state = 'stands') BEGIN
    UPDATE flow_withdrawal_answers SET state = 'taken_back' WHERE flow_id = OLD.flow_id;
    DELETE FROM flow_links WHERE flow_id = OLD.flow_id AND kind = 'funded_deposit' AND link_source = 'manual';
    DELETE FROM flow_parts WHERE flow_id = OLD.flow_id AND EXISTS (SELECT 1 FROM flow_cash_withdrawals WHERE flow_id = OLD.flow_id);
    DELETE FROM flow_categories WHERE flow_id = OLD.flow_id AND EXISTS (SELECT 1 FROM flow_cash_withdrawals WHERE flow_id = OLD.flow_id);
    DELETE FROM flow_cash_withdrawals WHERE flow_id = OLD.flow_id;
  END`);
}
