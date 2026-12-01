import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { listImportSyncDocumentAccounts } from "./importSyncDocumentAccounts.js";
import { lateDocumentColumnKey } from "./lateDocuments.js";

/**
 * A card's coverage columns are its statements' currencies, keyed by currency and never by layout:
 * a dollar-only and a euro-only card (both print the international layout) each have one column in
 * their own currency, and a late statement of it is keyed in that currency.
 */

const cards: { issuer: string; currency: string; last4: string; id?: number }[] = [
  { issuer: "lonestar", currency: "usd", last4: "4511" },
  { issuer: "euronova", currency: "eur", last4: "4512" },
];

beforeAll(() => {
  const leaf = db
    .prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%__credit_card' OR slug LIKE 'credit_cards__%' LIMIT 1`)
    .get() as { id: number } | undefined;
  if (!leaf) throw new Error("no credit-card asset group in the test database");
  for (const c of cards) {
    c.id = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, 'vitest-doc-columns', ?)`
        )
        .run(leaf.id, `Vitest · ${c.issuer} columns`, `credit_card_master|${c.issuer}|vitest-doc-columns-${c.last4}`)
        .lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, card_last4, billing_cycle_start_day, billing_cycle_end_day, issuer)
       VALUES (?, ?, 16, 15, ?)`
    ).run(c.id, c.last4, c.issuer);
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_to, currency, layout)
       VALUES (?, 'INTL', ?, '15/10/2026', '15/10/2026', ?, 'international_usd')`
    ).run(c.id, `import:vitest-doc-columns|${c.last4}`, c.currency);
  }
  clearAggregationCache();
});

afterAll(() => {
  for (const c of cards) {
    if (c.id == null) continue;
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(c.id);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(c.id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(c.id);
  }
  clearAggregationCache();
});

describe("import-sync card columns", () => {
  it("gives a dollar-only and a euro-only card one column each, in its own currency", () => {
    const columns = listImportSyncDocumentAccounts();
    for (const c of cards) {
      const own = columns.filter((col) => col.account_id === c.id);
      expect(own.map((col) => col.cc_statement_currency)).toEqual([c.currency]);
      expect(lateDocumentColumnKey(own[0]!).currency).toBe(c.currency);
    }
  });
});
