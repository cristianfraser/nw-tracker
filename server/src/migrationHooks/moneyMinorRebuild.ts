import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Step 1 of a table's move to money in minor units (docs/history/money-integers-plan.md §5.1): the table is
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
 * Foreign keys must be off when another table references this one (db.ts `FOREIGN_KEYS_OFF_MIGRATIONS`):
 * with them on, the DROP deletes the children through their cascades, and `foreign_key_check` cannot see
 * rows that are gone — so the helper throws instead. An AUTOINCREMENT table keeps its `sqlite_sequence`
 * high-water mark (the drop removes it; a deleted id must never come back). Pure: no `db` import (migration hooks run it); the whole-coin test is
 * the money module's (`isWholeCoin`), copied so the hook keeps doing what it did when it was written.
 */

export type MinorColumnSpec = {
  /** The amount column (`amount`, `total_amount`); its integer twin is `<column>_minor`. */
  column: string;
  /**
   * The column naming the row's currency, the one currency every row of the table is in, or the
   * currency of the parent row `key` names (`parent.column` of `parent.table` where its `id` = `key`).
   */
  currency: { column: string } | { fixed: string } | { parent: { table: string; key: string; column: string } };
  /**
   * `false`: the table keeps no column under the old name (a currency read from a parent row cannot be
   * a generated column's); readers move to `<column>_minor` in the same step. Default true.
   */
  legacy?: boolean;
};

export type MinorRebuildSpec = {
  table: string;
  /** The scale list the generated columns divide by: the version current when the migration was written. */
  scales: MinorScales;
  /** The new table, named `<table>__minor`. */
  createSql: string;
  columns: readonly MinorColumnSpec[];
  /** The migration's label, for errors. */
  label: string;
};

/** Per moved column: rows read, rows whose stored double differs from the coins' double. */
export type MinorRebuildReport = { table: string; rows: number; nonCanonical: Record<string, number> };

/** Copied from `isWholeCoin` (contracts `formats/money.ts`) when migration 434 was written. */
function isWholeCoin(amount: number, minorDigits: number): boolean {
  if (!Number.isFinite(amount)) return false;
  const inCoins = amount * 10 ** minorDigits;
  return Math.abs(Math.round(inCoins) - inCoins) <= Math.max(1e-4, 4 * Number.EPSILON * Math.abs(inCoins));
}

/** Currency code → the divisor from its minor units to the amount (10 ^ `currencies.minor_digits`). */
export type MinorScales = Readonly<Record<string, number>>;

/**
 * The scales of migration 434's time (`currencies.minor_digits`; KRW, JPY and HKD ahead of their
 * `currencies` rows, which the market-data plan adds — a scale with no row is never used), frozen: a migration states the
 * version it was written with, so a fresh database and a migrated one build the same generated
 * columns. A new currency is a new version (and a rebuild of every moved table that must take it);
 * until then a moved column has no scale for it: its generated amount is NULL (a NOT NULL amount
 * refuses the row). The generated columns live until migration 440 drops them. Every rebuild
 * asserts the `currencies` rows agree with the version it is given.
 */
export const MINOR_SCALES_V1: MinorScales = { clp: 1, usd: 100, eur: 100, uf: 10000, krw: 1, jpy: 1, hkd: 100 };

/** The generated column's divisor for the row's currency (`currencyExpr`: a column or a literal). */
function scaleCaseSql(scales: MinorScales, currencyExpr: string): string {
  return `CASE ${currencyExpr} ${Object.entries(scales)
    .map(([code, scale]) => `WHEN '${code}' THEN ${scale}`)
    .join(" ")} END`;
}

/**
 * The two column definitions of a moved amount, for a rebuild's `createSql`: `<column>_minor INTEGER`
 * (an integer, never a REAL — `typeof` — plus the caller's `checks` written on it) and `<column>` as
 * `<column>_minor` ÷ its currency's scale, VIRTUAL. `notNull`: both columns NOT NULL; otherwise a
 * non-null amount needs a currency. The scale list stays out of the constraints: the rebuild refuses a
 * row in a currency the version lacks, and the generated column goes in migration 440, after which a
 * new currency is a `currencies` row (the currency columns reference it).
 */
export function minorAmountColumnsSql(
  column: string,
  currency: { column: string } | { fixed: string },
  opts: { scales: MinorScales; notNull: boolean; checks?: readonly string[] }
): string {
  const minor = `${column}_minor`;
  const cur = "column" in currency ? currency.column : `'${currency.fixed}'`;
  const checks = [`CHECK (typeof(${minor}) = 'integer'${opts.notNull ? "" : ` OR ${minor} IS NULL`})`, ...(opts.checks ?? []).map((c) => `CHECK (${c})`)];
  const generated = `${column} REAL GENERATED ALWAYS AS (${minor} * 1.0 / ${scaleCaseSql(opts.scales, cur)}) VIRTUAL`;
  if (opts.notNull) return `${minor} INTEGER NOT NULL ${checks.join(" ")},\n  ${generated} NOT NULL`;
  return `${minor} INTEGER ${checks.join(" ")} CHECK (${minor} IS NULL OR ${cur} IS NOT NULL),\n  ${generated}`;
}

/** The `currencies` rows agree with `scales`; throws naming the first that does not. */
function assertScalesAgree(scales: MinorScales, digitsOf: ReadonlyMap<string, number>, label: string): void {
  for (const [code, scale] of Object.entries(scales)) {
    const d = digitsOf.get(code);
    if (d != null && 10 ** d !== scale) throw new Error(`${label}: currency ${code} has ${d} minor digits, the generated columns divide by ${scale}`);
  }
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Triggers keyed on a moved column follow the integer: a trigger's `UPDATE OF` list names the `_minor`
 * column (writers set the integer; the generated column is never named in an UPDATE, so a trigger
 * keyed on it would stop firing without a word), and in a `mark_input_*` / `write_log_*` trigger
 * `OLD.amount IS [NOT] NEW.amount` (quoted or not) becomes the `_minor` comparison — the same
 * condition, since one changes exactly when the other does. Every other use (a flow trigger copying
 * `NEW.amount` into `flows`, a kind trigger reading it) keeps reading the generated column.
 */
function renameInTrigger(name: string, sql: string, columns: readonly string[]): string {
  const moved = new Set(columns);
  let out = sql.replace(/(\bUPDATE\s+OF\s+)([\s\S]*?)(\s+ON\s)/i, (_m, head: string, list: string, tail: string) => {
    const names = list.split(",").map((n) => {
      const bare = n.trim().replace(/^"(.*)"$/, "$1");
      return moved.has(bare) ? n.replace(bare, `${bare}_minor`) : n;
    });
    return `${head}${names.join(",")}${tail}`;
  });
  if (!/^(mark_input|write_log)_/.test(name)) return out;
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
    if ("parent" in c.currency && !oldColumns.includes(c.currency.parent.key)) {
      throw new Error(`${label}: ${table}.${c.currency.parent.key} does not exist`);
    }
    if ("parent" in c.currency && c.legacy !== false) {
      throw new Error(`${label}: ${table}.${c.column} takes its currency from a parent row, so it keeps no legacy column (legacy: false)`);
    }
  }

  const digitsOf = new Map(
    (dbi.prepare(`SELECT code, minor_digits FROM currencies`).all() as { code: string; minor_digits: number }[]).map((r) => [
      r.code,
      r.minor_digits,
    ])
  );
  assertScalesAgree(spec.scales, digitsOf, label);
  const referencedBy = dbi
    .prepare(
      `SELECT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND f."table" = ? AND m.name <> ?`
    )
    .all(table, table) as { name: string }[];
  if (referencedBy.length > 0 && (dbi.pragma("foreign_keys", { simple: true }) as number) !== 0) {
    throw new Error(
      `${label}: ${table} is referenced by ${[...new Set(referencedBy.map((r) => r.name))].join(", ")}; ` +
        `rebuild it with foreign keys off (db.ts FOREIGN_KEYS_OFF_MIGRATIONS), or the drop deletes their rows`
    );
  }
  /** The row's currency in SQL; `alias` qualifies the table's own columns. */
  const currencyExpr = (c: MinorColumnSpec, alias = quoted(table)) => {
    if ("column" in c.currency) return `${alias}.${quoted(c.currency.column)}`;
    if ("fixed" in c.currency) return `'${c.currency.fixed}'`;
    const p = c.currency.parent;
    return `(SELECT ${quoted(p.column)} FROM ${quoted(p.table)} WHERE id = ${alias}.${quoted(p.key)})`;
  };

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
      if (r.cur == null || digits == null) {
        bad.push(`row ${r.id}: currency ${JSON.stringify(r.cur)} is not in currencies`);
        continue;
      }
      if (spec.scales[r.cur] == null) {
        bad.push(`row ${r.id}: currency ${r.cur} has no scale in the generated column's version`);
        continue;
      }
      if (typeof r.v !== "number" || !isWholeCoin(r.v, digits) || !Number.isSafeInteger(Math.round(r.v * 10 ** digits))) {
        bad.push(`row ${r.id}: not a whole coin of ${r.cur} (${digits} decimals)`);
        continue;
      }
      if (Math.round(r.v * 10 ** digits) / 10 ** digits !== r.v) nonCanonical += 1;
    }
    if (bad.length > 0) {
      throw new Error(`${label}: ${table}.${c.column} has ${bad.length} amount(s) it cannot store as coins: ${bad.slice(0, 5).join("; ")}`);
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
  const scaleCase = (c: MinorColumnSpec, alias?: string) => scaleCaseSql(spec.scales, currencyExpr(c, alias));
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
    // What a reader of the new table sees: the generated column, or the coins ÷ the scale.
    const read = c.legacy === false ? `(n.${quoted(`${c.column}_minor`)} * 1.0 / ${scaleCase(c, "o")})` : `n.${col}`;
    const off = count(
      `SELECT COUNT(*) AS n FROM ${quoted(table)} o JOIN ${quoted(fresh)} n ON n.rowid = o.rowid
        WHERE (o.${col} IS NULL) <> (${read} IS NULL) OR ABS(o.${col} - ${read}) > 1e-9 * MAX(1, ABS(o.${col}))`
    );
    if (off > 0) throw new Error(`${label}: ${off} row(s) of ${table}.${c.column} do not read back their amount`);
    const notIdentical = count(
      `SELECT COUNT(*) AS n FROM ${quoted(table)} o JOIN ${quoted(fresh)} n ON n.rowid = o.rowid WHERE o.${col} IS NOT ${read}`
    );
    if (notIdentical !== report.nonCanonical[c.column]) {
      throw new Error(`${label}: ${table}.${c.column} reads back ${notIdentical} other double(s), expected ${report.nonCanonical[c.column]}`);
    }
  }

  // 4. Swap, then indexes and triggers in their order; an AUTOINCREMENT table keeps its high-water mark.
  const hasSequence =
    (dbi.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'`).get() as { n: number }).n > 0;
  const sequence = hasSequence
    ? (dbi.prepare(`SELECT seq FROM sqlite_sequence WHERE name = ?`).get(table) as { seq: number } | undefined)
    : undefined;
  dbi.exec(`DROP TABLE ${quoted(table)}`);
  const legacy = dbi.pragma("legacy_alter_table", { simple: true }) as number;
  dbi.pragma("legacy_alter_table = ON");
  try {
    dbi.exec(`ALTER TABLE ${quoted(fresh)} RENAME TO ${quoted(table)}`);
  } finally {
    dbi.pragma(`legacy_alter_table = ${legacy ? "ON" : "OFF"}`);
  }
  if (sequence != null) {
    const kept = dbi.prepare(`UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?`).run(sequence.seq, table);
    if (kept.changes !== 1) throw new Error(`${label}: ${table} is not AUTOINCREMENT after the rebuild, its createSql must keep it`);
  }
  for (const ix of indexes) dbi.exec(ix.sql);
  const renamed = spec.columns.map((c) => c.column);
  for (const t of triggers) {
    const sql = renameInTrigger(t.name, t.sql, renamed);
    for (const c of spec.columns.filter((x) => x.legacy === false)) {
      if (new RegExp(`\\b(OLD|NEW)\\."?${c.column}"?(?![A-Za-z0-9_])`).test(sql)) {
        throw new Error(`${label}: trigger ${t.name} reads ${table}.${c.column}, which keeps no legacy column`);
      }
    }
    dbi.exec(sql);
  }
  const order = (dbi.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`).all(table) as {
    name: string;
  }[]).map((r) => r.name);
  if (order.join(",") !== triggers.map((t) => t.name).join(",")) {
    throw new Error(`${label}: ${table} triggers changed order`);
  }
  return report;
}

/**
 * One line per rebuild, for the migration log: the rows moved and, per column, how many stored doubles
 * read back as another double of the same coins — the one place the rebuild changes what a reader sees
 * (the real-data rehearsal reads these lines).
 */
export function logMinorRebuild(label: string, report: MinorRebuildReport): void {
  const columns = Object.entries(report.nonCanonical)
    .map(([column, n]) => `${column} ${n} non-canonical`)
    .join(", ");
  console.log(`${label}: ${report.table} moved to minor units, ${report.rows} row(s); ${columns}`);
}
