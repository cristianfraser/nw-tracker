/** Migration 615 on a database that has refund links. Scratch schema, in memory. */
import fs from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runRefundPurchases615 } from "./refundPurchases615.js";

const SQL = fs.readFileSync(new URL("../../migrations/615_refund_pays_several_purchases.sql", import.meta.url), "utf8");

describe("migration 615", () => {
  it("keeps the links, with no part said, beside another table's trigger that reads them", () => {
    const dbi = new Database(":memory:");
    try {
      dbi.pragma("foreign_keys = ON");
      dbi.exec(`
        CREATE TABLE flows (id INTEGER PRIMARY KEY);
        CREATE TABLE currencies (code TEXT PRIMARY KEY);
        CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
        CREATE TABLE other_rows (id INTEGER PRIMARY KEY);
        CREATE TABLE card_refund_links (flow_id INTEGER PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
          purchase_flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE INDEX idx_card_refund_links_purchase ON card_refund_links(purchase_flow_id);
        CREATE TRIGGER other_rows_ad AFTER DELETE ON other_rows BEGIN
          DELETE FROM flows WHERE id = OLD.id AND NOT EXISTS (SELECT 1 FROM card_refund_links h WHERE h.flow_id = OLD.id); END;
        INSERT INTO flows VALUES (1), (2), (3), (4);
        INSERT INTO currencies VALUES ('clp');
        INSERT INTO other_rows VALUES (1), (4);
        INSERT INTO card_refund_links VALUES (1, 2, '2026-01-02 03:04:05');
      `);
      dbi.exec(SQL);
      runRefundPurchases615(dbi);
      expect(dbi.prepare(`SELECT * FROM card_refund_links`).all()).toEqual([
        { flow_id: 1, purchase_flow_id: 2, amount_minor: null, currency: null, created_at: "2026-01-02 03:04:05" },
      ]);
      dbi.exec(`DELETE FROM other_rows`);
      expect(dbi.prepare(`SELECT id FROM flows ORDER BY id`).pluck().all()).toEqual([1, 2, 3]);

      dbi.exec(`INSERT INTO card_refund_links (flow_id, purchase_flow_id, amount_minor, currency) VALUES (1, 3, 500, 'clp')`);
      dbi.exec(`UPDATE card_refund_links SET amount_minor = 400 WHERE purchase_flow_id = 3`);
      expect(dbi.prepare(`SELECT COUNT(*) FROM mark_input_changes WHERE source = 'card_refund_links'`).pluck().get()).toBe(2);
      expect(() => dbi.exec(`UPDATE card_refund_links SET currency = NULL WHERE purchase_flow_id = 3`)).toThrow(/CHECK/);
    } finally {
      dbi.close();
    }
  });
});
