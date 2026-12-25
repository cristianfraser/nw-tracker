/**
 * Regenerate `server/src/schemaBaseline.ts` from a FRESH database built by the current code (never
 * the live one: its rows are personal and its history is not what a new database gets). Run when
 * squashing migrations into the baseline (AGENTS.md «Schema baseline (fresh DBs)»):
 *
 *   npx tsx scripts/regenerate-schema-baseline.ts --db <fresh.db> --twin <fresh2.db> --last <newest migration>
 *   (add --dry-run to print a summary without writing)
 *
 * `--db` and `--twin` are two fresh databases built the same way by the current code, a second apart
 * (`NW_TRACKER_TEST_DB=<abs path>` and import `src/db.ts`). The generator emits, in this order:
 *
 * - every table and index, in `sqlite_master` order (`CREATE … IF NOT EXISTS`);
 * - the reference rows a fresh database holds that the asset-group seeders (`assetGroupSeed.ts`) do
 *   not write — the rows migrations and their hooks seeded (currencies, benchmarks, categories, the
 *   system outside parties, …; not the exchange sessions, which a new database reads from
 *   `sessionsSeed.json` through `seedMarketSessions`, nor the owner's rows, OWNER_ROWS) — as INSERTs with SQLite's own `quote()` literals, plus
 *   `sqlite_sequence` as the fresh database has it (the change log `mark_input_changes` is left
 *   empty: it is state, read from its own MAX(id) at first use);
 * - every trigger, in `sqlite_master` order: SQLite fires a table's triggers newest first and the
 *   change log depends on that order, so they are created after the rows (which log nothing) in the
 *   order the migrations created them, with the exact text the boot check compares;
 * - the ids of every migration the fresh database recorded, so a new database and one migrated up
 *   to `--last` agree on what is pending.
 *
 * A cell that differs between `--db` and `--twin` is build-time state (a timestamp a hook wrote): it
 * must be listed in BUILD_TIME_COLUMNS, which says the SQL that writes it on a new database; any
 * other difference throws. A seeder row the fresh database does not hold as written throws too.
 *
 * To regenerate without a squash (this script changed, not the schema), run it where `--last` is the
 * newest migration: export the squash commit (`git log -G'SCHEMA_BASELINE_LAST_MIGRATION =' --
 * src/schemaBaseline.ts`) with `git archive`, install there (with its own workspace packages, not this
 * checkout's), and run its own copy first, which must write that commit's file byte for byte; then run
 * this one and copy the file back.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRetirementCountryAssetGroups, seedAssetGroups } from "../src/assetGroupSeed.js";
import { seedMarketSessions } from "../src/marketCalendars/marketSessionsWrite.js";

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(scriptDir, "..");
const dbArg = argValue("--db");
const twinArg = argValue("--twin");
const lastMigration = argValue("--last");
const dryRun = args.includes("--dry-run");
if (!dbArg || !twinArg) throw new Error("--db <fresh.db> and --twin <fresh2.db> are required (two fresh builds of the current code)");
if (!lastMigration || !/^\d+_.+\.sql$/.test(lastMigration)) {
  throw new Error("--last <NNN_name.sql> is required (the newest migration the baseline covers)");
}
const dbPath = path.resolve(dbArg);
const twinPath = path.resolve(twinArg);
for (const p of [dbPath, twinPath]) {
  if (!fs.existsSync(p)) throw new Error(`DB not found: ${p}`);
  if (path.basename(p) === "nw-tracker.db") throw new Error(`${p}: generate from a fresh database, never the live one`);
}

/** Cells a migration hook wrote with the clock: the SQL a new database writes them with. */
const BUILD_TIME_COLUMNS: Readonly<Record<string, string>> = {
  // Migration 305's hook declared SPY with `new Date().toISOString()`.
  "market_symbols.verified_at": "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  // Migration 417's hook seeded the holiday calendars the same way.
  "holiday_calendars.refreshed_at": "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
};
/**
 * Tables whose rows are not emitted: the migration ledger (emitted as ids), the change log, and the
 * exchange sessions (`seedMarketSessions` writes them from `sessionsSeed.json`; compared below).
 */
const NOT_SEEDED = new Set(["schema_migrations", "mark_input_changes", "sqlite_sequence", "market_sessions"]);

/**
 * Rows old migrations wrote from the owner's own use, which a new install starts without: per table,
 * the SQL condition that picks them. The owner's database keeps its own (it never reads the baseline).
 */
const OWNER_ROWS: Readonly<Record<string, string>> = {
  // Display names learned from the owner's card and bank lines; a name the catalog misses is shown cleaned.
  vendor_catalog: "source = 'seed'",
  // The merchants of that catalog. The `system` parties stay: the flow triggers look them up by name.
  outside_parties: "source = 'vendor_catalog'",
  // The rate of the owner's own loan: each loan states its own (`loanTerms.ts`).
  benchmarks: "slug = 'mortgage'",
};

const db = new Database(dbPath, { readonly: true });
const twin = new Database(twinPath, { readonly: true });

const applied = (db.prepare("SELECT id FROM schema_migrations ORDER BY rowid").all() as { id: string }[]).map((r) => r.id);
if (!applied.includes(lastMigration)) throw new Error(`${lastMigration} is not applied in ${dbPath} — baseline would be stale`);
const newer = applied.filter((id) => id > lastMigration);
if (newer.length > 0) throw new Error(`${newer.join(", ")} applied but newer than --last — bump --last to cover them`);
const onDisk = fs.readdirSync(path.join(serverDir, "migrations")).filter((f) => f.endsWith(".sql"));
const notApplied = onDisk.filter((f) => !applied.includes(f));
if (notApplied.length > 0) throw new Error(`${notApplied.join(", ")} on disk but not applied in ${dbPath}: build it with the current code`);

type MasterRow = { type: string; name: string; tbl_name: string; sql: string };
const master = db
  .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
  .all() as MasterRow[];

function withIfNotExists(r: MasterRow): string {
  const out = r.sql.replace(/^CREATE (TABLE|INDEX|UNIQUE INDEX|TRIGGER)\s/, "CREATE $1 IF NOT EXISTS ");
  if (out === r.sql) throw new Error(`could not add IF NOT EXISTS to ${r.type} ${r.name}: ${r.sql.slice(0, 60)}`);
  return out;
}

const schema: string[] = [];
const triggers: string[] = [];
for (const r of master) {
  if (r.type === "table" || r.type === "index") schema.push(withIfNotExists(r));
  else if (r.type === "trigger") triggers.push(withIfNotExists(r));
  else throw new Error(`unsupported sqlite_master type '${r.type}' for ${r.name} — extend the generator deliberately`);
}

// What the asset-group seeders alone give a new database: the generated rows are the rest.
const base = new Database(":memory:");
for (const sql of schema) base.exec(sql);
seedAssetGroups(base);
ensureRetirementCountryAssetGroups(base);

const tables = master.filter((r) => r.type === "table" && !NOT_SEEDED.has(r.name)).map((r) => r.name);
const seed: string[] = [];
const seededCounts: string[] = [];
for (const table of tables) {
  const cols = (db.prepare(`SELECT name, hidden FROM pragma_table_xinfo(?)`).all(table) as { name: string; hidden: number }[])
    .filter((c) => c.hidden === 0)
    .map((c) => c.name);
  const kept = table in OWNER_ROWS ? ` WHERE NOT (${OWNER_ROWS[table]})` : "";
  const select = `SELECT ${cols.map((c) => `quote("${c}")`).join(", ")} FROM "${table}"${kept} ORDER BY rowid`;
  const rows = db.prepare(select).raw().all() as string[][];
  const twinRows = twin.prepare(select).raw().all() as string[][];
  if (twinRows.length !== rows.length) throw new Error(`${table}: ${rows.length} rows in --db, ${twinRows.length} in --twin`);
  const buildTime = new Set<number>();
  rows.forEach((row, i) =>
    row.forEach((cell, j) => {
      if (cell === twinRows[i]![j]) return;
      const key = `${table}.${cols[j]}`;
      if (!(key in BUILD_TIME_COLUMNS)) throw new Error(`${key} differs between two fresh builds (${cell} / ${twinRows[i]![j]}): list it in BUILD_TIME_COLUMNS`);
      buildTime.add(j);
    })
  );
  const baseRows = new Set((base.prepare(select).raw().all() as string[][]).map((r) => r.join(",")));
  const fresh = new Set(rows.map((r) => r.join(",")));
  for (const b of baseRows) {
    if (!fresh.has(b)) throw new Error(`${table}: the seeders write (${b}), which the fresh database does not hold as written`);
  }
  let n = 0;
  for (const row of rows) {
    if (baseRows.has(row.join(","))) continue;
    const values = row.map((cell, j) => (buildTime.has(j) ? BUILD_TIME_COLUMNS[`${table}.${cols[j]}`]! : cell));
    if (table === "asset_groups") {
      // A group under a seeder-written parent names it by slug: the seeder owns that id.
      const parentCell = values[cols.indexOf("parent_id")]!;
      if (parentCell !== "NULL") {
        const parent = db.prepare(`SELECT slug FROM asset_groups WHERE id = ?`).get(Number(parentCell)) as { slug: string } | undefined;
        if (!parent) throw new Error(`asset_groups: parent id ${parentCell} does not exist`);
        if (base.prepare(`SELECT 1 FROM asset_groups WHERE slug = ?`).get(parent.slug) == null) {
          throw new Error(`asset_groups: parent ${parent.slug} is not written by the seeders; extend the generator deliberately`);
        }
        values[cols.indexOf("parent_id")] = `(SELECT id FROM asset_groups WHERE slug = '${parent.slug.replace(/'/g, "''")}')`;
      }
    }
    seed.push(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${values.join(", ")})`);
    n += 1;
  }
  if (n > 0) seededCounts.push(`${table} ${n}`);
}
const sequence = db
  .prepare(`SELECT quote(name), quote(seq) FROM sqlite_sequence WHERE name <> 'mark_input_changes' ORDER BY rowid`)
  .raw()
  .all() as string[][];
seed.push(`DELETE FROM sqlite_sequence`);
for (const [name, seq] of sequence) seed.push(`INSERT INTO sqlite_sequence (name, seq) VALUES (${name}, ${seq})`);

// The sessions a new database gets from the seeder are the fresh database's.
seedAndCompareMarketSessions();
function seedAndCompareMarketSessions(): void {
  const built = new Database(":memory:");
  for (const sql of schema) built.exec(sql);
  seedAssetGroups(built);
  ensureRetirementCountryAssetGroups(built);
  built.pragma("foreign_keys = OFF");
  for (const sql of seed) built.exec(sql);
  seedMarketSessions(built);
  for (const table of ["market_sessions", "markets"]) {
    const rowsOf = (d: Database.Database) => JSON.stringify(d.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).raw().all());
    if (rowsOf(built) !== rowsOf(db)) throw new Error(`${table}: seedMarketSessions does not give the rows of ${dbPath}`);
  }
}

const list = (items: readonly string[]) => items.map((s) => `  ${JSON.stringify(s)},`).join("\n");
const out = `/**
 * GENERATED by \`scripts/regenerate-schema-baseline.ts\` from a fresh database as of migration
 * ${lastMigration} — do not edit by hand. \`initSchema()\` (db.ts) builds a NEW database from it
 * in one transaction: the tables and indexes, the asset-group seeders (\`assetGroupSeed.ts\`), the
 * reference rows, the exchange sessions (\`seedMarketSessions\`), the triggers (in their creation order: SQLite fires a table's triggers newest
 * first), then records every migration below as applied. A database that has run migrations never
 * reads it. See AGENTS.md «Schema baseline (fresh DBs)».
 */
export const SCHEMA_BASELINE_LAST_MIGRATION = ${JSON.stringify(lastMigration)};

/** Tables and indexes, in \`sqlite_master\` order. */
export const SCHEMA_BASELINE_STATEMENTS: readonly string[] = [
${list(schema)}
];

/** Reference rows the migrations seeded, without the owner's (${seededCounts.join(", ")}), then \`sqlite_sequence\`. */
export const SCHEMA_BASELINE_SEED_STATEMENTS: readonly string[] = [
${list(seed)}
];

/** Triggers, in \`sqlite_master\` order (each one statement: never split on \`;\`). */
export const SCHEMA_BASELINE_TRIGGERS: readonly string[] = [
${list(triggers)}
];

/** The migrations the baseline stands for, recorded as applied on a new database. */
export const SCHEMA_BASELINE_APPLIED_MIGRATIONS: readonly string[] = [
${list(applied)}
];
`;

const outPath = path.join(serverDir, "src", "schemaBaseline.ts");
const summary =
  `${schema.length} table/index statements, ${seed.length} seed statements (${seededCounts.join(", ")}), ` +
  `${triggers.length} triggers, ${applied.length} migrations; baseline = ${lastMigration}`;
if (dryRun) {
  console.log(`dry run: ${summary} (not written to ${outPath})`);
} else {
  fs.writeFileSync(outPath, out, "utf-8");
  console.log(`wrote ${outPath}: ${summary}`);
}
