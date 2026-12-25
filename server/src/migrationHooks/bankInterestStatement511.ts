import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 511";

/**
 * The credits of the housing savings accounts, classified once from the only thing that told them
 * apart: the label of the spreadsheet they came from, kept in the note. No code reads the note after this.
 */
export function classifySavingsCredits(dbi: DatabaseType): { interest: number; inflation_adjustment: number } {
  const rows = dbi
    .prepare(
      `SELECT m.id, m.note FROM movements m
       JOIN accounts a ON a.id = m.account_id
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE m.flow_kind = 'savings_earnings' AND g.slug LIKE '%\\_\\_cuenta_ahorro_vivienda' ESCAPE '\\'
         AND NOT EXISTS (SELECT 1 FROM movement_interest_parts p WHERE p.movement_id = m.id)
       ORDER BY m.id`
    )
    .all() as { id: number; note: string | null }[];
  const put = dbi.prepare(`INSERT INTO movement_interest_parts (movement_id, part) VALUES (?, ?)`);
  const counts = { interest: 0, inflation_adjustment: 0 };
  for (const r of rows) {
    const label = /^import:excel\|csv\|cash\|ahorro-vivienda\|(Intereses|Abonos)(?:\||$)/.exec(r.note ?? "")?.[1];
    if (!label) throw new Error(`${LABEL}: savings credit ${r.id} is neither «Intereses» nor «Abonos»`);
    const part = label === "Intereses" ? "interest" : "inflation_adjustment";
    put.run(r.id, part);
    counts[part]++;
  }
  return counts;
}

/** Migration 511: the write-log triggers with the new columns, and the savings credits' marks. */
export function runBankInterestStatement511(dbi: DatabaseType): void {
  for (const table of ["term_deposit_periods", "term_deposit_certificates"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map((c) => c.name);
    const update = writeLogTriggerSql(table, columns, null).at(-1);
    if (!update) throw new Error(`${LABEL}: no update trigger for ${table}`);
    reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, LABEL);
  }
  classifySavingsCredits(dbi);
  for (const sql of writeLogTriggerSql("movement_interest_parts", ["movement_id", "part"], null)) dbi.exec(sql);
}
