import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 585";
const TABLE = "flow_categories";

/** Migration 585: `set_by` joins the write-log update trigger. */
export function runFlowCategorySetBy585(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(TABLE) as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql(TABLE, columns, null).at(-1);
  if (!update) throw new Error(`${LABEL}: no update trigger for ${TABLE}`);
  reinstallTableTriggersInOrder(dbi, TABLE, { [`write_log_${TABLE}_au`]: update }, LABEL);
}
