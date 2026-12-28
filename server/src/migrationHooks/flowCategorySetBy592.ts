import type { Database as DatabaseType } from "better-sqlite3";
import { normalizeMerchantText } from "nw-tracker-contracts";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 592";
const TABLE = "flow_categories";

/** Migration 592: a cleared category is a person's unless the app wrote it; `set_by` joins the write-log update trigger. */
export function runFlowCategorySetBy592(dbi: DatabaseType): void {
  keepClearedCategoriesAPersons(dbi);
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(TABLE) as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql(TABLE, columns, null).at(-1);
  if (!update) throw new Error(`${LABEL}: no update trigger for ${TABLE}`);
  reinstallTableTriggersInOrder(dbi, TABLE, { [`write_log_${TABLE}_au`]: update }, LABEL);
}

/**
 * The empty categories the SQL left as the app's own are a person's unless the app must have written them, or a
 * later match would file again what somebody cleared. The app wrote an empty one on a line whose text names nobody
 * (`isGenericTransferText`), the first time it read it, on that line's own half. Clearing a line by hand empties
 * both halves (spending and deposit), so a line with both empty is taken as cleared. The backfill of the generic
 * merchants emptied both too and cannot be told from it: those stay as they were read until now, closed to a match.
 */
export function keepClearedCategoriesAPersons(dbi: DatabaseType): void {
  const rows = dbi
    .prepare(
      `SELECT c.rowid AS id, c.flow_id, EXISTS (
         SELECT 1 FROM flow_categories o
         WHERE o.flow_id = c.flow_id AND o.piece_seq = c.piece_seq AND o.portion <> c.portion AND o.category_id IS NULL) AS both_empty
       FROM flow_categories c WHERE c.set_by = 'automatic' AND c.category_id IS NULL`
    )
    .all() as { id: number; flow_id: number; both_empty: number }[];
  const texts = dbi.prepare(`SELECT stated_description FROM flow_evidence WHERE flow_id = ? AND source_table = 'movements'`).pluck();
  const listed = new Set((dbi.prepare(`SELECT merchant_key FROM cc_expense_generic_unique_merchants`).pluck().all() as string[]).map((k) => k.trim()));
  const toPerson = dbi.prepare(`UPDATE flow_categories SET set_by = 'person' WHERE rowid = ?`);
  for (const r of rows) {
    const generic = (texts.all(r.flow_id) as (string | null)[]).some((t) => isGenericTransferText(t, listed));
    if (!generic || r.both_empty === 1) toPerson.run(r.id);
  }
}

/** Words of a bank's transfer text that name nobody. */
const BOILERPLATE = new Set(
  "A AL BANCO BANCOS BCO DE E EL EN INTERNET LA LAS LOS MISMO O OTRO OTROS TERCERO TERCEROS TRANSF TRANSFERENCIA Y 3O 3RO".split(" ")
);

/** `isGenericTransferMerchantKey` (`ccExpenseCategories.ts`) as it was when the app wrote these rows. */
function isGenericTransferText(text: string | null, listed: ReadonlySet<string>): boolean {
  const key = normalizeMerchantText(text).trim();
  if (!key) return false;
  if (listed.has(key) || /CARGO\s+MERCADO\s+CAPITALES/.test(key) || /^TRANSF\.?\s*INTERNET\s+A\s+3O?\s+MISMO\s+BCO$/.test(key)) return true;
  const tail = /^(?:TRANSFERENCIA|TRANSF)(?:\.?\s+(.+))?$/.exec(key);
  if (!tail) return false;
  if (/\d{3,}/.test(tail[1] ?? "")) return false;
  return (tail[1] ?? "")
    .split(/\s+/)
    .map((w) => w.replace(/[^A-ZÁÉÍÓÚÑ0-9]/gi, "").toUpperCase())
    .every((w) => w.length < 3 || BOILERPLATE.has(w));
}
