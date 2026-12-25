import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runSavingsRowKinds555 } from "./savingsRowKinds555.js";

/** Accounts: 1 savings, 2 checking, 3 a term deposit, 4 and 5 dollar cash. */
function ledger() {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE asset_groups (id INTEGER PRIMARY KEY, slug TEXT);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, asset_group_id INTEGER);
    CREATE TABLE movements (id INTEGER PRIMARY KEY, account_id INTEGER, from_account_id INTEGER, to_account_id INTEGER, amount_minor INTEGER, flow_kind TEXT, flow_id INTEGER, note TEXT);
    CREATE TABLE flow_links (kind TEXT, link_source TEXT, counterpart_flow_id INTEGER);
    CREATE TABLE automatic_mirror_rules (transfer_movement_id INTEGER, rule TEXT);
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    CREATE TABLE movement_mirror_merges (transfer_movement_id INTEGER PRIMARY KEY, out_movement_id INTEGER, out_occurred_on TEXT, out_currency TEXT, in_movement_id INTEGER, in_occurred_on TEXT, in_currency TEXT);
    CREATE TRIGGER write_log_movement_mirror_merges_au AFTER UPDATE ON movement_mirror_merges WHEN 0 BEGIN SELECT 1; END;
    INSERT INTO asset_groups VALUES (1, 'cash_eqs__cuenta_ahorro_vivienda'), (2, 'cash_eqs__cuenta_corriente'), (3, 'cash_eqs__dap'), (4, 'cash_eqs__x__usd');
    INSERT INTO accounts VALUES (1, 1), (2, 2), (3, 3), (4, 4), (5, 4);
  `);
  return dbi;
}

it("migration 555 classifies a savings row only by a link a person made, and a merged leg only by a pair a person confirmed", () => {
  const dbi = ledger();
  const row = (id: number, account: number, amount: number, kind: string | null = null, note = "Depósito") =>
    dbi.prepare(`INSERT INTO movements (id, account_id, amount_minor, flow_kind, flow_id, note) VALUES (?, ?, ?, ?, ?, ?)`).run(id, account, amount, kind, id, note);
  const link = (id: number, source: string) => dbi.prepare(`INSERT INTO flow_links VALUES ('funded_deposit', ?, ?)`).run(source, id);
  row(10, 1, 100, null, "Intereses");
  link(10, "manual");
  row(11, 1, 100);
  link(11, "auto");
  row(12, 1, 100);
  row(13, 1, -100);
  row(14, 1, 100, "savings_earnings");
  row(15, 3, 100);
  link(15, "manual");
  const merge = (id: number, from: number, to: number, currency = "clp", rule: string | null = null, inId: number | null = 2) => {
    dbi.prepare(`INSERT INTO movements (id, from_account_id, to_account_id, amount_minor) VALUES (?, ?, ?, 100)`).run(id, from, to);
    dbi.prepare(`INSERT INTO movement_mirror_merges VALUES (?, 1, '1809-01-01', ?, ?, '1809-01-01', ?)`).run(id, currency, inId, currency);
    if (rule) dbi.prepare(`INSERT INTO automatic_mirror_rules VALUES (?, ?)`).run(id, rule);
  };
  merge(20, 2, 1);
  merge(21, 1, 2, "clp", "manual_link");
  merge(22, 2, 1, "clp", "named_counterpart");
  merge(23, 4, 5, "usd");
  merge(24, 2, 3);
  dbi.exec(readFileSync(new URL("../../migrations/555_savings_row_kinds.sql", import.meta.url), "utf8"));
  runSavingsRowKinds555(dbi);
  expect(dbi.prepare(`SELECT id, flow_kind FROM movements WHERE account_id IS NOT NULL AND flow_kind IS NOT NULL ORDER BY id`).all()).toEqual([
    { id: 10, flow_kind: "deposit" },
    { id: 14, flow_kind: "savings_earnings" },
  ]);
  expect(dbi.prepare(`SELECT transfer_movement_id AS id, out_flow_kind AS o, in_flow_kind AS i FROM movement_mirror_merges ORDER BY 1`).all()).toEqual([
    { id: 20, o: null, i: "deposit" },
    { id: 21, o: "withdrawal", i: null },
    { id: 22, o: null, i: null },
    { id: 23, o: "withdrawal", i: "deposit" },
    { id: 24, o: null, i: null },
  ]);
});
