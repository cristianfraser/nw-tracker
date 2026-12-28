/**
 * The last listing that showed each line of a card's open bucket (`card_line_last_listed`): its day, and the newest write
 * order once it was written. A line the bank drops was dropped after that listing, however late the app read the next one,
 * and a charge first seen above that order was not listed beside it (`renamedRelistings.ts`).
 */
import { db } from "../db.js";
import { maxFirstSeenSeq } from "../flows/flowFirstSeen.js";

const upsert = db.prepare(
  `INSERT INTO card_line_last_listed (line_id, listed_on, through_seq) SELECT id, ?, ? FROM cc_statement_lines WHERE id = ?
   ON CONFLICT (line_id) DO UPDATE SET listed_on = excluded.listed_on, through_seq = excluded.through_seq
     WHERE excluded.listed_on >= listed_on AND (listed_on <> excluded.listed_on OR through_seq <> excluded.through_seq)`
);
const sel = db.prepare(`SELECT listed_on, through_seq FROM card_line_last_listed WHERE line_id = ?`);

/** Call it once everything the listing brought is written; `listedOn` is the Chile day it was read. */
export function recordLinesListed(lineIds: Iterable<number>, listedOn: string): void {
  const seq = maxFirstSeenSeq();
  for (const id of new Set(lineIds)) upsert.run(listedOn, seq, id);
}

export function lineLastListed(lineId: number): { listed_on: string; through_seq: number } | null {
  return (sel.get(lineId) as { listed_on: string; through_seq: number } | undefined) ?? null;
}
