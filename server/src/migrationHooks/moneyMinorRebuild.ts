import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Step 1 of a table's move to money in minor units (docs/money-integers-plan.md §5.1): the table is
 * rebuilt with `<column>_minor INTEGER` (the amount as a count of its currency's smallest coin) and the
 * old name as a VIRTUAL generated column (`<column>_minor` ÷ the currency's scale), so every reader,
 * trigger and SQL helper reading the old name reads exactly what it read before, while writers write
 * the integer.
 *
 * The caller states the new table (`createSql`, as `CREATE TABLE "<table>__minor" (…)`) and which
 * columns move; this helper:
 * 1. refuses a row whose amount is not a whole coin of its currency (or whose currency has no row in
 *    `currencies`), naming the first ones — never a silent rounding;
 * 2. copies every row, the amount as `CAST(ROUND(amount × scale) AS INTEGER)` (equal to `Math.round`
 *    for a whole coin);
 * 3. checks, before the old table goes, that every row reads back through the generated column within
 *    float noise of the stored amount, and returns how many differ at all (a stored sum such as
 *    1680,3799999999999 reads back 1680,38: same coins, another double);
 * 4. drops the old table, renames the new one with `legacy_alter_table` on (other tables' triggers
 *    name the table, and the modern rename re-parses them while it is gone), re-creates its indexes
 *    and its triggers in their original order — SQLite fires a table's triggers newest first and the
 *    change log depends on it — with only the watched / logged column renamed to `_minor` (the
 *    trigger builders state the same: `markInputTriggers.ts`), and checks the order.
 *
 * Foreign keys must be off when the table is referenced by ON DELETE CASCADE children (db.ts
 * `FOREIGN_KEYS_OFF_MIGRATIONS`). Pure: no `db` import (migration hooks run it); the whole-coin test is
 * the money module's (`isWholeCoin`), copied so the hook keeps doing what it did when it was written.
 */

export type MinorColumnSpec = {
  /** The amount column (`amount`, `total_amount`); its integer twin is `<column>_minor`. */
  column: string;
  /** The column naming the row's currency, or the one currency every row of the table is in. */
  currency: { column: string } | { fixed: string };
};

export type MinorRebuildSpec = {
  table: string;
  /** The new table, named `<table>__minor`. */
  createSql: string;
  columns: readonly MinorColumnSpec[];
  /** The migration's label, for errors. */
  label: string;
};

/** Per moved column: rows read, rows whose stored double differs from the coins' double. */
export type MinorRebuildReport = { table: string; rows: number; nonCanonical: Record<string, number> };

/** Copied from `isWholeCoin` (contracts `formats/money.ts`) when migration 432 was written. */
function isWholeCoin(amount: number, minorDigits: number): boolean {
  if (!Number.isFinite(amount)) return false;
  const inCoins = amount * 10 ** minorDigits;
  return Math.abs(Math.round(inCoins) - inCoins) <= Math.max(1e-4, 4 * Number.EPSILON * Math.abs(inCoins));
}

/**
 * The scale of each currency a generated amount column knows, frozen when migration 432 was written
 * (`currencies.minor_digits`). A currency missing here has no scale: its generated amount is NULL, so
 * a NOT NULL amount refuses the row and a nullable one must say so in a CHECK
 * ({@link minorAmountColumnsSql}). Every rebuild asserts the `currencies` rows still agree.
 */
const MINOR_SCALES: Readonly<Record<string, number>> = { clp: 1, usd: 100, eur: 100, uf: 10000 };

/** The generated column's divisor for the row's currency (`currencyExpr`: a column or a literal). */
function scaleCaseSql(currencyExpr: string): string {
  return `CASE ${currencyExpr} ${Object.entries(MINOR_SCALES)
    .map(([code, scale]) => `WHEN '${code}' THEN ${scale}`)
    .join(" ")} END`;
}

/**
 * The two column definitions of a moved amount, for a rebuild's `createSql`: `<column>_minor INTEGER`
 * (an integer, never a REAL — `typeof` — plus the caller's `checks` written on it) and `<column>` as
 * `<column>_minor` ÷ its currency's scale, VIRTUAL. `notNull`: both columns NOT NULL; otherwise both
 * NULL together and a non-null amount needs a known currency.
 */
export function minorAmountColumnsSql(
  column: string,
  currency: { column: string } | { fixed: string },
  opts: { notNull: boolean; checks?: readonly string[] }
): string {
  const minor = `${column}_minor`;
  const cur = "column" in currency ? currency.column : `'${currency.fixed}'`;
  const checks = [`CHECK (typeof(${minor}) = 'integer'${opts.notNull ? "" : ` OR ${minor} IS NULL`})`, ...(opts.checks ?? []).map((c) => `CHECK (${c})`)];
  const generated = `${column} REAL GENERATED ALWAYS AS (${minor} * 1.0 / ${scaleCaseSql(cur)}) VIRTUAL`;
  if (opts.notNull) return `${minor} INTEGER NOT NULL ${checks.join(" ")},\n  ${generated} NOT NULL`;
  return `${minor} INTEGER ${checks.join(" ")} CHECK (${minor} IS NULL OR ${scaleCaseSql(cur)} IS NOT NULL),\n  ${generated}`;
}

/** The `currencies` rows agree with {@link MINOR_SCALES}; throws naming the first that does not. */
function assertScalesAgree(dbi: DatabaseType, digitsOf: ReadonlyMap<string, number>, label: string): void {
  for (const [code, scale] of Object.entries(MINOR_SCALES)) {
    const d = digitsOf.get(code);
    if (d != null && 10 ** d !== scale) throw new Error(`${label}: currency ${code} has ${d} minor digits, the generated columns divide by ${scale}`);
  }
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * The change-log triggers watch the integer column: in a `mark_input_*` / `write_log_*` trigger,
 * `OLD.amount IS [NOT] NEW.amount` (quoted or not) becomes the `_minor` comparison — the same
 * condition, since one changes exactly when the other does. Every other use (a flow trigger copying
 * `NEW.amount` into `flows`) keeps reading the generated column.
 */
function renameInTrigger(name: string, sql: string, columns: readonly string[]): string {
  if (!/^(mark_input|write_log)_/.test(name)) return sql;
  let out = sql;
  for (const c of columns) {
    out = out
      .replace(new RegExp(`OLD\\.${c} IS (NOT )?NEW\\.${c}(?![A-Za-z0-9_])`, "g"), `OLD.${c}_minor IS $1NEW.${c}_minor`)
      .replace(new RegExp(`OLD\\."${c}" IS (NOT )?NEW\\."${c}"`, "g"), `OLD."${c}_minor" IS $1NEW."${c}_minor"`);
  }
  return out;
}

export function rebuildWithMinorColumns(dbi: DatabaseType, spec: MinorRebuildSpec): MinorRebuildReport {
  const { table, label } = spec;
  const fresh = `${table}__minor`;
  if (!spec.createSql.includes(`CREATE TABLE ${quoted(fresh)}`)) {
    throw new Error(`${label}: createSql must create ${quoted(fresh)}`);
  }
  const oldColumns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  if (oldColumns.length === 0) throw new Error(`${label}: ${table} does not exist`);
  for (const c of spec.columns) {
    if (!oldColumns.includes(c.column)) throw new Error(`${label}: ${table}.${c.column} does not exist`);
    if ("column" in c.currency && !oldColumns.includes(c.currency.column)) {
      throw new Error(`${label}: ${table}.${c.currency.column} does not exist`);
    }
  }

  const digitsOf = new Map(
    (dbi.prepare(`SELECT code, minor_digits FROM currencies`).all() as { code: string; minor_digits: number }[]).map((r) => [
      r.code,
      r.minor_digits,
    ])
  );
  assertScalesAgree(dbi, digitsOf, label);
  const currencyExpr = (c: MinorColumnSpec) => ("column" in c.currency ? quoted(c.currency.column) : `'${c.currency.fixed}'`);

  // 1. Every amount a whole coin of a known currency.
  const report: MinorRebuildReport = { table, rows: 0, nonCanonical: {} };
  for (const c of spec.columns) {
    const rows = dbi
      .prepare(`SELECT rowid AS id, ${quoted(c.column)} AS v, ${currencyExpr(c)} AS cur FROM ${quoted(table)} WHERE ${quoted(c.column)} IS NOT NULL`)
      .all() as { id: number; v: number; cur: string | null }[];
    const bad: string[] = [];
    let nonCanonical = 0;
    for (const r of rows) {
      const digits = r.cur == null ? undefined : digitsOf.get(r.cur);
      if (digits == null) {
        bad.push(`row ${r.id}: currency ${JSON.stringify(r.cur)} is not in currencies`);
        continue;
      }
      if (typeof r.v !== "number" || !isWholeCoin(r.v, digits) || !Number.isSafeInteger(Math.round(r.v * 10 ** digits))) {
        bad.push(`row ${r.id}: not a whole coin of ${r.cur} (${digits} decimals)`);
        continue;
      }
      if (Math.round(r.v * 10 ** digits) / 10 ** digits !== r.v) nonCanonical += 1;
    }
    if (bad.length > 0) {
      throw new Error(`${label}: ${table}.${c.column} has ${bad.length} amount(s) that are no whole coin: ${bad.slice(0, 5).join("; ")}`);
    }
    report.nonCanonical[c.column] = nonCanonical;
    report.rows = Math.max(report.rows, rows.length);
  }

  // 2. The new table, the rows copied.
  const indexes = dbi
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY rowid`)
    .all(table) as { sql: string }[];
  const triggers = dbi
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`)
    .all(table) as { name: string; sql: string }[];
  dbi.exec(spec.createSql);
  const moved = new Map(spec.columns.map((c) => [c.column, c]));
  const scaleCase = (c: MinorColumnSpec) =>
    `CASE ${currencyExpr(c)} ${[...digitsOf].map(([code, d]) => `WHEN '${code}' THEN ${10 ** d}`).join(" ")} END`;
  const targets = oldColumns.map((n) => quoted(moved.has(n) ? `${n}_minor` : n));
  const sources = oldColumns.map((n) => {
    const c = moved.get(n);
    return c == null ? quoted(n) : `CAST(ROUND(${quoted(n)} * ${scaleCase(c)}) AS INTEGER)`;
  });
  dbi.exec(`INSERT INTO ${quoted(fresh)} (rowid, ${targets.join(", ")}) SELECT rowid, ${sources.join(", ")} FROM ${quoted(table)}`);

  // 3. Read back through the generated columns.
  const count = (sql: string) => (dbi.prepare(sql).get() as { n: number }).n;
  const before = count(`SELECT COUNT(*) AS n FROM ${quoted(table)}`);
  const after = count(`SELECT COUNT(*) AS n FROM ${quoted(fresh)}`);
  if (before !== after) throw new Error(`${label}: ${table} copied ${after} of ${before} rows`);
  for (const c of spec.columns) {
    const col = quoted(c.column);
    const off = count(
      `SELECT COUNT(*) AS n FROM ${quoted(table)} o JOIN ${quoted(fresh)} n ON n.rowid = o.rowid
        WHERE (o.${col} IS NULL) <> (n.${col} IS NULL) OR ABS(o.${col} - n.${col}) > 1e-9 * MAX(1, ABS(o.${col}))`
    );
    if (off > 0) throw new Error(`${label}: ${off} row(s) of ${table}.${c.column} do not read back their amount`);
    const notIdentical = count(
      `SELECT COUNT(*) AS n FROM ${quoted(table)} o JOIN ${quoted(fresh)} n ON n.rowid = o.rowid WHERE o.${col} IS NOT n.${col}`
    );
    if (notIdentical !== report.nonCanonical[c.column]) {
      throw new Error(`${label}: ${table}.${c.column} reads back ${notIdentical} other double(s), expected ${report.nonCanonical[c.column]}`);
    }
  }

  // 4. Swap, then indexes and triggers in their order.
  dbi.exec(`DROP TABLE ${quoted(table)}`);
  const legacy = dbi.pragma("legacy_alter_table", { simple: true }) as number;
  dbi.pragma("legacy_alter_table = ON");
  try {
    dbi.exec(`ALTER TABLE ${quoted(fresh)} RENAME TO ${quoted(table)}`);
  } finally {
    dbi.pragma(`legacy_alter_table = ${legacy ? "ON" : "OFF"}`);
  }
  for (const ix of indexes) dbi.exec(ix.sql);
  const renamed = spec.columns.map((c) => c.column);
  for (const t of triggers) dbi.exec(renameInTrigger(t.name, t.sql, renamed));
  const order = (dbi.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`).all(table) as {
    name: string;
  }[]).map((r) => r.name);
  if (order.join(",") !== triggers.map((t) => t.name).join(",")) {
    throw new Error(`${label}: ${table} triggers changed order`);
  }
  return report;
}
