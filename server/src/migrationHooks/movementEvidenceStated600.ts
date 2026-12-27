import type { Database as DatabaseType } from "better-sqlite3";
import { MOVEMENT_NOTE_TRIGGER_SQL } from "../flows/flowTriggerSpecs.js";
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

/** Migration 600: the kept legs' documents, then the movements triggers that read no note. */
export function runMovementEvidenceStated600(dbi: DatabaseType): void {
  for (const side of ["out", "in"]) {
    // A card payment's conversion has no movement on its in side.
    dbi.exec(`UPDATE ${MERGES} SET ${side}_source_kind = ${kindOfNote(`${side}_note`)} WHERE ${side}_movement_id IS NOT NULL`);
    dbi.exec(
      `UPDATE ${MERGES} SET ${side}_document_key = ${side}_note WHERE ${side}_source_kind IN ('cartola', 'cartola_anchor', 'daily_listing')`
    );
  }
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(MERGES) as { name: string }[]).map((c) => c.name);
  const name = `write_log_${MERGES}_au`;
  const sql = writeLogTriggerSql(MERGES, columns, WATCH).find((s) => s.startsWith(`CREATE TRIGGER ${name} `));
  if (sql === undefined) throw new Error(`${LABEL}: no builder text for ${name}`);
  reinstallTableTriggersInOrder(dbi, MERGES, { [name]: sql }, LABEL);
  reinstallTableTriggersInOrder(dbi, "movements", { flow_movements_evidence_au: MOVEMENT_NOTE_TRIGGER_SQL }, LABEL);
  reinstallMovementFlowInsertTrigger(dbi, LABEL);
}
