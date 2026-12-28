import type { Database as DatabaseType } from "better-sqlite3";
import { MOVEMENT_EVIDENCE_TRIGGER_SQL } from "../flows/flowTriggerSpecs.js";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallMovementFlowInsertTrigger } from "./movementFlowTrigger.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 600";
const MERGES = "movement_mirror_merges";
const WATCH = ["transfer_movement_id", "out_occurred_on", "in_occurred_on"];

/**
 * The kind the triggers read from a note until this migration. A leg an undo restored was always
 * `mail_rebuilt` when a mail wrote it: its notice joined the new row after the trigger ran.
 */
const kindOfNote = (note: string) => `CASE
  WHEN ${note} LIKE 'import:cartola|anchor|%' OR ${note} LIKE 'import:cartola|opening|%' THEN 'cartola_anchor'
  WHEN ${note} LIKE 'import:cartola-partial|%' THEN 'daily_listing'
  WHEN ${note} LIKE 'import:cartola|%' THEN 'cartola'
  WHEN ${note} LIKE 'import:santander-mail|%' OR ${note} LIKE 'import:mach-mail|%' OR ${note} LIKE 'import:bancochile-mail|%' THEN 'mail_rebuilt'
  WHEN ${note} LIKE 'import:fintual|%' OR ${note} LIKE 'import:racional%' THEN 'broker_document'
  WHEN ${note} LIKE 'import:buda|%' OR ${note} LIKE 'import:excel|%' OR ${note} LIKE 'import:dap|%' THEN 'legacy_import'
  ELSE 'manual' END`;

const LINE_PESOS = `IIF(m.from_account_id = l.account_id, -m.amount_minor, m.amount_minor)`;

/** Migration 600: the kept legs' documents and the promoted lines' prints, then the movements triggers that read no note. */
export function runMovementEvidenceStated600(dbi: DatabaseType): void {
  for (const side of ["out", "in"]) {
    // A card payment's conversion has no movement on its in side.
    dbi.exec(`UPDATE ${MERGES} SET ${side}_source_kind = ${kindOfNote(`${side}_note`)} WHERE ${side}_movement_id IS NOT NULL`);
    dbi.exec(
      `UPDATE ${MERGES} SET ${side}_document_key = ${side}_note WHERE ${side}_source_kind IN ('cartola', 'cartola_anchor', 'daily_listing')`
    );
  }
  // A transfer matched to its bank line states that line, as every one does from now on.
  dbi.exec(
    `UPDATE flow_evidence SET
       source_kind = IIF(source_kind = 'cartola', 'cartola', 'daily_listing'), authority = IIF(source_kind = 'cartola', authority, 2),
       document_key = IIF(source_kind IN ('cartola', 'daily_listing'), document_key,
         'import:cartola-partial|' || l.bank_day || '|' || (${LINE_PESOS}) || '|' || substr(replace(l.description, '|', '/'), 1, 120) || IIF(l.document_no = '', '', '|doc:' || l.document_no)),
       stated_description = l.description, stated_document_no = l.document_no, stated_on = l.bank_day, stated_amount_minor = ${LINE_PESOS}, stated_currency = m.currency,
       stated_period = IIF(source_kind = 'cartola', substr(document_key, length('import:cartola|') + 1, 7), NULL)
     FROM broker_transfer_lines l JOIN movements m ON m.id = l.movement_id
     WHERE source_table = 'movements' AND source_row_id = m.id`
  );
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(MERGES) as { name: string }[]).map((c) => c.name);
  const name = `write_log_${MERGES}_au`;
  const sql = writeLogTriggerSql(MERGES, columns, WATCH).find((s) => s.startsWith(`CREATE TRIGGER ${name} `));
  if (sql === undefined) throw new Error(`${LABEL}: no builder text for ${name}`);
  reinstallTableTriggersInOrder(dbi, MERGES, { [name]: sql }, LABEL);
  reinstallTableTriggersInOrder(dbi, "movements", { flow_movements_evidence_au: MOVEMENT_EVIDENCE_TRIGGER_SQL }, LABEL);
  reinstallMovementFlowInsertTrigger(dbi, LABEL);
}
