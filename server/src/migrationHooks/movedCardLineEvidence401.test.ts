import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { runMovedCardLineEvidence401 } from "./movedCardLineEvidence401.js";

/**
 * Migration 401: a dollar line moved by migration 400 off the peso bucket kept the evidence and flow
 * the insert trigger wrote while it sat there («0 pesos», a credit read as a charge); the hook
 * restates them as the trigger states the line now.
 */
describe("migration 401 hook: a card line's evidence and flow state its own money", () => {
  let accountId = 0;
  let bucket = 0;
  beforeEach(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: "7399", key: "vitest-line-evidence-401" });
    bucket = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, 'santander', 'import:web-paste|open|2031-04|usd', '20/04/2031', '7399', 'compact', 'usd')`
        )
        .run(accountId).lastInsertRowid
    );
  });
  afterEach(() => deleteTempCardMaster(accountId));

  /** A dollar line as 400 left it: evidence and flow stated as zero pesos, a charge's direction. */
  const legacyLine = (merchant: string, amount: number): { id: number; flow: number } => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
           VALUES (?, '05/04/2031', ?, ?, 'usd', 0, ?, ?, 'vitest')`
        )
        .run(bucket, merchant, amount, `vitest-401-${merchant}`, `web:vitest-401-${merchant}`).lastInsertRowid
    );
    const flow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
    db.prepare(`UPDATE flow_evidence SET stated_amount = 0, stated_currency = 'clp' WHERE source_table = 'cc_statement_lines' AND source_row_id = ?`).run(id);
    db.prepare(
      `UPDATE flows SET amount = 0, currency = 'clp', from_account_id = ?, to_account_id = NULL, from_party_id = NULL,
         to_party_id = (SELECT id FROM outside_parties WHERE source = 'system' AND name_key = 'unknown') WHERE id = ?`
    ).run(accountId, flow);
    return { id, flow };
  };
  const flowOf = (flow: number) =>
    db.prepare(`SELECT amount, currency, from_account_id, to_account_id, from_party_id IS NOT NULL AS from_party, to_party_id IS NOT NULL AS to_party FROM flows WHERE id = ?`).get(flow);
  const evidenceOf = (line: number) =>
    db.prepare(`SELECT stated_amount, stated_currency FROM flow_evidence WHERE source_table = 'cc_statement_lines' AND source_row_id = ?`).get(line);

  it("restates a charge and a credit in their dollars, the credit flowing into the card, keeping the flow", () => {
    const charge = legacyLine("CLOUD 401", 12.5);
    const credit = legacyLine("ABONO DE DIVISAS", -40);
    db.prepare(
      `INSERT INTO flow_first_seen (flow_id, first_seen_on, first_seen_at, first_seen_seq)
       VALUES (?, '2031-04-05', '2031-04-05T12:00:00.000Z', (SELECT COALESCE(MAX(first_seen_seq), 0) + 1 FROM flow_first_seen))
       ON CONFLICT(flow_id) DO UPDATE SET first_seen_at = excluded.first_seen_at`
    ).run(charge.flow);
    expect(runMovedCardLineEvidence401(db)).toEqual({ lines: 2, flows: 2 });
    expect(evidenceOf(charge.id)).toEqual({ stated_amount: 12.5, stated_currency: "usd" });
    expect(evidenceOf(credit.id)).toEqual({ stated_amount: -40, stated_currency: "usd" });
    expect(flowOf(charge.flow)).toEqual({ amount: 12.5, currency: "usd", from_account_id: accountId, to_account_id: null, from_party: 0, to_party: 1 });
    expect(flowOf(credit.flow)).toEqual({ amount: 40, currency: "usd", from_account_id: null, to_account_id: accountId, from_party: 1, to_party: 0 });
    // Same flows, same arrival.
    expect((db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(charge.id) as { flow_id: number }).flow_id).toBe(charge.flow);
    expect(db.prepare(`SELECT first_seen_at FROM flow_first_seen WHERE flow_id = ?`).get(charge.flow)).toEqual({ first_seen_at: "2031-04-05T12:00:00.000Z" });
    // Idempotent; a line written now already states its dollars.
    expect(runMovedCardLineEvidence401(db)).toEqual({ lines: 0, flows: 0 });
  });

  it("refuses a flow with pieces, whose amounts are in the flow's currency", () => {
    const charge = legacyLine("CLOUD PIECES 401", 12.5);
    const category = (db.prepare(`SELECT id FROM cc_expense_categories LIMIT 1`).get() as { id: number }).id;
    db.prepare(`INSERT INTO flow_parts (flow_id, seq, kind, category_id, amount) VALUES (?, 1, 'piece', ?, 5)`).run(charge.flow, category);
    expect(() => db.transaction(() => runMovedCardLineEvidence401(db))()).toThrow(/holds 1 piece/);
    expect(evidenceOf(charge.id)).toEqual({ stated_amount: 0, stated_currency: "clp" });
    db.prepare(`DELETE FROM flow_parts WHERE flow_id = ?`).run(charge.flow);
  });
});
