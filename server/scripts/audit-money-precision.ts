/**
 * Money precision audit (docs/money-integers-plan.md, phase 0): per stored money column, is every
 * amount a whole coin of its currency (so the column can become INTEGER minor units)?
 *
 *   npx tsx scripts/audit-money-precision.ts --db=/abs/path/copy.db [--json]
 *
 * READ-ONLY report on ONE explicit database file (no default: it never opens the live database).
 * Opens it with a readonly better-sqlite3 connection and imports nothing that loads `src/db.ts`
 * (which would migrate the file). Run it on a snapshot copy, never the live file.
 *
 * A whole coin: `x * 10^digits` within float noise of an integer (digits = `currencies.minor_digits`
 * of the audited file). A row whose currency is missing from that table is its own problem.
 * Amount values are personal data and are never printed: only row ids and error magnitudes.
 * Exit code 0 always, unless the file cannot be opened.
 */
import path from "node:path";
import Database from "better-sqlite3";
import { isWholeCoin } from "nw-tracker-contracts/formats/money";

function arg(name: string): string | undefined {
  const p = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : undefined;
}

const dbArg = arg("db");
if (!dbArg) {
  console.error("usage: npx tsx scripts/audit-money-precision.ts --db=<absolute path to a .db file> [--json]");
  console.error("--db is required: the audit never defaults to a database.");
  process.exit(2);
}
if (!path.isAbsolute(dbArg)) {
  console.error(`--db must be an absolute path, got: ${dbArg}`);
  process.exit(2);
}
const asJson = process.argv.includes("--json");

type Group = "money" | "derived";
interface MoneySpec {
  group: Group;
  table: string;
  amount: string;
  /** Currency column of the table itself, or a fixed code. */
  currency: { column: string } | { fixed: string };
  /** The currency lives on a parent row. */
  parent?: { table: string; childKey: string; parentKey: string; currencyColumn: string };
  /** Extra condition on the table alias `t`. */
  where?: string;
  note?: string;
}
interface QtySpec {
  table: string;
  column: string;
}

const own = (table: string, amount: string, column: string, group: Group = "money"): MoneySpec => ({
  group,
  table,
  amount,
  currency: { column },
});
const fixed = (table: string, amount: string, code: string): MoneySpec => ({
  group: "money",
  table,
  amount,
  currency: { fixed: code },
});

const MONEY_SPECS: MoneySpec[] = [
  // Card
  own("cc_statement_lines", "amount", "currency"),
  own("cc_statement_lines", "cuota_amount", "currency"),
  { ...own("cc_statement_lines", "amount_orig", "orig_currency"), where: "t.orig_currency IS NOT NULL" },
  own("cc_installment_purchases", "total_amount", "currency"),
  own("cc_installment_payments", "amount", "currency"),
  own("cc_plan_prepayments", "amount", "currency"),
  own("cc_feed_installment_plans", "stamp_tax", "stamp_tax_currency"),
  own("cc_manual_payments", "amount", "currency"),
  own("cc_planted_payment_lines", "amount", "currency"),
  own("cc_header_payment_legs", "amount", "currency"),
  own("cc_annulled_purchases", "amount", "currency"),
  own("credit_card_cupos", "amount", "currency"),
  own("cc_feed_billing_close_amounts", "amount", "currency"),
  own("cc_facturado_payment_charges", "amount", "currency"),
  own("cc_traspaso_deuda_links", "from_amount", "from_currency"),
  own("cc_traspaso_deuda_links", "to_amount", "to_currency"),
  // Statement header amounts, all in the statement's currency.
  ...["saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior"].map(
    (c) => own("cc_statements", c, "currency"),
  ),
  // Movements family
  own("movements", "amount", "currency"),
  own("movements", "counter_amount", "counter_currency"),
  own("flows", "amount", "currency"),
  own("flows", "counter_amount", "counter_currency"),
  {
    group: "money",
    table: "flow_parts",
    amount: "amount",
    currency: { column: "currency" },
    parent: { table: "flows", childKey: "flow_id", parentKey: "id", currencyColumn: "currency" },
    note: "currency = the parent flow's",
  },
  own("movement_mirror_merges", "out_amount", "out_currency"),
  own("movement_mirror_merges", "in_amount", "in_currency"),
  own("flow_evidence", "stated_amount", "stated_currency"),
  own("expense_entries", "amount", "currency"),
  own("income_entries", "amount", "currency"),
  fixed("fintual_synthetic_retiro_transfers", "amount_clp", "clp"),
  fixed("santander_synthetic_cc_payment_transfers", "amount_clp", "clp"),
  own("pending_arrivals", "amount", "currency"),
  fixed("f22_settlements", "amount", "clp"),
  fixed("us_f1040_settlements", "amount", "usd"),
  // Loans, payroll, dividends
  ...["balance_after", "min_payment", "max_payment"].map((c) => own("loan_payments", c, "loan_currency")),
  ...["principal", "extra_principal", "interest", "insurance_fire", "insurance_life", "prepayment_charge"].map((c) =>
    own("loan_payments", c, "payment_currency"),
  ),
  own("payroll_work_earnings", "liquido", "liquido_currency"),
  {
    group: "money",
    table: "payslip_lines",
    amount: "amount",
    currency: { column: "liquido_currency" },
    parent: { table: "payroll_work_earnings", childKey: "payslip_id", parentKey: "id", currencyColumn: "liquido_currency" },
    note: "no currency column; currency = the parent payslip's liquido_currency (FK payslip_id)",
  },
  own("movement_dividend_details", "gross_amount", "currency"),
  own("movement_dividend_details", "withholding_amount", "currency"),
  // Derived caches (decision 2): information only
  own("valuations", "value", "currency", "derived"),
  own("cc_owed_anchors", "amount", "currency", "derived"),
  own("cc_billing_month_metrics", "amount", "currency", "derived"),
];

const QTY_SPECS: QtySpec[] = [
  { table: "movements", column: "units_delta" },
  { table: "movements", column: "counter_units_delta" },
  { table: "valuations", column: "units_snapshot" },
  { table: "crypto_trade_details", column: "units" },
  { table: "crypto_trade_details", column: "fee_amount" },
  { table: "movement_dividend_details", column: "position_qty" },
  { table: "movement_dividend_details", column: "per_share_amount" },
];

const SAMPLE_LIMIT = 5;

/** Whole-coin test: the money module's own (`isWholeCoin`), so the audit and `toMinor` agree exactly. */
function coinError(x: number, digits: number): { scaled: number; rounded: number; err: number; whole: boolean } {
  const scaled = x * 10 ** digits;
  const rounded = Math.round(scaled);
  const err = Math.abs(rounded - scaled);
  const whole = isWholeCoin(x, digits) && Number.isSafeInteger(rounded);
  return { scaled, rounded, err, whole };
}

/** Decimals of the shortest round-trip representation, exponent notation included. */
function decimalsOf(n: number): number {
  const s = String(n);
  const m = /^-?(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(s);
  if (!m) throw new Error(`unexpected number representation: ${s}`);
  const frac = m[2] ?? "";
  const exp = m[3] === undefined ? 0 : Number(m[3]);
  return Math.max(0, frac.length - exp);
}

const db = (() => {
  try {
    return new Database(dbArg, { readonly: true, fileMustExist: true });
  } catch (e) {
    console.error(`cannot open ${dbArg}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
})();

const digitsByCode = new Map<string, number>();
for (const r of db.prepare(`SELECT code, minor_digits FROM currencies`).all() as { code: string; minor_digits: number }[]) { // sql-rows-ok: audited file, not the app database
  digitsByCode.set(r.code, r.minor_digits);
}

const tableCols = new Map<string, Set<string> | null>();
function columnsOf(table: string): Set<string> | null {
  const hit = tableCols.get(table);
  if (hit !== undefined) return hit;
  const rows = db.prepare(`SELECT name FROM pragma_table_xinfo(?)`).all(table) as { name: string }[]; // sql-rows-ok: audited file, not the app database
  // table_xinfo: a moved amount is a generated column, which table_info leaves out.
  const cols = rows.length === 0 ? null : new Set(rows.map((r) => r.name));
  tableCols.set(table, cols);
  return cols;
}

interface MoneyResult {
  group: Group;
  column: string;
  currency_column: string;
  note?: string;
  skipped?: string;
  rows: number;
  nulls: number;
  non_coin_rows: number;
  /** Whole coins whose stored double is not the coins' own double (1680,3799999999999): they read back changed after the move. */
  non_canonical_rows: number;
  max_error: number;
  max_abs_minor: number;
  non_coin_samples: (number | string)[];
  unknown_currency_rows: number;
  unknown_currency_codes: string[];
  unknown_currency_samples: (number | string)[];
  non_numeric_rows: number;
  non_numeric_samples: (number | string)[];
  unsafe_minor_rows: number;
}

function missingReason(spec: MoneySpec): string | null {
  const cols = columnsOf(spec.table);
  if (!cols) return `table ${spec.table} does not exist`;
  if (!cols.has(spec.amount)) return `column ${spec.table}.${spec.amount} does not exist`;
  if ("column" in spec.currency && !spec.parent && !cols.has(spec.currency.column)) {
    return `column ${spec.table}.${spec.currency.column} does not exist`;
  }
  if (spec.parent) {
    const pc = columnsOf(spec.parent.table);
    if (!pc) return `parent table ${spec.parent.table} does not exist`;
    if (!cols.has(spec.parent.childKey)) return `column ${spec.table}.${spec.parent.childKey} does not exist`;
    if (!pc.has(spec.parent.parentKey) || !pc.has(spec.parent.currencyColumn)) {
      return `parent columns on ${spec.parent.table} do not exist`;
    }
  }
  return null;
}

function auditMoney(spec: MoneySpec): MoneyResult {
  const currencyLabel = "fixed" in spec.currency ? `'${spec.currency.fixed}' (fixed)` : spec.parent ? `${spec.parent.table}.${spec.parent.currencyColumn}` : spec.currency.column;
  const res: MoneyResult = {
    group: spec.group,
    column: `${spec.table}.${spec.amount}`,
    currency_column: currencyLabel,
    ...(spec.note ? { note: spec.note } : {}),
    rows: 0,
    nulls: 0,
    non_coin_rows: 0,
    max_error: 0,
    max_abs_minor: 0,
    non_coin_samples: [],
    non_canonical_rows: 0,
    unknown_currency_rows: 0,
    unknown_currency_codes: [],
    unknown_currency_samples: [],
    non_numeric_rows: 0,
    non_numeric_samples: [],
    unsafe_minor_rows: 0,
  };
  const reason = missingReason(spec);
  if (reason) {
    res.skipped = reason;
    return res;
  }
  const curExpr = "fixed" in spec.currency ? `'${spec.currency.fixed}'` : spec.parent ? "p." + spec.parent.currencyColumn : "t." + spec.currency.column;
  const join = spec.parent ? `JOIN "${spec.parent.table}" p ON p."${spec.parent.parentKey}" = t."${spec.parent.childKey}"` : "";
  const where = spec.where ? `WHERE ${spec.where}` : "";
  const sql = `SELECT t.rowid AS id, t."${spec.amount}" AS v, ${curExpr} AS cur FROM "${spec.table}" t ${join} ${where}`;
  const unknownCodes = new Set<string>();
  for (const r of db.prepare(sql).iterate() as Iterable<{ id: number; v: unknown; cur: string | null }>) { // sql-rows-ok: audited file, not the app database
    if (r.v === null) {
      res.nulls++;
      continue;
    }
    res.rows++;
    if (typeof r.v !== "number" || !Number.isFinite(r.v)) {
      res.non_numeric_rows++;
      if (res.non_numeric_samples.length < SAMPLE_LIMIT) res.non_numeric_samples.push(r.id);
      continue;
    }
    const digits = r.cur === null ? undefined : digitsByCode.get(r.cur);
    if (digits === undefined) {
      res.unknown_currency_rows++;
      unknownCodes.add(r.cur === null ? "(null)" : r.cur);
      if (res.unknown_currency_samples.length < SAMPLE_LIMIT) res.unknown_currency_samples.push(r.id);
      continue;
    }
    const c = coinError(r.v, digits);
    if (Number.isFinite(c.rounded) && Math.abs(c.rounded) > res.max_abs_minor) res.max_abs_minor = Math.abs(c.rounded);
    if (!Number.isSafeInteger(c.rounded)) res.unsafe_minor_rows++;
    if (!c.whole) {
      res.non_coin_rows++;
      if (c.err > res.max_error) res.max_error = c.err;
      if (res.non_coin_samples.length < SAMPLE_LIMIT) res.non_coin_samples.push(r.id);
    } else if (c.rounded / 10 ** digits !== r.v) {
      res.non_canonical_rows++;
    }
  }
  res.unknown_currency_codes = [...unknownCodes].sort();
  return res;
}

interface QtyResult {
  column: string;
  skipped?: string;
  rows: number;
  nulls: number;
  max_decimals: number;
}

function auditQty(spec: QtySpec): QtyResult {
  const res: QtyResult = { column: `${spec.table}.${spec.column}`, rows: 0, nulls: 0, max_decimals: 0 };
  const cols = columnsOf(spec.table);
  if (!cols) return { ...res, skipped: `table ${spec.table} does not exist` };
  if (!cols.has(spec.column)) return { ...res, skipped: `column ${spec.table}.${spec.column} does not exist` };
  for (const r of db.prepare(`SELECT "${spec.column}" AS v FROM "${spec.table}"`).iterate() as Iterable<{ v: unknown }>) { // sql-rows-ok: audited file, not the app database
    if (r.v === null) {
      res.nulls++;
      continue;
    }
    res.rows++;
    if (typeof r.v !== "number" || !Number.isFinite(r.v)) throw new Error(`${res.column}: a non-numeric value is stored`);
    res.max_decimals = Math.max(res.max_decimals, decimalsOf(r.v));
  }
  return res;
}

const money = MONEY_SPECS.map(auditMoney);
const quantities = QTY_SPECS.map(auditQty);
const currencies = [...digitsByCode].map(([code, digits]) => ({ code, minor_digits: digits }));
db.close();

if (asJson) {
  console.log(JSON.stringify({ db: dbArg, currencies, money, quantities }, null, 2));
} else {
  const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));
  const num = (n: number): string => (n === 0 ? "0" : n < 1e-3 || n >= 1e9 ? n.toExponential(2) : String(Number(n.toPrecision(4))));
  const header = ["column", "currency", "rows", "nulls", "non-coin", "non-canonical", "max err", "max |minor|", "sample ids"];
  const printGroup = (title: string, group: Group): void => {
    console.log(`\n${title}`);
    const rows: string[][] = [header];
    const notes: string[] = [];
    for (const r of money.filter((m) => m.group === group)) {
      if (r.skipped) {
        notes.push(`  skipped ${r.column}: ${r.skipped}`);
        continue;
      }
      rows.push([
        r.column,
        r.currency_column,
        String(r.rows),
        String(r.nulls),
        String(r.non_coin_rows),
        String(r.non_canonical_rows),
        num(r.max_error),
        String(r.max_abs_minor),
        r.non_coin_samples.join(","),
      ]);
      if (r.note) notes.push(`  note ${r.column}: ${r.note}`);
      if (r.unknown_currency_rows > 0) {
        notes.push(
          `  PROBLEM ${r.column}: ${r.unknown_currency_rows} rows with a currency missing from currencies (${r.unknown_currency_codes.join(",")}); ids ${r.unknown_currency_samples.join(",")}`,
        );
      }
      if (r.non_numeric_rows > 0) notes.push(`  PROBLEM ${r.column}: ${r.non_numeric_rows} non-numeric values; ids ${r.non_numeric_samples.join(",")}`);
      if (r.unsafe_minor_rows > 0) notes.push(`  PROBLEM ${r.column}: ${r.unsafe_minor_rows} rows whose minor units are not a safe integer`);
    }
    const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
    for (const r of rows) console.log("  " + r.map((c, i) => pad(c, widths[i] ?? 0)).join("  "));
    for (const n of notes) console.log(n);
  };
  console.log(`Money precision audit of ${dbArg}`);
  console.log(`currencies: ${currencies.map((c) => `${c.code}=${c.minor_digits}`).join(" ")}`);
  printGroup("Stated money columns (must be whole coins)", "money");
  printGroup("Derived caches (decision 2, stay decimal) - information only", "derived");
  console.log("\nQuantities (information only, no coin rule)");
  for (const q of quantities) {
    console.log(q.skipped ? `  skipped ${q.column}: ${q.skipped}` : `  ${pad(q.column, 42)} rows ${q.rows}  nulls ${q.nulls}  max decimals ${q.max_decimals}`);
  }
}
