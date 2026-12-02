import { parsedStatements } from "./test/parsedStatementRecords.js";
import { FLOW_CATEGORY_ROWS_SQL } from "./test/flowFixtures.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { importCcStatementsMerge } from "./ccStatementsImport.js";
import {
  ADDITIONAL_CARD_CC_EXPENSE_SLUG,
  getCcExpenseCategoryBySlug,
  resolveCcExpensePurchaseKey,
} from "./ccExpenseCategories.js";
import { getVitestSantanderCcMasterAccountId, wipeVitestCcFixtureData } from "./test/vitestDbSeed.js";
/** Reserved web-paste keys for this file only; cleaned up so a failed run does not pollute dev DB. */
const SRC_DEDUPE = "import:web-paste|vitest-cc-merge-dedupe";
const SRC_OVERLAP = "import:web-paste|vitest-cc-merge-overlap";
const SRC_ADDITIONAL = "import:web-paste|vitest-cc-merge-additional";
const SRC_CLAIM = "import:web-paste|vitest-cc-merge-claim";

function cleanupVitestCcMergeRows(): void {
  const sources = [SRC_DEDUPE, SRC_OVERLAP, SRC_ADDITIONAL, SRC_CLAIM];
  const ph = sources.map(() => "?").join(",");
  db.prepare(
    `DELETE FROM cc_statement_lines WHERE statement_id IN (
       SELECT id FROM cc_statements WHERE source_pdf IN (${ph})
     )`
  ).run(...sources);
  db.prepare(`DELETE FROM cc_statements WHERE source_pdf IN (${ph})`).run(...sources);
  /** Legacy keys from an older version of this test. */
  db.prepare(
    `DELETE FROM cc_statement_lines WHERE statement_id IN (
       SELECT id FROM cc_statements WHERE source_pdf IN ('import:web-paste|test-dedupe', 'import:web-paste|test-overlap')
     )`
  ).run();
  db.prepare(
    `DELETE FROM cc_statements WHERE source_pdf IN ('import:web-paste|test-dedupe', 'import:web-paste|test-overlap')`
  ).run();
}

describe("importCcStatementsMerge", () => {
  afterEach(() => {
    cleanupVitestCcMergeRows();
    db.prepare(
      `DELETE FROM cc_installment_purchases
       WHERE card_group = 'santander' AND canonical_row_id = 'vitest-cc-merge-overlap-canonical'`
    ).run();
  });

  it("skips duplicate dedupe_key on second import", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;

    const dedupeKey = `vitest-dedupe-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const records = [
      {
        card_group: "santander",
        source_pdf: SRC_DEDUPE,
        statement_date: "20/05/2026",
        period_from: "01/05/2026",
        period_to: "19/05/2026",
        card_last4: "0000",
        transaction_date: "19/05/2026",
        merchant: "Merge dedupe fixture row",
        amount_clp: "12345",
        installment_flag: "false",
        dedupe_key: dedupeKey,
        row_id: `t1-${dedupeKey}`,
        currency: "clp",
        parser_layout: "compact",
      },
    ];

    try {
      const first = importCcStatementsMerge(accountId, parsedStatements(records));
      expect(first.linesInserted).toBe(1);
      expect(first.inserted_flows).toEqual([
        {
          occurred_on: "2026-05-19",
          description: "Merge dedupe fixture row",
          amount_clp: 12345,
          amount_usd: null,
          installment: false,
          cuota: null,
          statement: "2026-05-20 · CLP",
        },
      ]);
      expect(first.skipped_flows).toEqual([]);

      const second = importCcStatementsMerge(accountId, parsedStatements(records));
      expect(second.linesInserted).toBe(0);
      expect(second.linesSkippedDuplicate).toBe(1);
      expect(second.inserted_flows).toEqual([]);
      expect(second.skipped_flows).toHaveLength(1);
      expect(second.skipped_flows[0]).toMatchObject({
        occurred_on: "2026-05-19",
        description: "Merge dedupe fixture row",
        amount_clp: 12345,
        reason: "duplicate",
      });
    } finally {
      cleanupVitestCcMergeRows();
    }
  });

  function claimRow(key: string, merchant: string) {
    return {
      card_group: "santander",
      source_pdf: SRC_CLAIM,
      statement_date: "20/05/2026",
      period_from: "01/05/2026",
      period_to: "19/05/2026",
      card_last4: "0000",
      transaction_date: "19/05/2026",
      merchant,
      amount_clp: "7777",
      installment_flag: "false",
      dedupe_key: `vitest-claim-${key}`,
      row_id: `vitest-claim-row-${key}`,
      currency: "clp",
      parser_layout: "compact",
    };
  }

  it("a stored line absorbs one incoming fuzzy row, not every one", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    importCcStatementsMerge(accountId, parsedStatements([claimRow("stored", "CLAIMFIXTURE STORE LONGNAME")]));
    const r = importCcStatementsMerge(
      accountId,
      parsedStatements([claimRow("t1", "CLAIMFIXTURE STORE"), claimRow("t2", "CLAIMFIXTURE STORE"), claimRow("t3", "CLAIMFIXTURE STORE")])
    );
    expect(r.linesSkippedFuzzyDuplicate).toBe(1);
    expect(r.linesInserted).toBe(2);
  });

  it("a line another row holds by exact key is not taken by a fuzzy match", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    importCcStatementsMerge(accountId, parsedStatements([claimRow("held", "CLAIMFIXTURE STORE LONGNAME")]));
    const r = importCcStatementsMerge(
      accountId,
      parsedStatements([claimRow("cut", "CLAIMFIXTURE STORE"), claimRow("held", "CLAIMFIXTURE STORE LONGNAME")])
    );
    expect(r.linesSkippedDuplicate).toBe(1);
    expect(r.linesSkippedFuzzyDuplicate).toBe(0);
    expect(r.linesInserted).toBe(1);
  });

  it("skips one-shot line when matching installment purchase exists", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;

    let purchaseId = 0;
    try {
      const purchase = db
        .prepare(
          `INSERT INTO cc_installment_purchases (
             account_id, card_group, canonical_row_id, purchase_date, total_amount, currency,
             cuotas_totales, merchant, source
           ) VALUES (?, 'santander', 'vitest-cc-merge-overlap-canonical', '2026-05-19', 492000, 'clp', 12, 'Overlap fixture merchant', 'manual')`
        )
        .run(accountId);
      purchaseId = Number(purchase.lastInsertRowid);

      const records = [
        {
          card_group: "santander",
          source_pdf: SRC_OVERLAP,
          statement_date: "20/05/2026",
          period_from: "01/05/2026",
          period_to: "19/05/2026",
          card_last4: "0000",
          transaction_date: "19/05/2026",
          merchant: "Overlap fixture merchant",
          amount_clp: "492000",
          installment_flag: "false",
          dedupe_key: `vitest-overlap-${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          row_id: "t-overlap",
          currency: "clp",
          parser_layout: "compact",
        },
      ];

      const r = importCcStatementsMerge(accountId, parsedStatements(records));
      expect(r.linesInserted).toBe(0);
      expect(r.linesSkippedInstallmentOverlap).toBe(1);
      expect(r.skipped_flows).toHaveLength(1);
      expect(r.skipped_flows[0]).toMatchObject({
        description: "Overlap fixture merchant",
        amount_clp: 492000,
        reason: "installment_overlap",
      });
    } finally {
      if (purchaseId > 0) {
        db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(purchaseId);
      }
      cleanupVitestCcMergeRows();
    }
  });

  it("patches origin_card_last4 on dedupe skip and applies additional_card for adicional lines", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;

    const dedupeKey = `vitest-addl-dedupe-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const rowId = `t-addl-${dedupeKey}`;
    const records = [
      {
        card_group: "santander",
        source_pdf: SRC_ADDITIONAL,
        statement_date: "20/05/2026",
        period_from: "01/05/2026",
        period_to: "19/05/2026",
        card_last4: "4242",
        transaction_date: "19/05/2026",
        merchant: "Additional card merge fixture",
        amount_clp: "54321",
        installment_flag: "false",
        dedupe_key: dedupeKey,
        row_id: rowId,
        origin_card_last4: "4999",
        currency: "clp",
        parser_layout: "compact",
      },
    ];

    try {
      const first = importCcStatementsMerge(accountId, parsedStatements(records));
      expect(first.linesInserted).toBe(1);
      expect(first.additionalCardCategoriesApplied).toBe(1);

      const line = db
        .prepare(
          `SELECT l.id, l.origin_card_last4 FROM cc_statement_lines l
           JOIN cc_statements s ON s.id = l.statement_id
           WHERE s.account_id = ? AND l.parser_row_id = ?`
        )
        .get(accountId, rowId) as { id: number; origin_card_last4: string | null };
      const purchaseKey = resolveCcExpensePurchaseKey(line.id);
      const additionalCardId = getCcExpenseCategoryBySlug(ADDITIONAL_CARD_CC_EXPENSE_SLUG)?.id;
      const unique = db
        .prepare(
          `SELECT category_id FROM ${FLOW_CATEGORY_ROWS_SQL}
           WHERE account_id = ? AND purchase_key = ?`
        )
        .get(accountId, purchaseKey) as { category_id: number } | undefined;
      expect(unique?.category_id).toBe(additionalCardId);

      db.prepare(`UPDATE cc_statement_lines SET origin_card_last4 = NULL WHERE id = ?`).run(line.id);

      const second = importCcStatementsMerge(accountId, parsedStatements(records));
      expect(second.linesInserted).toBe(0);
      expect(second.linesSkippedDuplicate).toBe(1);
      expect(second.linesOriginCardPatched).toBe(1);

      const patched = db
        .prepare(`SELECT origin_card_last4 FROM cc_statement_lines WHERE id = ?`)
        .get(line.id) as { origin_card_last4: string | null };
      expect(patched.origin_card_last4).toBe("4999");
    } finally {
      cleanupVitestCcMergeRows();
    }
  });
});

afterAll(() => {
  wipeVitestCcFixtureData();
});
