/**
 * The last listing that showed each line of a card's open bucket (`card_line_last_listed`): its day, and the newest write
 * order once it was written. A line the bank drops was dropped after that listing, however late the app read the next one,
 * and a charge first seen above that order was not listed beside it (`renamedRelistings.ts`).
 */
import { db } from "../db.js";
import { maxFirstSeenSeq } from "../flows/flowFirstSeen.js";

const upsert = db.prepare(
  `INSERT INTO card_line_last_listed (line_id, listed_on, through_seq, listed_at) SELECT id, @listedOn, @seq, @listedAt FROM cc_statement_lines WHERE id = @id
   ON CONFLICT (line_id) DO UPDATE SET listed_on = excluded.listed_on, through_seq = excluded.through_seq, listed_at = excluded.listed_at
     WHERE excluded.listed_on >= listed_on AND (listed_at IS NULL OR excluded.listed_at >= listed_at)
       AND (listed_on <> excluded.listed_on OR through_seq <> excluded.through_seq OR listed_at IS NOT excluded.listed_at)`
);
const sel = db.prepare(`SELECT listed_on, through_seq, listed_at FROM card_line_last_listed WHERE line_id = ?`);

/** Call it once everything the listing brought is written; it was read at `listedAt`, on the Chile day `listedOn`. */
export function recordLinesListed(lineIds: Iterable<number>, listedOn: string, listedAt: string): void {
  const seq = maxFirstSeenSeq();
  for (const id of new Set(lineIds)) upsert.run({ id, listedOn, seq, listedAt });
}

export function lineLastListed(lineId: number): { listed_on: string; through_seq: number; listed_at: string | null } | null {
  return (sel.get(lineId) as { listed_on: string; through_seq: number; listed_at: string | null } | undefined) ?? null;
}
