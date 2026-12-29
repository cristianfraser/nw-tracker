import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { conditionFamilyLabel, documentReplaySummary, documentTableDigests } from "./documentReplaySummary.js";

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  // Only the columns the summary reads.
  db.exec(`
    CREATE TABLE asset_groups (id INTEGER, slug TEXT, parent_id INTEGER);
    CREATE TABLE accounts (id INTEGER, asset_group_id INTEGER, name TEXT, equity_ticker TEXT, fund_series_key TEXT, created_at TEXT);
    CREATE TABLE movements (id INTEGER, account_id INTEGER, from_account_id INTEGER, to_account_id INTEGER, flow_kind TEXT, flow_id INTEGER, occurred_on TEXT, amount_minor INTEGER, currency TEXT, counter_currency TEXT);
    CREATE TABLE flows (kind TEXT, retired_on TEXT);
    CREATE TABLE flow_evidence (source_kind TEXT, source_table TEXT, source_row_id INTEGER, stated_description TEXT);
    CREATE TABLE flow_links (kind TEXT, flow_id INTEGER, counterpart_flow_id INTEGER);
    CREATE TABLE cc_statements (currency TEXT);
    CREATE TABLE app_messages (condition_key TEXT, resolved_at TEXT);
    CREATE TABLE condition_facts (condition_key TEXT, facts_json TEXT);
    CREATE TABLE jobs (status TEXT);
    CREATE TABLE pension_account_reads (id INTEGER);
    INSERT INTO asset_groups VALUES (1, 'cash_eqs__cuenta_corriente', NULL), (3, 'brokerage_acciones', NULL), (2, 'brokerage_acciones__zzfake', 3),
      (4, 'cash_eqs', NULL), (5, 'cash_eqs__invented_name__clp', 4), (6, 'brokerage_crypto', NULL), (7, 'brokerage_crypto__bitcoin', 6);
    INSERT INTO accounts VALUES (10, 1, 'Invented bank', NULL, NULL, '2026-01-01'), (11, 2, 'Invented share', 'ZZFAKE', NULL, '2026-01-01'),
      (12, 5, 'Invented name', NULL, NULL, '2026-01-01'), (13, 7, 'Invented coin', NULL, NULL, '2026-01-01');
    INSERT INTO movements (id, account_id, from_account_id, to_account_id, flow_kind) VALUES (1, 10, NULL, NULL, NULL), (2, NULL, 10, 11, 'stock_buy');
    INSERT INTO flows VALUES ('deposit', NULL), ('deposit', '2026-01-01');
    INSERT INTO app_messages VALUES ('ingest-notice:inbox-pdf-unplaced:abc', NULL), ('ingest-notice:inbox-pdf-unplaced:def', NULL), ('broker-holding:ZZFAKE', '2026-01-02'), (NULL, NULL);
    INSERT INTO jobs VALUES ('done'), ('running');
  `);
});
afterEach(() => db.close());

it("counts by kind and names no security, account or subject", () => {
  const s = documentReplaySummary(db, { own_money_pairing: {}, waiting_trades: { mail_not_placed: { "2026-01": 1 } } });
  expect(s.accounts).toEqual({ brokerage_acciones: 1, brokerage_crypto: 1, cash_eqs: 1, cash_eqs__cuenta_corriente: 1 });
  expect(s.movements_by_account_kind).toEqual({ brokerage_acciones: 1, cash_eqs__cuenta_corriente: 2 });
  expect(s.movements_by_flow_kind).toEqual({ "(none)": 1, stock_buy: 1 });
  expect(s.flows_by_kind).toEqual({ deposit: 1 });
  // The replay reads this family by name (`unprovenGoals.ts`).
  expect(conditionFamilyLabel("fintual-certificado:1")).toBe("fintual-certificado");
  expect(s.open_conditions).toEqual({ "ingest-notice:inbox-pdf-unplaced": 2 });
  expect(s.open_jobs).toBe(1);
  expect(s.waiting_trades).toEqual({ mail_not_placed: { "2026-01": 1 } });
  expect(s.tables).toMatchObject({ accounts: 4, movements: 2 });
  expect(s.tables).not.toHaveProperty("jobs");
  expect(s.tables).not.toHaveProperty("pension_account_reads");
  expect(JSON.stringify(s)).not.toMatch(/zzfake|invented|bitcoin/i);
});

it("counts the documents an open notice says were not booked, by its kind", () => {
  expect(documentReplaySummary(db, { own_money_pairing: {}, waiting_trades: {} }).unbooked_documents).toEqual({});
  db.exec(`INSERT INTO app_messages VALUES ('ingest-notice:payslip-unread:layout', NULL), ('ingest-notice:payslip-unread:scan', '2026-01-02'), ('ingest-notice:racional-unread:racional', NULL);
    INSERT INTO condition_facts VALUES ('ingest-notice:payslip-unread:layout', '["invented/a.pdf","invented/b.pdf"]'), ('ingest-notice:racional-unread:racional', '["2097-03-12 «Retiro»"]')`);
  const s = documentReplaySummary(db, { own_money_pairing: {}, waiting_trades: {} });
  expect(s.unbooked_documents).toEqual({ "payslip-unread:layout": 2, "racional-unread:racional": 1 });
  expect(JSON.stringify(s)).not.toMatch(/invented|2097/i);
});

it("labels a condition by its family, never its subject", () => {
  expect(conditionFamilyLabel("broker-holding:ZZFAKE")).toBe("broker-holding:");
  expect(conditionFamilyLabel("ingest-unit:nightly:mail")).toBe("ingest-unit:nightly:mail");
});

it("digests what a table states: not the order of its rows, nor when they were written", () => {
  const before = documentTableDigests(db);
  db.exec("UPDATE accounts SET created_at = '2026-02-02'; DELETE FROM movements; INSERT INTO movements (id, account_id, from_account_id, to_account_id, flow_kind) VALUES (2, NULL, 10, 11, 'stock_buy'), (1, 10, NULL, NULL, NULL)");
  expect(documentTableDigests(db)).toEqual(before);
  db.exec("UPDATE movements SET account_id = 11 WHERE id = 1");
  expect(Object.entries(documentTableDigests(db)).filter(([t, d]) => before[t] !== d).map(([t]) => t)).toEqual(["movements"]);
});
