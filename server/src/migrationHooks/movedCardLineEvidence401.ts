import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Migration 401 hook: a card line's evidence and flow state its own money.
 *
 * The card-line insert triggers (`flow_cc_statement_lines_ai`, migration 319) state a line's evidence
 * and flow in its STATEMENT's currency: its amount when the line is in that currency, else 0. A
 * dollar line filed on the one-per-month peso bucket before migration 400 was therefore stated as
 * «0 pesos», its flow too, and a dollar credit's flow read as a charge (the trigger's sign test saw
 * 0). Migration 400 moved those lines to the dollar bucket by `statement_id`; the flow triggers fire
 * on insert and delete only, so the moved lines kept that shape, while a line written since states
 * its dollars.
 *
 * For every line whose live evidence states another currency than its statement's (the shape the
 * move left; an evidence that states the line's currency and another amount is another matter and
 * is not touched here), the evidence is
 * restated and the flow refreshed by the statements the app's own restate path runs
 * (`restateCardLineRow` → `refreshFlowFromEvidence`): the flow's day, amount, currency and
 * description from its best live line evidence. The flow's direction (from / to account and party)
 * is set as the insert trigger sets it, from the sign of that evidence's line, on a flow that records
 * card lines only. The flow keeps its id,
 * kind, arrival stamp, event time, category, note, big group and links (all keyed on the flow).
 *
 * Scoped by the condition, not by ids, so it is correct on any database (a fresh one has nothing to
 * restate). Throws, rolling back, when a line is still in another currency than its statement's
 * (migration 400's invariant), when an affected flow holds pieces (their amounts are in the flow's
 * currency, which this would change), or when anything is left unstated. The SQL is frozen here as
 * the triggers and `refreshFlowFromEvidence` stood at 401. Pure: takes the handle. Idempotent.
 */
export function runMovedCardLineEvidence401(dbi: DatabaseType): { lines: number; flows: number } {
  const mixed = dbi
    .prepare(`SELECT COUNT(*) AS n FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.currency <> s.currency`)
    .get() as { n: number };
  if (mixed.n > 0) throw new Error(`migration 401: ${mixed.n} card line(s) in another currency than their statement's (migration 400 left them)`);

  // What the insert trigger states for the line as it is filed now.
  const STATED_AMOUNT = `(CASE WHEN l.currency = s.currency THEN l.amount ELSE 0 END)`;
  const affectedSql = `
    SELECT e.id AS evidence_id, l.id AS line_id, l.flow_id, ${STATED_AMOUNT} AS amount, s.currency
    FROM cc_statement_lines l
    JOIN cc_statements s ON s.id = l.statement_id
    JOIN flow_evidence e ON e.source_table = 'cc_statement_lines' AND e.source_row_id = l.id
    WHERE e.stated_currency IS NOT s.currency
    ORDER BY l.id`;
  const affected = dbi.prepare(affectedSql).all() as { evidence_id: number; line_id: number; flow_id: number; amount: number | null; currency: string }[];
  if (affected.length === 0) return { lines: 0, flows: 0 };

  const flows = [...new Set(affected.map((a) => a.flow_id))];
  const pieces = dbi.prepare(`SELECT COUNT(*) AS n FROM flow_parts WHERE flow_id = ?`);
  for (const f of flows) {
    const n = (pieces.get(f) as { n: number }).n;
    if (n > 0) throw new Error(`migration 401: flow ${f} holds ${n} piece(s) in its currency; restating its money would change what they mean`);
  }

  const restate = dbi.prepare(`UPDATE flow_evidence SET stated_amount = ?, stated_currency = ? WHERE id = ?`);
  for (const a of affected) restate.run(a.amount, a.currency, a.evidence_id);

  // `refreshFlowFromEvidence` as it stood at 401.
  const best = dbi.prepare(
    `SELECT source_row_id, stated_on, stated_amount, stated_currency, stated_description FROM flow_evidence
     WHERE flow_id = ? AND source_table = 'cc_statement_lines' AND stated_on IS NOT NULL AND stated_amount IS NOT NULL
     ORDER BY authority DESC, id DESC LIMIT 1`
  );
  const refresh = dbi.prepare(`UPDATE flows SET occurred_on = ?, amount = abs(?), currency = COALESCE(?, currency), description = ? WHERE id = ?`);
  // The insert trigger's direction: a credit flows from the unknown party into the card, a charge out of it.
  const accountOf = dbi.prepare(`SELECT s.account_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`);
  const unknownParty = dbi.prepare(`SELECT id FROM outside_parties WHERE source = 'system' AND name_key = 'unknown'`).get() as { id: number } | undefined;
  if (!unknownParty) throw new Error(`migration 401: the system party «unknown» is missing`);
  const otherEvidence = dbi.prepare(
    `SELECT COUNT(*) AS n FROM flow_evidence WHERE flow_id = ? AND source_table <> 'cc_statement_lines' AND source_table NOT LIKE 'restated:%'`
  );
  const direct = dbi.prepare(`UPDATE flows SET from_account_id = ?, to_account_id = ?, from_party_id = ?, to_party_id = ? WHERE id = ?`);
  for (const f of flows) {
    const b = best.get(f) as
      | { source_row_id: number; stated_on: string; stated_amount: number; stated_currency: string | null; stated_description: string | null }
      | undefined;
    if (!b) continue;
    refresh.run(b.stated_on, b.stated_amount, b.stated_currency, b.stated_description, f);
    // A flow that also records another table's row (a movement) keeps its direction: it is not the line's alone.
    if ((otherEvidence.get(f) as { n: number }).n > 0) continue;
    const account = (accountOf.get(b.source_row_id) as { account_id: number }).account_id;
    if (b.stated_amount < 0) direct.run(null, account, unknownParty.id, null, f);
    else direct.run(account, null, null, unknownParty.id, f);
  }

  const left = dbi.prepare(affectedSql).all();
  if (left.length > 0) throw new Error(`migration 401: ${left.length} card line evidence row(s) still state other money than their line`);
  console.log(`[migration 401] card lines restated: ${affected.length} evidence row(s), ${flows.length} flow(s)`);
  return { lines: affected.length, flows: flows.length };
}
