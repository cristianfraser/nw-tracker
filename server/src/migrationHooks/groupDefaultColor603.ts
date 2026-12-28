import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 603";
/** Each table with the columns its mark triggers watched when this migration was written (null: it has none). */
const TABLES: readonly (readonly [string, readonly string[] | null])[] = [
  ["portfolio_groups", ["slug", "kind_slug", "parent_id"]],
  ["liability_groups", null],
];

/** Migration 603: `default_color_rgb` joins the write-log update triggers of the two group tables. */
export function runGroupDefaultColor603(dbi: DatabaseType): void {
  for (const [table, watch] of TABLES) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map((c) => c.name);
    const update = writeLogTriggerSql(table, columns, watch).at(-1);
    if (!update) throw new Error(`${LABEL}: no update trigger for ${table}`);
    reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, LABEL);
  }
}
