import type { Database as DatabaseType } from "better-sqlite3";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 612: the change triggers of the learned additional plastics, which decide the category of card lines, and the
 * listings already imported, each with the instant of the cupo read beside it. Without them the first old listing sent again
 * would pass for the newest and remove what came after it. Whether one was whole is not on record.
 */
export function runCardDocumentFacts612(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("additional_card_plastics", ["last4"], null)) dbi.exec(sql);
  const reads = dbi
    .prepare(
      `SELECT DISTINCT s.account_id, s.currency, c.observed_at FROM ingest_documents d
       JOIN cc_bank_cupo_captures c ON c.source_file = d.source_ref JOIN cc_bank_cupo_snapshots s ON s.capture_id = c.id
       WHERE d.kind = 'card.unbilled_movements'`
    )
    .all() as { account_id: number; currency: string; observed_at: string }[];
  const insert = dbi.prepare(
    `INSERT INTO card_listing_reads (account_id, currency, read_on, last_read_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, currency, read_on) DO UPDATE SET last_read_at = MAX(last_read_at, excluded.last_read_at)`
  );
  for (const r of reads) {
    const at = new Date(r.observed_at).toISOString();
    insert.run(r.account_id, r.currency, chileDayOf(new Date(at)), at);
  }
}
