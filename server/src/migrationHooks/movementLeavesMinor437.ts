import type { Database as DatabaseType } from "better-sqlite3";
import type { MinorColumnSpec } from "./moneyMinorRebuild.js";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/**
 * Migration 437: the movements family's leaf tables store their amounts in minor units
 * (docs/money-integers-plan.md §5.1): the tax settlements (an F22 one in pesos by law, a 1040 one in
 * dollars), the synthetic transfers (pesos by source), pending arrivals, the manual expense and income
 * entries and the mirror merges. No other table's trigger writes into them; their own flow triggers
 * read the amount, which the generated column still serves. Each table keeps its columns in order.
 */
const scales = MINOR_SCALES_V1;
const money = (column: string, currency: { column: string } | { fixed: string } | string, opts: { checks?: readonly string[] } = {}) =>
  minorAmountColumnsSql(column, typeof currency === "string" ? { column: currency } : currency, { scales, notNull: true, checks: opts.checks });

const TABLES: readonly { table: string; columns: readonly MinorColumnSpec[]; createSql: string }[] = [
  {
    table: "f22_settlements",
    columns: [{ column: "amount", currency: { fixed: "clp" } }],
    createSql: `CREATE TABLE "f22_settlements__minor" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tax_year INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('refund', 'payment', 'offset')),
  account_id INTEGER REFERENCES accounts(id),
  movement_id INTEGER REFERENCES movements(id) ON DELETE RESTRICT,
  offset_tax_year INTEGER,
  occurred_on TEXT NOT NULL,
  ${money("amount", { fixed: "clp" }, { checks: ["amount_minor > 0"] })},
  description TEXT NOT NULL,
  CHECK (
    (kind = 'offset' AND account_id IS NULL AND movement_id IS NULL AND offset_tax_year IS NOT NULL AND offset_tax_year <> tax_year)
    OR (kind <> 'offset' AND account_id IS NOT NULL AND offset_tax_year IS NULL)
  )
)`,
  },
  {
    table: "us_f1040_settlements",
    columns: [{ column: "amount", currency: { fixed: "usd" } }],
    createSql: `CREATE TABLE "us_f1040_settlements__minor" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tax_year INTEGER NOT NULL REFERENCES us_f1040_returns(tax_year) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('refund', 'payment')),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  movement_id INTEGER NOT NULL UNIQUE REFERENCES movements(id) ON DELETE RESTRICT,
  occurred_on TEXT NOT NULL,
  ${money("amount", { fixed: "usd" }, { checks: ["amount_minor > 0"] })},
  description TEXT NOT NULL
)`,
  },
  {
    table: "fintual_synthetic_retiro_transfers",
    columns: [{ column: "amount_clp", currency: { fixed: "clp" } }],
    createSql: `CREATE TABLE "fintual_synthetic_retiro_transfers__minor" (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE,
  ${money("amount_clp", { fixed: "clp" })},
  paid_on TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_on TEXT,
  confirmed_source TEXT CHECK (confirmed_source IN ('ultimos_xlsx', 'cartola')),
  CHECK ((confirmed_on IS NULL) = (confirmed_source IS NULL))
)`,
  },
  {
    table: "santander_synthetic_cc_payment_transfers",
    columns: [{ column: "amount_clp", currency: { fixed: "clp" } }],
    createSql: `CREATE TABLE "santander_synthetic_cc_payment_transfers__minor" (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE,
  ${money("amount_clp", { fixed: "clp" })},
  paid_on TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_on TEXT,
  confirmed_source TEXT CHECK (confirmed_source IN ('ultimos_xlsx', 'cartola')),
  CHECK ((confirmed_on IS NULL) = (confirmed_source IS NULL))
)`,
  },
  {
    table: "pending_arrivals",
    columns: [{ column: "amount", currency: { column: "currency" } }],
    createSql: `CREATE TABLE "pending_arrivals__minor" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('fintual_mail', 'racional_crawl', 'manual', 'tax_refund')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) > 0),
  requested_at TEXT NOT NULL,
  from_account_id INTEGER REFERENCES accounts(id),
  from_label TEXT NOT NULL CHECK (length(trim(from_label)) > 0),
  to_account_id INTEGER REFERENCES accounts(id),
  ${money("amount", "currency", { checks: ["amount_minor > 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_final INTEGER NOT NULL CHECK (amount_final IN (0, 1)),
  expected_on TEXT NOT NULL CHECK (expected_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  expected_on_stated INTEGER NOT NULL CHECK (expected_on_stated IN (0, 1)),
  cancel_until TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'landed', 'cancelled', 'expired')),
  landed_movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  resolved_by TEXT CHECK (resolved_by IN ('movement', 'wire_booking', 'cancel_mail', 'hand', 'first_import')),
  cancel_message_id TEXT,
  resolution_note TEXT,
  resolved_at TEXT,
  late_notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, source_ref),
  CHECK ((state = 'pending') = (resolved_at IS NULL)),
  CHECK ((state = 'pending') = (resolved_by IS NULL)),
  CHECK (landed_movement_id IS NULL OR state = 'landed'),
  CHECK (cancel_message_id IS NULL OR state = 'cancelled')
)`,
  },
  {
    table: "expense_entries",
    columns: [{ column: "amount", currency: { column: "currency" } }],
    createSql: `CREATE TABLE "expense_entries__minor" (
  id INTEGER PRIMARY KEY,
  ${money("amount", "currency", { checks: ["amount_minor >= 0"] })},
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  spent_on TEXT NOT NULL,
  category TEXT,
  note TEXT,
  import_batch_id INTEGER,
  expense_account_id INTEGER REFERENCES expense_accounts(id),
  kwh REAL,
  m3 REAL,
  months_covered INTEGER NOT NULL DEFAULT 1 CHECK (months_covered >= 1),
  merchant TEXT,
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  CHECK (expense_account_id IS NULL OR currency = 'clp')
)`,
  },
  {
    table: "income_entries",
    columns: [{ column: "amount", currency: { column: "currency" } }],
    createSql: `CREATE TABLE "income_entries__minor" (
  id INTEGER PRIMARY KEY,
  ${money("amount", "currency")},
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  received_on TEXT NOT NULL,
  source TEXT,
  note TEXT,
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL
)`,
  },
  {
    table: "movement_mirror_merges",
    columns: [{ column: "out_amount", currency: { column: "out_currency" } }, { column: "in_amount", currency: { column: "in_currency" } }],
    createSql: `CREATE TABLE "movement_mirror_merges__minor" (
  transfer_movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  out_movement_id INTEGER NOT NULL,
  out_occurred_on TEXT NOT NULL,
  ${money("out_amount", "out_currency")},
  out_currency TEXT NOT NULL REFERENCES currencies(code),
  out_units_delta REAL,
  out_note TEXT,
  in_movement_id INTEGER,
  in_statement_line_id INTEGER,
  in_statement_id INTEGER,
  in_occurred_on TEXT NOT NULL,
  ${money("in_amount", "in_currency")},
  in_currency TEXT NOT NULL REFERENCES currencies(code),
  in_units_delta REAL,
  in_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  out_listed_on TEXT,
  out_listed_description TEXT,
  out_listed_document_no TEXT,
  out_listed_period TEXT,
  in_listed_on TEXT,
  in_listed_description TEXT,
  in_listed_document_no TEXT,
  in_listed_period TEXT,
  out_listed_branch TEXT,
  out_listed_position INTEGER,
  in_listed_branch TEXT,
  in_listed_position INTEGER,
  CHECK (
    (in_movement_id IS NOT NULL) + (in_statement_line_id IS NOT NULL) + (in_statement_id IS NOT NULL) = 1
  )
)`,
  },
];

/**
 * The retired Excel import stored six monthly totals («Total mensual (Gasto)», 2017–2018) as the
 * spreadsheet's unrounded sums, fractions of a peso included (the real-data audit of 2026-12-15).
 * Stated money off the coin is repaired in the data (§9, decision 1): each is rounded to the peso,
 * half up (decision 3), with the flow and the evidence the insert trigger copied it into. Any other
 * off-coin row is left for the rebuild to refuse.
 */
function roundLegacyExcelMonthlyTotals(dbi: DatabaseType): void {
  const rows = dbi
    .prepare(
      `SELECT e.id, e.amount, e.flow_id FROM expense_entries e
       WHERE e.category = 'Total mensual (Gasto)' AND e.note LIKE 'import:excel|%' AND e.currency = 'clp'
         AND e.amount <> ROUND(e.amount)`
    )
    .all() as { id: number; amount: number; flow_id: number | null }[];
  const roundEntry = dbi.prepare(`UPDATE expense_entries SET amount = ? WHERE id = ?`);
  const roundFlow = dbi.prepare(`UPDATE flows SET amount = ? WHERE id = ? AND amount = ? AND currency = 'clp' AND counter_amount IS NULL`);
  const roundEvidence = dbi.prepare(
    `UPDATE flow_evidence SET stated_amount = ?
     WHERE source_table = 'expense_entries' AND source_row_id = ? AND flow_id = ? AND stated_amount = ? AND stated_currency = 'clp'`
  );
  for (const r of rows) {
    const pesos = Math.round(r.amount);
    roundEntry.run(pesos, r.id);
    if (r.flow_id == null) throw new Error(`migration 437: Excel total ${r.id} has no flow`);
    if (roundFlow.run(pesos, r.flow_id, r.amount).changes !== 1) {
      throw new Error(`migration 437: Excel total ${r.id}: flow ${r.flow_id} does not state the entry's amount`);
    }
    if (roundEvidence.run(pesos, r.id, r.flow_id, r.amount).changes !== 1) {
      throw new Error(`migration 437: Excel total ${r.id}: its evidence does not state the entry's amount`);
    }
  }
  if (rows.length > 0) console.log(`migration 437: ${rows.length} Excel monthly total(s) rounded to the peso, with their flows and evidence`);
}

export function runMovementLeavesMinor437(dbi: DatabaseType): void {
  roundLegacyExcelMonthlyTotals(dbi);
  for (const t of TABLES) {
    const report = rebuildWithMinorColumns(dbi, { table: t.table, scales, label: "migration 437", columns: t.columns, createSql: t.createSql });
    logMinorRebuild("migration 437", report);
  }
}
