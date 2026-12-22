import fs from "node:fs";
import type Database from "better-sqlite3";
import { DEMO_MARKET_TABLES } from "./demoData/demoMarketArtifact.js";

/**
 * Taking a demo database back to its saved copy: the restore itself, on any connection. A leaf that
 * never imports `db.ts`, because it also runs before the server opens (and migrates) the database
 * (`demoPlace.ts`). When it runs while serving, and how, is `demoWritable.ts`.
 */

/** The handle the restore works on: the app's database, the one being placed, or a test's scratch one. */
export type SqliteHandle = Pick<Database.Database, "prepare" | "exec" | "pragma" | "transaction">;

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** What the reset needs to know about the two schemas, read once per reset. */
type ResetSchema = {
  /** The pristine copy's tables, by name. */
  tables: string[];
  /** Each table's stored columns, quoted and joined (generated columns left out). */
  columns: Map<string, string>;
  /** Tables without a rowid to diff on (copied whole; the schema has none today). */
  withoutRowid: Set<string>;
  hasSequence: boolean;
};

export function readResetSchema(database: SqliteHandle): ResetSchema {
  const tables = (
    // sql-rows-ok: the attached pristine copy
    database
      .prepare(`SELECT name FROM pristine.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[]
  ).map((r) => r.name);
  const mainTables = database
    .prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as { name: string; sql: string }[];
  for (const t of mainTables) {
    if (!tables.includes(t.name)) throw new Error(`demo reset: table ${t.name} is not in the pristine copy`);
  }
  const columns = new Map<string, string>();
  for (const name of tables) {
    // The stored columns by name: a generated column (`cc_statements.source_kind`) is read by
    // `SELECT *` but may not be written, so a bare `INSERT … SELECT *` counts one value too many.
    const cols = database.prepare(`SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0`).all(name) as { name: string }[];
    columns.set(name, cols.map((c) => quoteIdent(c.name)).join(", "));
  }
  const hasSequence =
    // sql-rows-ok: the attached pristine copy
    (database.prepare(`SELECT COUNT(*) AS c FROM pristine.sqlite_master WHERE name = 'sqlite_sequence'`).get() as {
      c: number;
    }).c > 0;
  return {
    tables,
    columns,
    withoutRowid: new Set(mainTables.filter((t) => /WITHOUT\s+ROWID/i.test(t.sql)).map((t) => t.name)),
    hasSequence,
  };
}

/**
 * One table's rows to restore: the rowids of main whose row (rowid and every stored column, NULLs
 * equal as EXCEPT compares them) is not in the copy, to delete, and the copy's rowids whose row is
 * not in main, to insert. Deleting first leaves main a subset of the copy, so the inserts meet no
 * unique conflict. `all` for a table copied whole. Read-only.
 */
export type TableRestore = { table: string; deleteRowids: number[]; insertRowids: number[] } | { table: string; all: true };

/** The change log is emptied, never copied (see {@link applyRestore}). */
const CHANGE_LOG_TABLE = "mark_input_changes";

/**
 * What the market syncs write, left as it is by the server's restore: no visitor can write it, and
 * taking it back to the build's day makes every source stale again, so the next visitor's wake
 * syncs them all and rebuilds the pages after each. The AFP sync's spot `valuations` row still goes
 * back: the generated state has none, and the account's value is cuotas × the kept valor cuota.
 */
export const DEMO_RESET_KEPT_TABLES: readonly string[] = [
  ...DEMO_MARKET_TABLES,
  "fx_daily_bid_ask",
  "fx_daily_yahoo_rejected",
  "live_market_quotes",
];

const SPLITS_TABLE = "equity_splits";

/**
 * The tables this restore leaves alone: `keep`, unless a stock split was recorded since the copy. A
 * split rescales the prices and writes the holders' share movements together, so keeping the prices
 * while the movements go back would value the old share count at the new price; then all go back.
 */
export function keptTables(database: SqliteHandle, schema: ResetSchema, keep: readonly string[]): ReadonlySet<string> {
  if (keep.length === 0) return new Set();
  for (const t of [...keep, SPLITS_TABLE]) {
    if (!schema.columns.has(t)) throw new Error(`demo reset: kept table ${t} does not exist`);
  }
  return diffTable(database, schema, SPLITS_TABLE) == null ? new Set(keep) : new Set();
}

export function diffTable(database: SqliteHandle, schema: ResetSchema, table: string): TableRestore | null {
  if (table === CHANGE_LOG_TABLE) return null;
  if (schema.withoutRowid.has(table)) return { table, all: true };
  const q = quoteIdent(table);
  const cols = schema.columns.get(table);
  if (cols == null) throw new Error(`demo reset: no columns read for ${table}`);
  const differing = (from: string, other: string) =>
    database
      .prepare(`SELECT r FROM (SELECT rowid AS r, ${cols} FROM ${from}.${q} EXCEPT SELECT rowid, ${cols} FROM ${other}.${q})`)
      .pluck()
      .all() as number[];
  const deleteRowids = differing("main", "pristine");
  const insertRowids = differing("pristine", "main");
  return deleteRowids.length === 0 && insertRowids.length === 0 ? null : { table, deleteRowids, insertRowids };
}

/**
 * Writes the restore in one transaction (foreign keys off, as the FK-off migrations run) and
 * returns the rows it deleted or inserted. Only the rows that differ are written: a wake and a few
 * edits change some hundred rows of ~150 000, and rewriting every table held the hosted demo's
 * event loop 5–12 s on its disk.
 */
export function applyRestore(
  database: SqliteHandle,
  schema: ResetSchema,
  restores: readonly TableRestore[],
  kept: ReadonlySet<string>
): number {
  // The change log's ids must keep climbing across the reset: this process remembers the last
  // id it applied (markInputChanges.ts), so a row numbered below it would never reach the caches.
  // A kept table's sequence stays with its rows.
  const keptSequences = schema.hasSequence
    ? (database.prepare(`SELECT name, seq FROM main.sqlite_sequence`).all() as { name: string; seq: number }[]).filter(
        (r) => r.name === CHANGE_LOG_TABLE || kept.has(r.name)
      )
    : [];
  // The refill is a copy, not a write: no trigger may fire on it. A delete trigger (a movement's
  // `flow_movements_ad`) would otherwise remove rows of a table refilled before it — every
  // movement's evidence and the flows it held — and an insert trigger would add rows the copy
  // already has. The triggers are dropped for the refill and recreated as stored.
  const triggers = database
    .prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY rowid`)
    .all() as { name: string; sql: string }[];
  let rowsWritten = 0;
  database.pragma("foreign_keys = OFF");
  try {
    database.transaction(() => {
      for (const t of triggers) database.exec(`DROP TRIGGER main.${quoteIdent(t.name)}`);
      for (const r of restores) {
        const q = quoteIdent(r.table);
        const cols = schema.columns.get(r.table);
        if (cols == null) throw new Error(`demo reset: no columns read for ${r.table}`);
        if ("all" in r) {
          rowsWritten += database.prepare(`DELETE FROM main.${q}`).run().changes;
          rowsWritten += database.prepare(`INSERT INTO main.${q} (${cols}) SELECT ${cols} FROM pristine.${q}`).run().changes;
          continue;
        }
        if (r.deleteRowids.length > 0) {
          rowsWritten += database
            .prepare(`DELETE FROM main.${q} WHERE rowid IN (SELECT value FROM json_each(?))`)
            .run(JSON.stringify(r.deleteRowids)).changes;
        }
        if (r.insertRowids.length > 0) {
          rowsWritten += database
            .prepare(
              `INSERT INTO main.${q} (rowid, ${cols}) SELECT rowid, ${cols} FROM pristine.${q}
                WHERE rowid IN (SELECT value FROM json_each(?))`
            )
            .run(JSON.stringify(r.insertRowids)).changes;
        }
      }
      if (schema.hasSequence) {
        database.exec(`DELETE FROM main.sqlite_sequence`);
        database.exec(`INSERT INTO main.sqlite_sequence SELECT * FROM pristine.sqlite_sequence`);
        for (const k of keptSequences) {
          database.prepare(`DELETE FROM main.sqlite_sequence WHERE name = ?`).run(k.name);
          database.prepare(`INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)`).run(k.name, k.seq);
        }
      }
      // The change log describes writes since the copy; every cache is dropped after the reset, so
      // it describes nothing worth trimming.
      if (schema.columns.has(CHANGE_LOG_TABLE)) database.exec(`DELETE FROM main.${CHANGE_LOG_TABLE}`);
      for (const t of triggers) database.exec(t.sql);
    })();
  } finally {
    database.pragma("foreign_keys = ON");
  }
  return rowsWritten;
}

export function withPristineAttached<T>(database: SqliteHandle, pristine: string, fn: () => T): T {
  if (!fs.existsSync(pristine)) throw new Error(`demo reset: no pristine copy at ${pristine}`);
  database.prepare(`ATTACH DATABASE ? AS pristine`).run(pristine);
  try {
    return fn();
  } finally {
    database.prepare(`DETACH DATABASE pristine`).run();
  }
}

/** The whole restore in one go. */
export function restoreInOneGo(database: SqliteHandle, keep: readonly string[]): number {
  const schema = readResetSchema(database);
  const kept = keptTables(database, schema, keep);
  const restores = schema.tables
    .filter((t) => !kept.has(t))
    .map((t) => diffTable(database, schema, t))
    .filter((r) => r != null);
  return applyRestore(database, schema, restores, kept);
}
