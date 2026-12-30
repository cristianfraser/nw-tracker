import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runCardDocumentFacts612 } from "./cardDocumentFacts612.js";

it("migration 612 records the listings already imported, each day's last in UTC, and no other cupo read", () => {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE currencies (code TEXT PRIMARY KEY);
    CREATE TABLE cc_annulled_purchases (id INTEGER PRIMARY KEY);
    CREATE TABLE card_line_last_listed (line_id INTEGER PRIMARY KEY, listed_on TEXT, through_seq INTEGER);
    CREATE TABLE mark_input_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    CREATE TABLE ingest_documents (kind TEXT, source_ref TEXT);
    CREATE TABLE cc_bank_cupo_captures (id INTEGER PRIMARY KEY, source_file TEXT, observed_at TEXT);
    CREATE TABLE cc_bank_cupo_snapshots (capture_id INTEGER, account_id INTEGER, currency TEXT);
    INSERT INTO accounts VALUES (1);
    INSERT INTO currencies VALUES ('clp');
    INSERT INTO ingest_documents VALUES ('card.unbilled_movements', 'a'), ('card.unbilled_movements', 'b'), ('bank_account.balances', 'c');
    INSERT INTO cc_bank_cupo_captures VALUES (1, 'a', '2026-06-10T20:00:00-04:00'), (2, 'b', '2026-06-11T02:00:00.000Z'), (3, 'c', '2026-06-12T12:00:00.000Z');
    INSERT INTO cc_bank_cupo_snapshots VALUES (1, 1, 'clp'), (2, 1, 'clp'), (3, 1, 'clp');
  `);
  dbi.exec(readFileSync(new URL("../../migrations/612_card_document_facts.sql", import.meta.url), "utf8"));
  runCardDocumentFacts612(dbi);
  expect(dbi.prepare(`SELECT account_id, currency, read_on, last_read_at, last_complete_at FROM card_listing_reads`).all()).toEqual([
    { account_id: 1, currency: "clp", read_on: "2026-06-10", last_read_at: "2026-06-11T02:00:00.000Z", last_complete_at: null },
  ]);
});
