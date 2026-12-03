import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 415: the new `card_promotions` table's write-log triggers (the change log the calendar's cache reads). */
export function runCardPromotions415(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('card_promotions')`).all() as { name: string }[]).map((c) => c.name);
  if (columns.length === 0) throw new Error("migration 415: card_promotions does not exist");
  for (const sql of writeLogTriggerSql("card_promotions", columns, null)) dbi.exec(sql);
}
