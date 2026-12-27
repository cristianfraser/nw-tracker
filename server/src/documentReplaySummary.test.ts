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
    CREATE TABLE flow_income_overrides (flow_id INTEGER, is_excluded INTEGER, force_include INTEGER, income_kind TEXT);
    CREATE TABLE cc_statements (currency TEXT);
    CREATE TABLE app_messages (condition_key TEXT, resolved_at TEXT);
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
  const s = documentReplaySummary(db);
  expect(s.accounts).toEqual({ brokerage_acciones: 1, brokerage_crypto: 1, cash_eqs: 1, cash_eqs__cuenta_corriente: 1 });
  expect(s.movements_by_account_kind).toEqual({ brokerage_acciones: 1, cash_eqs__cuenta_corriente: 2 });
  expect(s.movements_by_flow_kind).toEqual({ "(none)": 1, stock_buy: 1 });
  expect(s.flows_by_kind).toEqual({ deposit: 1 });
  expect(s.open_conditions).toEqual({ "ingest-notice:inbox-pdf-unplaced": 2 });
  expect(s.open_jobs).toBe(1);
  expect(s.tables).toMatchObject({ accounts: 4, movements: 2 });
  expect(s.tables).not.toHaveProperty("jobs");
  expect(s.tables).not.toHaveProperty("pension_account_reads");
  expect(JSON.stringify(s)).not.toMatch(/zzfake|invented|bitcoin/i);
});

it("counts which moves of own money are paired, wait for a person or have no other side", () => {
  db.exec(`
    INSERT INTO asset_groups VALUES (20, 'cash_eqs__dap', 4), (21, 'credit_cards__credit_card', NULL), (22, 'retirement_afp_afc__afc', NULL), (23, 'cash_eqs__cuenta_vista', 4), (24, 'cash_eqs__cuenta_ahorro_vivienda', 4);
    INSERT INTO accounts (id, asset_group_id) VALUES (30, 20), (31, 21), (32, 22), (33, 23), (34, 24);
    DELETE FROM movements;
  `);
  let id = 100;
  const move = (on: string, amount: number, at: { account?: number; from?: number; to?: number }, text: string | null = null, flowKind: string | null = null) => {
    db.prepare(`INSERT INTO movements VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'clp', NULL)`).run(++id, at.account ?? null, at.from ?? null, at.to ?? null, flowKind, id, on, amount);
    if (text != null) db.prepare(`INSERT INTO flow_evidence VALUES ('cartola', 'movements', ?, ?)`).run(id, text);
    return id;
  };
  move("1812-01-02", 500, { from: 10, to: 30 });
  move("1812-02-03", 600, { account: 30 });
  move("1812-02-03", -600, { account: 10 }, "Cargo Mercado Capitales");
  move("1812-03-02", 700, { account: 30 });
  move("1812-04-01", 9, { account: 30 }, null, "savings_earnings");
  // Renewed the same day: no money moved.
  move("1812-05-04", -800, { account: 30 });
  move("1812-05-04", 800, { account: 30 });
  const linked = [move("1812-06-01", 900, { account: 11 }), move("1812-06-01", -900, { account: 10 })];
  db.prepare(`INSERT INTO flow_links VALUES ('funded_deposit', ?, ?)`).run(linked[1], linked[0]);
  move("1812-07-01", 40, { account: 32 });
  move("1812-07-02", -40, { account: 32 });
  move("1812-08-01", 60, { from: 10, to: 31 }, null, "pago_tarjeta");
  move("1812-08-02", -61, { account: 10 }, "PAGO TARJETA DE CREDITO");
  move("1812-09-01", 70, { from: 10, to: 33 });
  // One a person said someone else paid in expects no line, though a debit of its pesos is there; its twin does.
  const outside = move("1812-10-31", 80, { account: 34 }, null, "deposit");
  db.prepare(`INSERT INTO flow_income_overrides VALUES (?, 0, 1, NULL)`).run(outside);
  move("1812-10-31", 80, { account: 34 }, null, "deposit");
  move("1812-10-05", -80, { account: 10 });
  const none = { paired: 0, for_a_person: 0, unpaired: 0 };
  expect(documentReplaySummary(db).own_money_pairing).toEqual({
    between_checking_accounts: { ...none, paired: 1 },
    broker_deposits: { ...none, paired: 1 },
    card_payments: { ...none, paired: 1, unpaired: 1 },
    pension_and_unemployment_withdrawals: { ...none, unpaired: 1 },
    savings_deposits: { ...none, for_a_person: 1 },
    term_deposit_openings: { paired: 1, for_a_person: 1, unpaired: 1 },
  });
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
