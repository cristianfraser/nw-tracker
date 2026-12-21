import type { Database as DatabaseType } from "better-sqlite3";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/**
 * Migration 435: the card ledger's stated amounts stored in minor units (docs/history/money-integers-plan.md
 * §5.1). Each table keeps its columns in their order, the amount's integer twin where the amount was,
 * so the write-log builder gives the trigger text the rebuild re-creates.
 */
const scales = MINOR_SCALES_V1;
const cur = (column: string) => ({ column });
const money = (column: string, currency: string, opts: { notNull?: boolean; checks?: readonly string[] } = {}) =>
  minorAmountColumnsSql(column, cur(currency), { scales, notNull: opts.notNull ?? true, checks: opts.checks });

const TABLES: readonly { table: string; columns: readonly { column: string; currency: string }[]; createSql: string }[] = [
  {
    table: "cc_installment_purchases",
    columns: [{ column: "total_amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_installment_purchases__minor" (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_group TEXT NOT NULL,
  canonical_row_id TEXT NOT NULL,
  dedupe_key TEXT,
  parser_row_id_sample TEXT,
  source_pdf_sample TEXT,
  purchase_date TEXT NOT NULL,
  ${money("total_amount", "currency", { checks: ["total_amount_minor > 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuotas_totales INTEGER NOT NULL CHECK (cuotas_totales > 0),
  merchant TEXT,
  description_merged TEXT,
  source TEXT NOT NULL DEFAULT 'pdf' CHECK (source IN ('pdf', 'manual')),
  first_due_month TEXT,
  twin_index INTEGER NOT NULL DEFAULT 0 CHECK (twin_index >= 0),
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  UNIQUE(account_id, card_group, canonical_row_id)
)`,
  },
  {
    table: "cc_installment_payments",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_installment_payments__minor" (
  id INTEGER PRIMARY KEY,
  purchase_id INTEGER NOT NULL REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  pay_by_date TEXT NOT NULL,
  statement_date TEXT,
  source_pdf TEXT,
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuota_current INTEGER,
  cuota_total INTEGER,
  parser_row_id TEXT,
  statement_period_month TEXT,
  UNIQUE(purchase_id, pay_by_date)
)`,
  },
  {
    table: "cc_plan_prepayments",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_plan_prepayments__minor" (
  purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
  credit_line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  },
  {
    table: "cc_feed_installment_plans",
    columns: [{ column: "stamp_tax", currency: "stamp_tax_currency" }],
    createSql: `CREATE TABLE "cc_feed_installment_plans__minor" (
  purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cuota_comercio', 'precio_contado')),
  cuotas_source TEXT NOT NULL CHECK (cuotas_source IN ('stamp_tax', 'feed_type')),
  ${money("stamp_tax", "stamp_tax_currency", { notNull: false })},
  stamp_tax_currency TEXT NOT NULL REFERENCES currencies(code),
  feed_file TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  },
  {
    table: "cc_manual_payments",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_manual_payments__minor" (
  id INTEGER PRIMARY KEY,
  transfer_movement_id INTEGER NOT NULL UNIQUE REFERENCES movements(id) ON DELETE CASCADE,
  card_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '????-??-??'),
  planted_line_id INTEGER,
  confirmed_on TEXT,
  confirmed_by_line_merchant TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  },
  {
    table: "cc_planted_payment_lines",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_planted_payment_lines__minor" (
  line_id INTEGER PRIMARY KEY REFERENCES cc_statement_lines(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('cc_santander_receipt', 'cc_manual_payment', 'cc_financing_payment')),
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '????-??-??'),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  },
  {
    table: "cc_header_payment_legs",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_header_payment_legs__minor" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  statement_close_iso TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  paid_on TEXT NOT NULL,
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  source TEXT NOT NULL CHECK (source IN ('bank_debit', 'pay_by')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (account_id, statement_close_iso, currency, paid_on, amount_minor)
)`,
  },
  {
    table: "cc_annulled_purchases",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_annulled_purchases__minor" (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  merchant TEXT NOT NULL,
  purchase_date TEXT NOT NULL CHECK (purchase_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  annulled_on TEXT NOT NULL CHECK (annulled_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  basis TEXT NOT NULL CHECK (basis IN ('feed_drop', 'cupo_gap', 'statement_close', 'manual')),
  parser_row_id TEXT,
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  dedupe_key TEXT,
  origin_card_last4 TEXT,
  evidence TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  bank_credit INTEGER NOT NULL DEFAULT 0 CHECK (bank_credit IN (0, 1)),
  CHECK (annulled_on >= purchase_date)
)`,
  },
  {
    table: "cc_traspaso_deuda_links",
    columns: [
      { column: "from_amount", currency: "from_currency" },
      { column: "to_amount", currency: "to_currency" },
    ],
    createSql: `CREATE TABLE "cc_traspaso_deuda_links__minor" (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_line_id INTEGER NOT NULL UNIQUE REFERENCES cc_statement_lines(id) ON DELETE CASCADE,
  from_currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("from_amount", "from_currency", { checks: ["from_amount_minor > 0"] })},
  to_line_id INTEGER NOT NULL UNIQUE REFERENCES cc_statement_lines(id) ON DELETE CASCADE,
  to_currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("to_amount", "to_currency", { checks: ["to_amount_minor > 0"] })},
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (from_line_id <> to_line_id),
  CHECK (from_currency <> to_currency)
)`,
  },
  {
    table: "cc_feed_billing_close_amounts",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_feed_billing_close_amounts__minor" (
  close_id INTEGER NOT NULL REFERENCES cc_feed_billing_closes(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("amount", "currency")},
  PRIMARY KEY (close_id, currency)
)`,
  },
  {
    table: "cc_facturado_payment_charges",
    columns: [{ column: "amount", currency: "currency" }],
    createSql: `CREATE TABLE "cc_facturado_payment_charges__minor" (
  financing_link_id INTEGER NOT NULL REFERENCES cc_facturado_financing_links(id) ON DELETE CASCADE,
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (financing_link_id, flow_id)
)`,
  },
];

export function runCardLedgerMinor435(dbi: DatabaseType): void {
  for (const t of TABLES) {
    const report = rebuildWithMinorColumns(dbi, {
      table: t.table,
      scales,
      label: "migration 435",
      columns: t.columns.map((c) => ({ column: c.column, currency: cur(c.currency) })),
      createSql: t.createSql,
    });
    logMinorRebuild("migration 435", report);
  }
}
