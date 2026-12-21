import type { Database as DatabaseType } from "better-sqlite3";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/**
 * Migration 436: the card statements' header amounts and their lines' amounts stored in minor units
 * (docs/history/money-integers-plan.md §5.1). Each table keeps its columns in their order, the amount's
 * integer twin where the amount was, and its other generated column (`source_kind`). The lines' kind
 * trigger, keyed on `UPDATE OF … amount …`, follows the integer (`rebuildWithMinorColumns`).
 */
const scales = MINOR_SCALES_V1;
const currency = { column: "currency" };
const money = (column: string) => minorAmountColumnsSql(column, currency, { scales, notNull: false });

const HEADER_AMOUNTS = ["saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior"];

const STATEMENTS = `CREATE TABLE "cc_statements__minor" (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_group TEXT NOT NULL,
  source_pdf TEXT NOT NULL,
  statement_date TEXT NOT NULL,
  period_from TEXT,
  period_to TEXT,
  pay_by TEXT,
  card_last4 TEXT,
  card_product TEXT,
  layout TEXT NOT NULL DEFAULT 'compact'
    CHECK (layout IN ('compact', 'wide', 'international_usd')),
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  ${money("saldo_anterior")},
  ${money("abono")},
  ${money("compras_cargos")},
  ${money("deuda_total")},
  ${money("monto_facturado")},
  ${money("monto_pagado_anterior")},
  monto_pagado_anterior_date TEXT,
  import_fingerprint TEXT,
  next_period_from TEXT,
  next_period_to TEXT,
  source_kind TEXT GENERATED ALWAYS AS (CASE
  WHEN substr(trim(source_pdf), 1, 22) = 'import:web-paste|open|' THEN 'listing_open'
  WHEN substr(trim(source_pdf), 1, 16) = 'import:web-paste' THEN 'listing_other'
  WHEN substr(trim(source_pdf), 1, 22) = 'import:santander-json|' THEN 'statement_json'
  WHEN substr(trim(source_pdf), 1, 7) = 'import:' OR trim(coalesce(source_pdf, '')) = '' THEN 'statement_other'
  ELSE 'statement_pdf'
END) VIRTUAL,
  UNIQUE(account_id, card_group, source_pdf, statement_date)
)`;

const LINES = `CREATE TABLE "cc_statement_lines__minor" (
  id INTEGER PRIMARY KEY,
  statement_id INTEGER NOT NULL REFERENCES cc_statements(id) ON DELETE CASCADE,
  transaction_date TEXT,
  posting_date TEXT,
  place TEXT,
  merchant TEXT,
  description_merged TEXT,
  country TEXT,
  amount_orig REAL,
  orig_currency TEXT,
  ${money("amount")},
  currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  installment_flag INTEGER NOT NULL DEFAULT 0 CHECK (installment_flag IN (0, 1)),
  nro_cuota_current INTEGER,
  nro_cuota_total INTEGER,
  ${money("cuota_amount")},
  interest_rate_text TEXT,
  tipo_cuota TEXT,
  dedupe_key TEXT,
  parser_row_id TEXT,
  raw_line TEXT,
  origin_card_last4 TEXT,
  cuota_purchase_kind TEXT
    CHECK (cuota_purchase_kind IS NULL OR cuota_purchase_kind IN ('cuota_comercio', 'precio_contado')),
  kind TEXT CHECK (kind IS NULL OR kind IN (
    'card_purchase', 'card_refund', 'installment_cuota', 'card_payment', 'card_debt_transfer', 'financing_charge'
  )),
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL
)`;

export function runCardStatementsMinor436(dbi: DatabaseType): void {
  for (const t of [
    { table: "cc_statements", columns: HEADER_AMOUNTS, createSql: STATEMENTS },
    { table: "cc_statement_lines", columns: ["amount", "cuota_amount"], createSql: LINES },
  ]) {
    const report = rebuildWithMinorColumns(dbi, {
      table: t.table,
      scales,
      label: "migration 436",
      columns: t.columns.map((column) => ({ column, currency })),
      createSql: t.createSql,
    });
    logMinorRebuild("migration 436", report);
  }
}
