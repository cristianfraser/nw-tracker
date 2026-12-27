import { afterAll, describe, expect, it, vi } from "vitest";
import type { MerchantPurchaseDocumentPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { syncExpenseLinksInPieces, syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync, TABLES_LINK_SYNC_NEVER_READS } from "./expenseLinkSync.js";
import { INGEST_HANDLERS } from "./ingestHandlers.js";
import { rolledBack } from "./ingestReceiver.js";
import { WRITE_LOGGED_TABLES } from "./markInputTriggers.js";

/**
 * Which ingest documents re-sync the expense deposit links: all but those that logged writes only
 * to tables the sync never reads (`TABLES_LINK_SYNC_NEVER_READS`), pinned by running the sync with
 * those tables hidden.
 */

/** Run the sync with `tables` renamed away, so any statement reading one throws; rolled back. */
function syncWithHidden(tables: Iterable<string>): void {
  rolledBack(() => {
    for (const t of tables) db.exec(`ALTER TABLE ${t} RENAME TO vitest_hidden_${t}`);
    syncExpenseLinksNow();
  });
}

const receiptMail: MerchantPurchaseDocumentPayload = {
  merchant: "vitest_link_sync_store",
  documents: [
    {
      type: "receipt",
      issued_on: "2037-05-04",
      order_id: "VTLINKSYNC1",
      card_last4: null,
      total: { amount: 1_990, currency: "clp" },
      items: [{ app: "Vitest App", product: null, amount: 1_990, renews: false, period: null, icon_url: null }],
    },
  ],
};

describe("the expense link sync an ingest document asks for", () => {
  const sync = vi.fn();
  afterAll(() => registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces));

  const apply = () =>
    INGEST_HANDLERS["merchant.purchase_document"].apply({
      kind: { kind: "merchant.purchase_document" } as never,
      payload: receiptMail,
      envelope: { source: { ref: "<vitest-link-sync@test>" } } as never,
    });

  it("reads none of the tables listed as never read, all of them logged", () => {
    expect([...TABLES_LINK_SYNC_NEVER_READS].filter((t) => !WRITE_LOGGED_TABLES.includes(t))).toEqual([]);
    expect(() => syncWithHidden(TABLES_LINK_SYNC_NEVER_READS)).not.toThrow();
  }, 60_000);

  it("the check sees reads: a table of the lines it pairs fails it", () => {
    expect(() => syncWithHidden(["cc_statement_lines"])).toThrow(/no such table/);
  }, 60_000);

  it("is left out for a receipt, and runs once for one that logged nothing or also wrote what the sync reads", () => {
    registerExpenseLinkSync(sync);
    rolledBack(() => {
      apply();
      expect(sync).toHaveBeenCalledTimes(0);
      // Already stored: nothing logged, which proves nothing about the unlogged tables.
      apply();
      expect(sync).toHaveBeenCalledTimes(1);
    });
    rolledBack(() => {
      // A trigger stands for a handler that writes both kinds of table.
      db.exec(
        `CREATE TEMP TRIGGER vitest_link_sync AFTER INSERT ON main.merchant_receipts BEGIN
           INSERT INTO expense_groups (slug, label) VALUES ('vitest-link-sync', 'vitest'); END`
      );
      apply();
      expect(sync).toHaveBeenCalledTimes(2);
    });
  });
});
