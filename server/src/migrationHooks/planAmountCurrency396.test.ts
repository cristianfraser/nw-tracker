import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { FLOW_SOURCES_279, flowInsertTriggerSql } from "../flows/flowTriggerSpecs.js";
import { markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";
import { runPlanAmountCurrency396 } from "./planAmountCurrency396.js";

/** The mark specs of the three watched plan tables as migrations 270–395 installed them. */
const MARK_SPECS = [
  {
    table: "cc_installment_purchases",
    targets: (r: string) => [{ account: `${r}.account_id`, date: `${r}.purchase_date` }],
    watch: ["account_id", "purchase_date", "total_amount_clp", "cuotas_totales", "merchant"],
  },
  {
    table: "cc_installment_payments",
    targets: (r: string) => [
      {
        account: `(SELECT account_id FROM cc_installment_purchases WHERE id = ${r}.purchase_id)`,
        date: `(SELECT purchase_date FROM cc_installment_purchases WHERE id = ${r}.purchase_id)`,
      },
    ],
    watch: ["purchase_id", "pay_by_date", "amount_clp"],
  },
  {
    table: "cc_plan_prepayments",
    targets: (r: string) => [
      {
        account: `${r}.account_id`,
        date: `COALESCE((SELECT p.purchase_date FROM cc_installment_purchases p WHERE p.id = ${r}.purchase_id), ${r}.paid_on)`,
      },
    ],
    watch: ["account_id", "purchase_id", "paid_on", "amount_clp"],
  },
];

/** A scratch database with the five plan tables, their rows and their triggers as they stood before migration 396. */
function db395() {
  const dbi = new Database(":memory:");
  dbi.pragma("foreign_keys = ON");
  dbi.exec(`
    CREATE TABLE currencies (code TEXT PRIMARY KEY);
    INSERT INTO currencies (code) VALUES ('clp'), ('usd'), ('eur');
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE flows (id INTEGER PRIMARY KEY, kind TEXT, from_account_id INTEGER, to_account_id INTEGER, from_party_id INTEGER,
      to_party_id INTEGER, occurred_on TEXT, amount REAL, currency TEXT, counter_amount REAL, counter_currency TEXT, description TEXT,
      legacy_key TEXT);
    CREATE TABLE flow_evidence (id INTEGER PRIMARY KEY, flow_id INTEGER, source_kind TEXT, source_table TEXT, source_row_id INTEGER,
      document_key TEXT, stated_on TEXT, stated_amount REAL, stated_currency TEXT, stated_description TEXT, authority INTEGER);
    CREATE TABLE outside_parties (id INTEGER PRIMARY KEY, source TEXT, name_key TEXT);
    INSERT INTO outside_parties (source, name_key) VALUES ('system', 'unknown');
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
    CREATE TABLE cc_statement_lines (id INTEGER PRIMARY KEY);
    CREATE TABLE cc_facturado_financing_links (id INTEGER PRIMARY KEY);
    CREATE TABLE cc_installment_purchases (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      card_group TEXT NOT NULL,
      canonical_row_id TEXT NOT NULL,
      dedupe_key TEXT,
      parser_row_id_sample TEXT,
      source_pdf_sample TEXT,
      purchase_date TEXT NOT NULL,
      total_amount_clp INTEGER NOT NULL CHECK (total_amount_clp > 0),
      cuotas_totales INTEGER NOT NULL CHECK (cuotas_totales > 0),
      merchant TEXT,
      description_merged TEXT,
      matched_baseline_purchase_id TEXT, source TEXT NOT NULL DEFAULT 'pdf'
      CHECK (source IN ('pdf', 'manual')), first_due_month TEXT, twin_index INTEGER NOT NULL DEFAULT 0
      CHECK (twin_index >= 0), flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
      UNIQUE(account_id, card_group, canonical_row_id)
    );
    CREATE INDEX idx_cc_inst_purchases_account ON cc_installment_purchases(account_id);
    CREATE INDEX idx_cc_installment_purchases_flow ON cc_installment_purchases(flow_id);
    CREATE TABLE cc_installment_payments (
      id INTEGER PRIMARY KEY,
      purchase_id INTEGER NOT NULL REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
      pay_by_date TEXT NOT NULL,
      statement_date TEXT,
      source_pdf TEXT,
      amount_clp INTEGER NOT NULL CHECK (amount_clp > 0),
      cuota_current INTEGER,
      cuota_total INTEGER,
      parser_row_id TEXT, statement_period_month TEXT,
      UNIQUE(purchase_id, pay_by_date)
    );
    CREATE INDEX idx_cc_inst_payments_purchase ON cc_installment_payments(purchase_id);
    CREATE INDEX idx_cc_inst_payments_parser_row_id ON cc_installment_payments(parser_row_id);
    CREATE TABLE cc_plan_prepayments (
      purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      amount_clp INTEGER NOT NULL CHECK (amount_clp > 0),
      line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
      credit_line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_cc_plan_prepayments_account ON cc_plan_prepayments(account_id);
    CREATE TABLE cc_facturado_payment_charges (
      financing_link_id INTEGER NOT NULL REFERENCES cc_facturado_financing_links(id) ON DELETE CASCADE,
      flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      amount_clp INTEGER NOT NULL CHECK (amount_clp > 0),
      PRIMARY KEY (financing_link_id, flow_id)
    );
    CREATE TABLE cc_feed_installment_plans (
      purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('cuota_comercio', 'precio_contado')),
      cuotas_source TEXT NOT NULL CHECK (cuotas_source IN ('stamp_tax', 'feed_type')),
      stamp_tax_clp INTEGER,
      feed_file TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const columns = (t: string) => (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(t) as { name: string }[]).map((c) => c.name);
  // The triggers in the order the migrations created them: the write log (270) skips the plan's
  // `flow_id` (added by 279, after it), then the flow triggers (279+).
  for (const spec of MARK_SPECS) {
    for (const sql of markInputTriggerSql(spec)) dbi.exec(sql);
    dbi.exec(writeLogTriggerSql(spec.table, columns(spec.table).filter((c) => c !== "flow_id"), spec.watch)[0]!);
  }
  for (const t of ["cc_facturado_payment_charges", "cc_feed_installment_plans"]) {
    for (const sql of writeLogTriggerSql(t, columns(t), null)) dbi.exec(sql);
  }
  dbi.exec(flowInsertTriggerSql(FLOW_SOURCES_279.find((s) => s.table === "cc_installment_purchases")!));
  dbi.exec(`CREATE TRIGGER flow_cc_installment_purchases_ad AFTER DELETE ON cc_installment_purchases BEGIN
    DELETE FROM flows WHERE id = OLD.flow_id;
  END`);
  dbi.exec(`
    INSERT INTO accounts (id) VALUES (1), (2);
    INSERT INTO cc_statement_lines (id) VALUES (10), (11);
    INSERT INTO cc_facturado_financing_links (id) VALUES (5);
    INSERT INTO cc_installment_purchases (id, account_id, card_group, canonical_row_id, purchase_date, total_amount_clp, cuotas_totales, merchant, source)
      VALUES (1, 1, 'A', 'p1', '2030-01-05', 120000, 3, 'SHOP ONE', 'pdf'), (2, 1, 'A', 'p2', '2030-02-05', 60000, 6, 'SHOP TWO', 'manual');
    INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount_clp, cuota_current, cuota_total)
      VALUES (1, '2030-02-10', 40000, 1, 3), (1, '2030-03-10', 40000, 2, 3), (2, '2030-03-10', 10000, 1, 6);
    INSERT INTO cc_plan_prepayments (purchase_id, account_id, paid_on, amount_clp, line_id, credit_line_id) VALUES (2, 1, '2030-04-01', 50000, 10, 11);
    INSERT INTO cc_facturado_payment_charges (financing_link_id, flow_id, account_id, amount_clp) VALUES (5, 1, 2, 7000);
    INSERT INTO cc_feed_installment_plans (purchase_id, account_id, kind, cuotas_source, stamp_tax_clp) VALUES (2, 1, 'cuota_comercio', 'stamp_tax', 79);
    DELETE FROM mark_input_changes;
  `);
  return dbi;
}

const triggers = (dbi: Database.Database, table: string) =>
  dbi.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`).all(table) as { name: string; sql: string }[];
const indexes = (dbi: Database.Database, table: string) =>
  (dbi.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name`).all(table) as { name: string }[]).map((r) => r.name);
const TABLES = ["cc_installment_purchases", "cc_installment_payments", "cc_plan_prepayments", "cc_facturado_payment_charges", "cc_feed_installment_plans"];

describe("migration 396: the plan tables state an amount and its currency", () => {
  it("keeps every row and its amount, each in pesos", () => {
    const dbi = db395();
    const flowsBefore = dbi.prepare(`SELECT id, amount, currency FROM flows ORDER BY id`).all();
    dbi.pragma("foreign_keys = OFF");
    runPlanAmountCurrency396(dbi);
    expect(dbi.pragma("foreign_key_check")).toEqual([]);
    expect(dbi.prepare(`SELECT id, total_amount, currency, flow_id FROM cc_installment_purchases ORDER BY id`).all()).toEqual([
      { id: 1, total_amount: 120000, currency: "clp", flow_id: 1 },
      { id: 2, total_amount: 60000, currency: "clp", flow_id: 2 },
    ]);
    expect(dbi.prepare(`SELECT purchase_id, amount, currency FROM cc_installment_payments ORDER BY id`).all()).toEqual([
      { purchase_id: 1, amount: 40000, currency: "clp" },
      { purchase_id: 1, amount: 40000, currency: "clp" },
      { purchase_id: 2, amount: 10000, currency: "clp" },
    ]);
    expect(dbi.prepare(`SELECT purchase_id, amount, currency, line_id, credit_line_id FROM cc_plan_prepayments`).all()).toEqual([
      { purchase_id: 2, amount: 50000, currency: "clp", line_id: 10, credit_line_id: 11 },
    ]);
    expect(dbi.prepare(`SELECT amount, currency FROM cc_facturado_payment_charges`).all()).toEqual([{ amount: 7000, currency: "clp" }]);
    expect(dbi.prepare(`SELECT stamp_tax, stamp_tax_currency FROM cc_feed_installment_plans`).all()).toEqual([{ stamp_tax: 79, stamp_tax_currency: "clp" }]);
    expect(dbi.prepare(`SELECT id, amount, currency FROM flows ORDER BY id`).all()).toEqual(flowsBefore);
    for (const t of TABLES) {
      const cols = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(t) as { name: string }[]).map((c) => c.name);
      expect(cols.some((c) => c.endsWith("_clp")), t).toBe(false);
    }
    // The children still cascade from their plan.
    dbi.pragma("foreign_keys = ON");
    dbi.prepare(`DELETE FROM cc_installment_purchases WHERE id = 2`).run();
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM cc_installment_payments`).get()).toEqual({ n: 2 });
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM cc_plan_prepayments`).get()).toEqual({ n: 0 });
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM cc_feed_installment_plans`).get()).toEqual({ n: 0 });
  });

  it("re-creates every trigger and index in its order, reading the new columns", () => {
    const dbi = db395();
    const before = Object.fromEntries(TABLES.map((t) => [t, { triggers: triggers(dbi, t).map((r) => r.name), indexes: indexes(dbi, t) }]));
    dbi.pragma("foreign_keys = OFF");
    runPlanAmountCurrency396(dbi);
    dbi.pragma("foreign_keys = ON");
    for (const t of TABLES) {
      expect(triggers(dbi, t).map((r) => r.name), t).toEqual(before[t]!.triggers);
      expect(indexes(dbi, t), t).toEqual(before[t]!.indexes);
      for (const r of triggers(dbi, t)) expect(r.sql, r.name).not.toMatch(/\b(total_amount_clp|amount_clp|stamp_tax_clp)\b/);
    }
    // A plan written now opens its flow in its own currency.
    dbi.prepare(
      `INSERT INTO cc_installment_purchases (id, account_id, card_group, canonical_row_id, purchase_date, total_amount, currency, cuotas_totales, merchant)
       VALUES (3, 2, 'B', 'p3', '2030-05-05', 300.05, 'usd', 3, 'SHOP THREE')`
    ).run();
    expect(dbi.prepare(`SELECT f.amount, f.currency FROM flows f JOIN cc_installment_purchases p ON p.flow_id = f.id WHERE p.id = 3`).get()).toEqual({
      amount: 300.05,
      currency: "usd",
    });
    expect(dbi.prepare(`SELECT stated_amount, stated_currency FROM flow_evidence WHERE source_row_id = 3`).get()).toEqual({
      stated_amount: 300.05,
      stated_currency: "usd",
    });
    // A currency change is a watched change (a mark row), like the amount; a cuota's too.
    dbi.prepare(`DELETE FROM mark_input_changes`).run();
    dbi.prepare(`UPDATE cc_installment_purchases SET currency = 'eur' WHERE id = 3`).run();
    dbi.prepare(`UPDATE cc_installment_payments SET currency = 'usd' WHERE id = 1`).run();
    dbi.prepare(`UPDATE cc_facturado_payment_charges SET currency = 'usd'`).run();
    dbi.prepare(`UPDATE cc_feed_installment_plans SET stamp_tax_currency = 'usd'`).run();
    expect(dbi.prepare(`SELECT source, kind FROM mark_input_changes ORDER BY rowid`).all()).toEqual([
      { source: "cc_installment_purchases", kind: null },
      { source: "cc_installment_purchases", kind: null },
      { source: "cc_installment_payments", kind: null },
      { source: "cc_installment_payments", kind: null },
      { source: "cc_facturado_payment_charges", kind: "write" },
      { source: "cc_feed_installment_plans", kind: "write" },
    ]);
  });

  it("refuses a currency the app does not know, and has no default for it", () => {
    const dbi = db395();
    dbi.pragma("foreign_keys = OFF");
    runPlanAmountCurrency396(dbi);
    dbi.pragma("foreign_keys = ON");
    const insert = (currency: string | null) => () =>
      dbi
        .prepare(`INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount, currency) VALUES (1, '2031-01-10', 1.5, ?)`)
        .run(currency);
    expect(insert("xxx")).toThrow(/FOREIGN KEY/);
    expect(insert(null)).toThrow(/NOT NULL/);
    expect(() =>
      dbi.prepare(`INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount) VALUES (1, '2031-02-10', 1.5)`).run()
    ).toThrow(/NOT NULL/);
  });

  it("fails when a table is not the one it expects", () => {
    const dbi = db395();
    dbi.exec(`ALTER TABLE cc_installment_payments ADD COLUMN stray TEXT`);
    dbi.pragma("foreign_keys = OFF");
    expect(() => runPlanAmountCurrency396(dbi)).toThrow(/migration 396: cc_installment_payments has columns/);
  });

  it("refuses to run with foreign keys on, before it drops anything", () => {
    const dbi = db395();
    const counts = () => TABLES.map((t) => (dbi.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const before = counts();
    // With foreign keys on, dropping cc_installment_purchases would cascade-delete its cuotas,
    // prepayment and feed provenance.
    expect(() => runPlanAmountCurrency396(dbi)).toThrow(/migration 396: foreign keys are on/);
    expect(counts()).toEqual(before);
    const cols = (dbi.prepare(`SELECT name FROM pragma_table_info('cc_installment_purchases')`).all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("total_amount_clp");
  });
});
