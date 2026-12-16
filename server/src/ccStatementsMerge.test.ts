/**
 * The listing import (`insertLines` → the listing line planner → `importCcStatementsMerge`) on a
 * card of its own: a repeat writes nothing, a stored line stands for one reworded row (not every
 * one), a line another row holds by key is never taken by a reworded row, a cuota plan on file is
 * its listed purchase. Synthetic merchants and amounts only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { insertLines } from "./cards/lineWrites.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

const line = (iso: string, merchant: string, clp: number): CcListingLine => ({ transaction_date: iso, merchant, currency: "clp", amount: clp, raw_line: merchant });

describe("listing import through the planner", () => {
  let accountId = 0;
  beforeEach(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: "8841", key: "vitest-listing-merge" });
  });
  afterEach(() => deleteTempCardMaster(accountId));

  const lineCount = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`).get(accountId) as { n: number }).n;

  it("writes a row once: the same listing again is a repeat", () => {
    const first = insertLines(accountId, { lines: [line("2031-05-19", "MERGE FIXTURE ROW", 12_345)], errors: [] });
    expect(first.inserted).toBe(1);
    expect(first.inserted_flows).toEqual([
      expect.objectContaining({ occurred_on: "2031-05-19", description: "MERGE FIXTURE ROW", amount_clp: 12_345, installment: false }),
    ]);
    const second = insertLines(accountId, { lines: [line("2031-05-19", "MERGE FIXTURE ROW", 12_345)], errors: [] });
    expect(second.inserted).toBe(0);
    expect(second.skipped_duplicate).toBe(1);
    expect(second.skipped_flows).toEqual([expect.objectContaining({ description: "MERGE FIXTURE ROW", amount_clp: 12_345, reason: "duplicate" })]);
    expect(lineCount()).toBe(1);
  });

  it("a stored line stands for one reworded row, not every one: three identical rows are three lines", () => {
    insertLines(accountId, { lines: [line("2031-05-19", "CLAIMFIXTURE STORE LONGNAME", 7_777)], errors: [] });
    const r = insertLines(accountId, {
      lines: [line("2031-05-19", "CLAIMFIXTURE STORE", 7_777), line("2031-05-19", "CLAIMFIXTURE STORE", 7_777), line("2031-05-19", "CLAIMFIXTURE STORE", 7_777)],
      errors: [],
    });
    expect(r.listing_plan?.restated.map((x) => x.rule)).toEqual(["reworded"]);
    expect(r.inserted).toBe(2);
    expect(lineCount()).toBe(3);
  });

  it("a line another row holds by exact key is not taken by a reworded row", () => {
    insertLines(accountId, { lines: [line("2031-05-19", "CLAIMFIXTURE STORE LONGNAME", 7_777)], errors: [] });
    const r = insertLines(accountId, {
      lines: [line("2031-05-19", "CLAIMFIXTURE STORE", 7_777), line("2031-05-19", "CLAIMFIXTURE STORE LONGNAME", 7_777)],
      errors: [],
    });
    expect(r.skipped_duplicate).toBe(1);
    expect(r.listing_plan?.restated).toEqual([]);
    expect(r.inserted).toBe(1);
  });

  it("skips a one-shot row a cuota plan on file stands for", () => {
    db.prepare(
      `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
       VALUES (?, 'santander', 'vitest-listing-merge-plan', '2031-05-19', 492000, 'clp', 12, 'OVERLAP FIXTURE MERCHANT', 'manual')`
    ).run(accountId);
    const r = insertLines(accountId, { lines: [line("2031-05-19", "OVERLAP FIXTURE MERCHANT", 492_000)], errors: [] });
    expect(r.inserted).toBe(0);
    expect(r.skipped_installment_overlap).toBe(1);
    expect(r.skipped_flows).toEqual([expect.objectContaining({ description: "OVERLAP FIXTURE MERCHANT", amount_clp: 492_000, reason: "installment_overlap" })]);
  });
});
