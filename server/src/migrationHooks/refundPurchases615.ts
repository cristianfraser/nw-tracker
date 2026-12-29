import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 615: the write-log triggers of `card_refund_links`, which went with the table it made again. */
export function runRefundPurchases615(dbi: DatabaseType): void {
  const columns = ["flow_id", "purchase_flow_id", "amount_minor", "currency", "created_at"];
  for (const sql of writeLogTriggerSql("card_refund_links", columns, null)) dbi.exec(sql);
}
