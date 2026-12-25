import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const TABLE = "movement_mirror_merges";
const WATCH = ["transfer_movement_id", "out_occurred_on", "in_occurred_on"];

/** Migration 501: the update write log of `movement_mirror_merges` also watches the new `automatic` column. */
export function runAutomaticMirrorPairs501(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(TABLE) as { name: string }[]).map((c) => c.name);
  const name = `write_log_${TABLE}_au`;
  const sql = writeLogTriggerSql(TABLE, columns, WATCH).find((s) => s.startsWith(`CREATE TRIGGER ${name} `));
  if (sql === undefined) throw new Error(`migration 501: no builder text for ${name}`);
  reinstallTableTriggersInOrder(dbi, TABLE, { [name]: sql }, "migration 501");
}
