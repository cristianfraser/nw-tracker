/**
 * What document wrote a movement, stated by its writer (migration 600): the kind, authority and
 * document key of the row's evidence. Every write states it (`insertMovement`, `movementWrites.ts`, throws
 * on none); the insert trigger gives a raw INSERT, a test's or a migration's, the evidence of a hand entry.
 * Nothing reads them from the note, which is a person's text.
 *
 * Pure: no `db` import.
 */
import type { Database } from "better-sqlite3";
import { EVIDENCE_COLUMNS } from "./flowTriggerSpecs.js";

/** How far each kind's word goes when two documents state the same money. */
const AUTHORITY = {
  cartola: 3,
  /** The opening balance a cartola import derives. */
  cartola_anchor: 3,
  daily_listing: 2,
  mail_notice: 2,
  mail_rebuilt: 1,
  broker_document: 1,
  legacy_import: 1,
  manual: 1,
} as const;

export type MovementEvidenceKind = keyof typeof AUTHORITY;

export type MovementEvidence = {
  kind: MovementEvidenceKind;
  /** The row's identity in its bank document, by which a row written again finds its flow; null for a document that states none. */
  documentKey: string | null;
  /**
   * The note only words what the row's own columns and records say (its kind, accounts, units, the payment
   * that made it), and differs with the document that was read first. The row then has no description, and
   * lists name it by its type (`isUndescribed`).
   */
  generatedNote?: true;
};

/** A row a person or the app wrote, no document's own line. */
export const APP_EVIDENCE: MovementEvidence = { kind: "manual", documentKey: null };

/** A row the app wrote from records of its own, in its own words. */
export const GENERATED_EVIDENCE: MovementEvidence = { ...APP_EVIDENCE, generatedNote: true };

/** Reads a stored kind; throws on one no writer states. */
export function movementEvidenceKind(text: string): MovementEvidenceKind {
  if (!Object.hasOwn(AUTHORITY, text)) throw new Error(`movement evidence: unknown kind «${text}»`);
  return text as MovementEvidenceKind;
}

/**
 * States the row's document on its evidence row. What an earlier document printed goes with it (the
 * description falls back to the row's note, or to none): a bank document's writer states its listing next.
 */
export function stateMovementEvidence(movementId: number, evidence: MovementEvidence, dbHandle: Database): void {
  const changes = dbHandle
    .prepare(
      `UPDATE flow_evidence SET source_kind = ?, document_key = ?, authority = ?,
         stated_description = IIF(?, '', (SELECT note FROM movements WHERE id = source_row_id)),
         stated_document_no = NULL, stated_period = NULL, stated_branch = NULL, stated_position = NULL
       WHERE source_table = 'movements' AND source_row_id = ?`
    )
    .run(evidence.kind, evidence.documentKey, AUTHORITY[evidence.kind], evidence.generatedNote ? 1 : 0, movementId).changes;
  if (changes !== 1) throw new Error(`movement ${movementId}: ${changes} evidence rows to state its document on`);
}

/** Gives a row whose evidence was kept as history (`keepEvidenceAsHistory`) the evidence of the document that restates it. */
export function insertMovementEvidence(movementId: number, evidence: MovementEvidence, dbHandle: Database): void {
  const changes = dbHandle
    .prepare(
      `INSERT INTO flow_evidence (flow_id, ${EVIDENCE_COLUMNS})
       SELECT flow_id, ?, 'movements', id, ?, occurred_on, amount_minor, currency, IIF(?, '', note), ? FROM movements WHERE id = ?`
    )
    .run(evidence.kind, evidence.documentKey, evidence.generatedNote ? 1 : 0, AUTHORITY[evidence.kind], movementId).changes;
  if (changes !== 1) throw new Error(`movement ${movementId}: no row to state its document on`);
}

/** The document a row's evidence states. */
export function movementEvidenceOf(movementId: number, dbHandle: Database): MovementEvidence {
  const e = dbHandle
    .prepare(`SELECT e.source_kind, e.document_key, e.stated_description = '' AND TRIM(COALESCE(m.note, '')) <> '' AS generated_note
       FROM flow_evidence e JOIN movements m ON m.id = e.source_row_id WHERE e.source_table = 'movements' AND e.source_row_id = ?`)
    .get(movementId) as { source_kind: string; document_key: string | null; generated_note: number | null } | undefined;
  if (!e) throw new Error(`movement ${movementId}: no evidence`);
  return { kind: movementEvidenceKind(e.source_kind), documentKey: e.document_key, ...(e.generated_note === 1 ? { generatedNote: true as const } : {}) };
}
