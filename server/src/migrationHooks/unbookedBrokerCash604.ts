import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 604";
const UNBOOKED_COLUMNS = ["id", "broker", "document_kind", "document_key", "flow_kind", "occurred_on", "currency", "direction", "amount_minor"];
/** What the mark triggers of `cc_annulled_purchases` watched when this migration was written. */
const ANNULLED_WATCH = ["account_id", "currency", "amount_minor", "purchase_date", "annulled_on", "bank_credit"];

/** Migration 604: the write triggers of `broker_unbooked_cash`, and the new columns in the update trigger of `cc_annulled_purchases`. */
export function runUnbookedBrokerCash604(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("broker_unbooked_cash", UNBOOKED_COLUMNS, null)) dbi.exec(sql);
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('cc_annulled_purchases') ORDER BY cid`).all() as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql("cc_annulled_purchases", columns, ANNULLED_WATCH).at(-1);
  if (!update) throw new Error(`${LABEL}: no update trigger for cc_annulled_purchases`);
  reinstallTableTriggersInOrder(dbi, "cc_annulled_purchases", { write_log_cc_annulled_purchases_au: update }, LABEL);
}
