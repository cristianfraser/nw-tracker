import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Migration 396 hook (docs/card-billing-frame-plan.md, wave 4): a cuota plan is a contract in its
 * card's billing frame, which is not always pesos, so the plan tables state an amount and its
 * currency instead of a peso-named column:
 *
 * - `cc_installment_purchases.total_amount_clp` → `total_amount` + `currency`
 * - `cc_installment_payments.amount_clp` → `amount` + `currency`
 * - `cc_plan_prepayments.amount_clp` → `amount` + `currency`
 * - `cc_facturado_payment_charges.amount_clp` → `amount` + `currency`
 * - `cc_feed_installment_plans.stamp_tax_clp` → `stamp_tax` + `stamp_tax_currency` (the Santander
 *   feed's stamp tax, pesos by source; the table's `kind` is the cuota kind, so the currency is named
 *   after its amount)
 *
 * Every row on file is pesos (the columns said so) and is copied with `currency = 'clp'`. The
 * currencies reference `currencies(code)` and have no default: a writer states it. The amounts are
 * REAL (a dollar plan holds cents); positivity checks are kept.
 *
 * Each table is rebuilt (a column changes type and a referencing column with a non-null default
 * cannot be added in place), its rows copied and counted, the amounts compared row by row, its
 * indexes re-created and its triggers re-created from the ones on file in their order (SQLite fires
 * one event's triggers newest first), the ones that name the old column reading the new ones. The
 * swaps run in legacy rename mode, so the references other tables and triggers make to these
 * tables keep naming them. Runs with foreign keys off (three tables reference
 * `cc_installment_purchases`) and throws at its start when they are on; every table's row count is
 * taken before the first drop and compared after the last swap; the runner checks foreign keys
 * before it commits. Pure: no `db`
 * import (the module graph is still loading when it runs).
 */

type TriggerRow = { name: string; sql: string };

type TableRebuild = {
  table: string;
  /** The new table, named `<table>_396`. */
  create: string;
  /** Columns copied as they are. */
  kept: readonly string[];
  /** Old amount column → new amount column (and the new currency column, set to 'clp'). */
  amount: { from: string; to: string; currency: string };
  /** Trigger name → exact replacements `[from, to, times]`; any other trigger must not name the old column. */
  triggerEdits: Readonly<Record<string, readonly (readonly [string, string, number])[]>>;
};

const REBUILDS: readonly TableRebuild[] = [
  {
    table: "cc_installment_purchases",
    create: `CREATE TABLE cc_installment_purchases_396 (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_group TEXT NOT NULL,
  canonical_row_id TEXT NOT NULL,
  dedupe_key TEXT,
  parser_row_id_sample TEXT,
  source_pdf_sample TEXT,
  purchase_date TEXT NOT NULL,
  total_amount REAL NOT NULL CHECK (total_amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuotas_totales INTEGER NOT NULL CHECK (cuotas_totales > 0),
  merchant TEXT,
  description_merged TEXT,
  matched_baseline_purchase_id TEXT,
  source TEXT NOT NULL DEFAULT 'pdf' CHECK (source IN ('pdf', 'manual')),
  first_due_month TEXT,
  twin_index INTEGER NOT NULL DEFAULT 0 CHECK (twin_index >= 0),
  flow_id INTEGER REFERENCES flows(id) ON DELETE SET NULL,
  UNIQUE(account_id, card_group, canonical_row_id)
)`,
    kept: [
      "id", "account_id", "card_group", "canonical_row_id", "dedupe_key", "parser_row_id_sample", "source_pdf_sample",
      "purchase_date", "cuotas_totales", "merchant", "description_merged", "matched_baseline_purchase_id", "source",
      "first_due_month", "twin_index", "flow_id",
    ],
    amount: { from: "total_amount_clp", to: "total_amount", currency: "currency" },
    triggerEdits: {
      mark_input_cc_installment_purchases_au: [
        [
          "OLD.total_amount_clp IS NOT NEW.total_amount_clp",
          "OLD.total_amount IS NOT NEW.total_amount OR OLD.currency IS NOT NEW.currency",
          1,
        ],
      ],
      write_log_cc_installment_purchases_au: [
        ["OLD.total_amount_clp IS NEW.total_amount_clp", "OLD.total_amount IS NEW.total_amount AND OLD.currency IS NEW.currency", 1],
      ],
      flow_cc_installment_purchases_ai: [["NEW.total_amount_clp, 'clp'", "NEW.total_amount, NEW.currency", 2]],
    },
  },
  {
    table: "cc_installment_payments",
    create: `CREATE TABLE cc_installment_payments_396 (
  id INTEGER PRIMARY KEY,
  purchase_id INTEGER NOT NULL REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  pay_by_date TEXT NOT NULL,
  statement_date TEXT,
  source_pdf TEXT,
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  cuota_current INTEGER,
  cuota_total INTEGER,
  parser_row_id TEXT,
  statement_period_month TEXT,
  UNIQUE(purchase_id, pay_by_date)
)`,
    kept: [
      "id", "purchase_id", "pay_by_date", "statement_date", "source_pdf", "cuota_current", "cuota_total", "parser_row_id",
      "statement_period_month",
    ],
    amount: { from: "amount_clp", to: "amount", currency: "currency" },
    triggerEdits: {
      mark_input_cc_installment_payments_au: [
        ["OLD.amount_clp IS NOT NEW.amount_clp", "OLD.amount IS NOT NEW.amount OR OLD.currency IS NOT NEW.currency", 1],
      ],
      write_log_cc_installment_payments_au: [
        ["OLD.amount_clp IS NEW.amount_clp", "OLD.amount IS NEW.amount AND OLD.currency IS NEW.currency", 1],
      ],
    },
  },
  {
    table: "cc_plan_prepayments",
    create: `CREATE TABLE cc_plan_prepayments_396 (
  purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
  credit_line_id INTEGER UNIQUE REFERENCES cc_statement_lines(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
    kept: ["purchase_id", "account_id", "paid_on", "line_id", "credit_line_id", "created_at"],
    amount: { from: "amount_clp", to: "amount", currency: "currency" },
    triggerEdits: {
      mark_input_cc_plan_prepayments_au: [
        ["OLD.amount_clp IS NOT NEW.amount_clp", "OLD.amount IS NOT NEW.amount OR OLD.currency IS NOT NEW.currency", 1],
      ],
      write_log_cc_plan_prepayments_au: [
        ["OLD.amount_clp IS NEW.amount_clp", "OLD.amount IS NEW.amount AND OLD.currency IS NEW.currency", 1],
      ],
    },
  },
  {
    table: "cc_facturado_payment_charges",
    create: `CREATE TABLE cc_facturado_payment_charges_396 (
  financing_link_id INTEGER NOT NULL REFERENCES cc_facturado_financing_links(id) ON DELETE CASCADE,
  flow_id INTEGER NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (financing_link_id, flow_id)
)`,
    kept: ["financing_link_id", "flow_id", "account_id"],
    amount: { from: "amount_clp", to: "amount", currency: "currency" },
    triggerEdits: {
      write_log_cc_facturado_payment_charges_au: [
        [`OLD."amount_clp" IS NOT NEW."amount_clp"`, `OLD."amount" IS NOT NEW."amount" OR OLD."currency" IS NOT NEW."currency"`, 1],
      ],
    },
  },
  {
    table: "cc_feed_installment_plans",
    create: `CREATE TABLE cc_feed_installment_plans_396 (
  purchase_id INTEGER PRIMARY KEY REFERENCES cc_installment_purchases(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cuota_comercio', 'precio_contado')),
  cuotas_source TEXT NOT NULL CHECK (cuotas_source IN ('stamp_tax', 'feed_type')),
  stamp_tax REAL,
  stamp_tax_currency TEXT NOT NULL REFERENCES currencies(code),
  feed_file TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
    kept: ["purchase_id", "account_id", "kind", "cuotas_source", "feed_file", "created_at"],
    amount: { from: "stamp_tax_clp", to: "stamp_tax", currency: "stamp_tax_currency" },
    triggerEdits: {
      write_log_cc_feed_installment_plans_au: [
        [
          `OLD."stamp_tax_clp" IS NOT NEW."stamp_tax_clp"`,
          `OLD."stamp_tax" IS NOT NEW."stamp_tax" OR OLD."stamp_tax_currency" IS NOT NEW."stamp_tax_currency"`,
          1,
        ],
      ],
    },
  },
];

/** `sql` with each piece replaced exactly `times` times; throws when the trigger's shape is not the one on file. */
function edit(name: string, sql: string, pieces: readonly (readonly [string, string, number])[]): string {
  let out = sql;
  for (const [from, to, times] of pieces) {
    const n = out.split(from).length - 1;
    if (n !== times) throw new Error(`migration 396: trigger ${name} names «${from}» ${n} time(s), expected ${times}`);
    out = out.split(from).join(to);
  }
  return out;
}

/** The trigger reading the new columns; throws when it still names the old one. */
function triggerSql396(r: TableRebuild, t: TriggerRow): string {
  const pieces = r.triggerEdits[t.name];
  const sql = pieces ? edit(t.name, t.sql, pieces) : t.sql;
  if (new RegExp(`\\b${r.amount.from}\\b`).test(sql)) {
    throw new Error(`migration 396: trigger ${t.name} on ${r.table} still names ${r.amount.from}`);
  }
  return sql;
}

function rebuild(dbi: DatabaseType, r: TableRebuild): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(r.table) as { name: string }[]).map((c) => c.name);
  const expected = [...r.kept, r.amount.from].sort();
  if (columns.slice().sort().join(",") !== expected.join(",")) {
    throw new Error(`migration 396: ${r.table} has columns ${columns.join(", ")}, expected ${expected.join(", ")}`);
  }
  const triggers = dbi
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`)
    .all(r.table) as TriggerRow[];
  for (const name of Object.keys(r.triggerEdits)) {
    if (!triggers.some((t) => t.name === name)) throw new Error(`migration 396: trigger ${name} is not installed on ${r.table}`);
  }
  const rewritten = triggers.map((t) => ({ name: t.name, sql: triggerSql396(r, t) }));
  const indexes = dbi
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name = ? ORDER BY rowid`)
    .all(r.table) as { name: string; sql: string }[];

  const newTable = `${r.table}_396`;
  dbi.exec(r.create);
  dbi.exec(
    `INSERT INTO ${newTable} (${r.kept.join(", ")}, ${r.amount.to}, ${r.amount.currency})
     SELECT ${r.kept.join(", ")}, ${r.amount.from}, 'clp' FROM ${r.table}`
  );
  // Every row reads the same amount it stored (by the kept key columns: the copy keeps them all).
  const key = r.kept.filter((c) => ["id", "purchase_id", "financing_link_id", "flow_id"].includes(c));
  const differing = (
    dbi
      .prepare(
        `SELECT COUNT(*) AS n FROM ${r.table} o JOIN ${newTable} n ON ${key.map((c) => `n.${c} IS o.${c}`).join(" AND ")}
         WHERE NOT (n.${r.amount.to} IS o.${r.amount.from} OR n.${r.amount.to} = o.${r.amount.from})`
      )
      .get() as { n: number }
  ).n;
  if (differing > 0) throw new Error(`migration 396: ${differing} ${r.table} row(s) read a different amount`);
  dbi.exec(`DROP TABLE ${r.table}`);
  dbi.pragma("legacy_alter_table = ON");
  try {
    dbi.exec(`ALTER TABLE ${newTable} RENAME TO ${r.table}`);
  } finally {
    dbi.pragma("legacy_alter_table = OFF");
  }
  for (const ix of indexes) dbi.exec(ix.sql);
  for (const t of rewritten) dbi.exec(t.sql);
  const names = (
    dbi.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`).all(r.table) as { name: string }[]
  ).map((t) => t.name);
  if (names.join(",") !== triggers.map((t) => t.name).join(",")) {
    throw new Error(`migration 396: ${r.table} triggers changed (${triggers.map((t) => t.name).join(",")} → ${names.join(",")})`);
  }
}

/**
 * Every table's row count (and each rebuilt table's amount total), read before the first drop and
 * compared after the last swap: a drop's cascade into any table, a rebuilt one or another, is a
 * changed count.
 */
function tableCensus(dbi: DatabaseType, amountColumn: (r: TableRebuild) => string): Map<string, string> {
  const tables = (
    dbi
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[]
  ).map((t) => t.name);
  const census = new Map<string, string>();
  for (const table of tables) {
    const rebuilt = REBUILDS.find((r) => r.table === table);
    const row = dbi
      .prepare(`SELECT COUNT(*) AS n${rebuilt ? `, TOTAL(${amountColumn(rebuilt)}) AS total` : ""} FROM "${table}"`)
      .get() as { n: number; total?: number };
    census.set(table, rebuilt ? `${row.n} row(s) totalling ${row.total}` : `${row.n} row(s)`);
  }
  return census;
}

export function runPlanAmountCurrency396(dbi: DatabaseType): void {
  // With foreign keys on, a DROP TABLE deletes its rows first and their cascades delete the rows
  // that reference them: the migration runner turns them off (FOREIGN_KEYS_OFF_MIGRATIONS).
  if (dbi.pragma("foreign_keys", { simple: true }) !== 0) {
    throw new Error("migration 396: foreign keys are on — rebuilding referenced tables would cascade-delete their children");
  }
  const before = tableCensus(dbi, (r) => r.amount.from);
  for (const r of REBUILDS) rebuild(dbi, r);
  const after = tableCensus(dbi, (r) => r.amount.to);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((t) => before.get(t) !== after.get(t))
    .map((t) => `${t}: ${before.get(t) ?? "absent"} → ${after.get(t) ?? "absent"}`);
  if (changed.length > 0) throw new Error(`migration 396: tables changed by the rebuild (${changed.join("; ")})`);
}
