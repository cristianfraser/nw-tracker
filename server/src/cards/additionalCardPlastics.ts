/**
 * What the card documents prove about additional cards (`ccAdditionalCardLine.ts` reads it).
 *
 * A listing row marked «additional» and the statement line that bills it are one purchase, found by
 * the card's own one-to-one matching, whichever document came first: the statement line's plastic
 * is then an additional card's. Nothing else teaches one: a plastic a statement merely prints may
 * be the holder's own older or newer one.
 */
import { UNNAMED_ADDITIONAL_CARD, additionalCardLast4s, isAdditionalCardExpenseLine } from "../ccAdditionalCardLine.js";
import { additionalCardOriginForAccount, applyAdditionalCardNoCuentaForLine } from "../ccAdditionalCardExpenseMatch.js";
import { db } from "../db.js";
import { noteCardLineWritten } from "./lineWriteSession.js";

/** A purchase both documents show: what the listing called its plastic, and the statement line's. */
export type AdditionalPlasticEvidence = {
  /** The plastic the listing's line was stored under (the unnamed one, or the additional card then in use). */
  listed: string | null;
  /** The plastic the statement prints it under, and the statement's own. */
  billed: string | null;
  primary: string | null;
};

const selPlastic = db.prepare(
  `SELECT l.origin_card_last4 AS billed, s.card_last4 AS "primary" FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
);

/** The plastic a card line is under, and its statement's own; null for a line not on file. */
export function plasticOfCardLine(lineId: number): Pick<AdditionalPlasticEvidence, "billed" | "primary"> | null {
  return (selPlastic.get(lineId) as Pick<AdditionalPlasticEvidence, "billed" | "primary"> | undefined) ?? null;
}

const insPlastic = db.prepare(`INSERT OR IGNORE INTO additional_card_plastics (last4) VALUES (?)`);
const ownPlastic = db.prepare(
  `SELECT 1 FROM cc_statements WHERE card_last4 = @last4 UNION ALL SELECT 1 FROM credit_card_account_config WHERE card_last4 = @last4 LIMIT 1`
);
const linesOf = db.prepare(
  `SELECT l.id, s.account_id, l.origin_card_last4 AS origin, s.card_last4 AS card FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id WHERE l.origin_card_last4 = ? ORDER BY l.id`
);
const nameLines = db.prepare(
  `UPDATE cc_statement_lines SET origin_card_last4 = ? WHERE origin_card_last4 = ? AND statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`
);
const nameAnnulled = db.prepare(`UPDATE cc_annulled_purchases SET origin_card_last4 = ? WHERE origin_card_last4 = ? AND account_id = ?`);

/**
 * Learns the plastics `evidence` proves, files the lines already on file under them as the
 * additional card's, and names the lines of this card stored before its plastic was known. Call it
 * inside the card's write, once its lines are written.
 */
export function learnAdditionalPlastics(accountId: number, evidence: readonly AdditionalPlasticEvidence[]): void {
  for (const e of evidence) {
    const last4 = e.billed;
    if (last4 == null || !/^\d{4}$/.test(last4) || last4 === e.primary) continue;
    if (!isAdditionalCardExpenseLine(e.listed, e.primary) || additionalCardLast4s().includes(last4)) continue;
    if (ownPlastic.get({ last4 }) != null) continue;
    insPlastic.run(last4);
    for (const l of linesOf.all(last4) as { id: number; account_id: number; origin: string; card: string | null }[]) {
      applyAdditionalCardNoCuentaForLine({ accountId: l.account_id, statementLineId: l.id, originCardLast4: l.origin, primaryCardLast4: l.card });
    }
    noteCardLineWritten(accountId);
  }
  const inUse = additionalCardOriginForAccount(accountId);
  if (inUse === UNNAMED_ADDITIONAL_CARD) return;
  const named = nameLines.run(inUse, UNNAMED_ADDITIONAL_CARD, accountId).changes + nameAnnulled.run(inUse, UNNAMED_ADDITIONAL_CARD, accountId).changes;
  if (named > 0) noteCardLineWritten(accountId);
}
