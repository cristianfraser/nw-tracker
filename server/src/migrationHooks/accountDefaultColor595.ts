import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 595";
const TABLE = "accounts";
/** The columns the mark triggers of `accounts` watched when this migration was written. */
const WATCH = ["asset_group_id", "equity_ticker", "fund_series_key", "import_key", "cash_currency"];

/** Migration 595: `default_color_rgb` joins the write-log update trigger of `accounts`. */
export function runAccountDefaultColor595(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(TABLE) as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql(TABLE, columns, WATCH).at(-1);
  if (!update) throw new Error(`${LABEL}: no update trigger for ${TABLE}`);
  reinstallTableTriggersInOrder(dbi, TABLE, { [`write_log_${TABLE}_au`]: update }, LABEL);
}
