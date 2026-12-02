import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const DECLINED_LINE = "auto:user-declined-auto-category";
const ADDITIONAL_CARD_PREFIX = "auto:additional-card|";

/**
 * Migration 411 hook: machine state leaves the note text. A note line
 * `auto:user-declined-auto-category` becomes `flow_notes.declines_auto_category = 1`, the
 * importer's `auto:additional-card|…` lines go (the plastic is on the card line), and a row left
 * with no text and no mark is deleted. Any such line still in a note afterwards throws. The
 * write-log UPDATE trigger names the table's columns, so it is re-created over them. Pure: no `db`
 * import.
 */
export function runFlowNotesDeclined411(dbi: DatabaseType): void {
  const table = "flow_notes";
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  if (!columns.includes("declines_auto_category")) throw new Error("migration 411: flow_notes has no declines_auto_category column");
  const update = writeLogTriggerSql(table, columns, null).at(-1)!;
  reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, "migration 411");

  const rows = dbi
    .prepare(`SELECT rowid AS rid, notes FROM flow_notes WHERE notes LIKE '%auto:%'`)
    .all() as { rid: number; notes: string }[];
  const write = dbi.prepare(`UPDATE flow_notes SET notes = ?, declines_auto_category = MAX(declines_auto_category, ?) WHERE rowid = ?`);
  for (const r of rows) {
    const lines = String(r.notes).split("\n");
    const declined = lines.some((l) => l.trim() === DECLINED_LINE);
    const kept = lines.filter((l) => l.trim() !== DECLINED_LINE && !l.trim().startsWith(ADDITIONAL_CARD_PREFIX));
    if (kept.length === lines.length) continue;
    write.run(kept.join("\n").trim(), declined ? 1 : 0, r.rid);
  }
  dbi.prepare(`DELETE FROM flow_notes WHERE notes = '' AND declines_auto_category = 0`).run();
  const left = dbi
    .prepare(`SELECT COUNT(*) AS n FROM flow_notes WHERE notes LIKE '%${DECLINED_LINE}%' OR notes LIKE '%${ADDITIONAL_CARD_PREFIX}%'`)
    .get() as { n: number };
  if (left.n > 0) throw new Error(`migration 411: ${left.n} flow_notes rows still carry a machine note line`);
}
