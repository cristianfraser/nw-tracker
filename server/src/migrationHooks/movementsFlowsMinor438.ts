import type { Database as DatabaseType } from "better-sqlite3";
import { currentFlowInsertTriggerSql, FLOW_SOURCES } from "../flows/flowTriggerSpecs.js";
import type { MinorColumnSpec } from "./moneyMinorRebuild.js";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 438: movements, flows, flow evidence and flow parts store their amounts in minor units
 * (docs/history/money-integers-plan.md §5.1). They move together because the flow triggers of every source
 * table (`flows/flowTriggerSpecs.ts`) write `flows` and `flow_evidence`: once those two hold integers
 * the triggers write `_minor`, read from each source's own integer (a card line, a plan, a manual
 * expense or income entry moved in 435–437), and all five are reinstalled here in their places.
 *
 * `flow_parts` has no currency of its own (a part is in its flow's currency), which a generated column
 * cannot read: it keeps `amount_minor` only, no column under the old name, and its readers read the
 * integer with the flow's currency (user decision 2026-12-15).
 */
const scales = MINOR_SCALES_V1;
const money = (column: string, currency: string, opts: { notNull: boolean; checks?: readonly string[] }) =>
  minorAmountColumnsSql(column, { column: currency }, { scales, notNull: opts.notNull, checks: opts.checks });

const TABLES: readonly { table: string; columns: readonly MinorColumnSpec[]; createSql: string }[] = [
  {
    table: "flows",
    columns: [
      { column: "amount", currency: { column: "currency" } },
      { column: "counter_amount", currency: { column: "counter_currency" } },
    ],
    createSql: `CREATE TABLE "flows__minor" (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  from_account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  to_account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  from_party_id INTEGER REFERENCES outside_parties(id),
  to_party_id INTEGER REFERENCES outside_parties(id),
  occurred_on TEXT NOT NULL,
  ${money("amount", "currency", { notNull: true })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("counter_amount", "counter_currency", { notNull: false })},
  counter_currency TEXT REFERENCES currencies(code),
  description TEXT,
  legacy_key TEXT UNIQUE, retired_on TEXT, retired_key TEXT, retired_source_table TEXT, retired_document_key TEXT,
  CHECK (from_account_id IS NOT NULL OR from_party_id IS NOT NULL),
  CHECK (to_account_id IS NOT NULL OR to_party_id IS NOT NULL)
)`,
  },
  {
    table: "flow_evidence",
    columns: [{ column: "stated_amount", currency: { column: "stated_currency" } }],
    createSql: `CREATE TABLE "flow_evidence__minor" (
  id INTEGER PRIMARY KEY,
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'statement_pdf', 'statement_json', 'statement_other', 'estimate', 'listing_open', 'listing_stale', 'cartola', 'cartola_anchor',
    'daily_listing', 'mail_notice', 'mail_rebuilt', 'broker_document', 'legacy_import', 'receipt', 'manual',
    'payslip', 'plan', 'gap_mirror'
  )),
  source_table TEXT NOT NULL,
  source_row_id INTEGER NOT NULL,
  document_key TEXT,
  stated_on TEXT,
  ${money("stated_amount", "stated_currency", { notNull: false })},
  stated_currency TEXT,
  stated_description TEXT,
  authority INTEGER NOT NULL CHECK (authority IN (1, 2, 3)), stated_document_no TEXT, stated_period TEXT, stated_branch TEXT, stated_position INTEGER,
  UNIQUE (source_table, source_row_id)
)`,
  },
  {
    table: "flow_parts",
    columns: [{ column: "amount", currency: { parent: { table: "flows", key: "flow_id", column: "currency" } }, legacy: false }],
    createSql: `CREATE TABLE "flow_parts__minor" (
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'piece' CHECK (kind IN ('piece', 'principal', 'extra_principal', 'interest', 'insurance_fire', 'insurance_life', 'prepayment_charge', 'bank_fee')),
  category_id INTEGER REFERENCES cc_expense_categories(id),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  note TEXT,
  spent_on TEXT CHECK (spent_on IS NULL OR spent_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  PRIMARY KEY (flow_id, seq),
  CHECK (kind <> 'piece' OR category_id IS NOT NULL)
)`,
  },
  {
    table: "movements",
    columns: [
      { column: "amount", currency: { column: "currency" } },
      { column: "counter_amount", currency: { column: "counter_currency" } },
    ],
    createSql: `CREATE TABLE "movements__minor" (
  id INTEGER PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  from_account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  to_account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  ${money("amount", "currency", { notNull: true })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${money("counter_amount", "counter_currency", { notNull: false })},
  counter_currency TEXT REFERENCES currencies(code),
  occurred_on TEXT NOT NULL,
  note TEXT,
  units_delta REAL,
  flow_kind TEXT,
  counter_units_delta REAL, flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  CHECK (
    (
      account_id IS NOT NULL
      AND from_account_id IS NULL
      AND to_account_id IS NULL
    )
    OR (
      account_id IS NULL
      AND from_account_id IS NOT NULL
      AND to_account_id IS NOT NULL
      AND from_account_id != to_account_id
    )
  ),
  CHECK ((counter_amount_minor IS NULL) = (counter_currency IS NULL)),
  CHECK (counter_currency IS NULL OR (counter_currency != currency AND from_account_id IS NOT NULL))
)`,
  },
];

export function runMovementsFlowsMinor438(dbi: DatabaseType): void {
  for (const t of TABLES) {
    const report = rebuildWithMinorColumns(dbi, { table: t.table, scales, label: "migration 438", columns: t.columns, createSql: t.createSql });
    logMinorRebuild("migration 438", report);
  }
  for (const spec of FLOW_SOURCES) {
    reinstallTableTriggersInOrder(dbi, spec.table, { [`flow_${spec.table}_ai`]: currentFlowInsertTriggerSql(spec.table) }, "migration 438");
  }
}
