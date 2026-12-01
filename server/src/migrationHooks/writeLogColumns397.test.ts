import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { db } from "../db.js";
import { CURRENT_MARK_INPUT_SPECS, writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";
import { runWriteLogColumns397, WRITE_LOG_TABLES_397 } from "./writeLogColumns397.js";

/**
 * The columns each write-log update trigger was built without before migration 397, and the order
 * `cc_traspaso_deuda_links`' trigger named its unwatched columns in (migration 322 wrote it by edit).
 */
const MISSED_BEFORE_397: Readonly<Record<string, readonly string[]>> = {
  cc_installment_purchases: ["flow_id"],
  cc_statement_lines: ["kind", "flow_id"],
  movements: ["flow_id"],
  expense_entries: ["merchant", "flow_id"],
  income_entries: ["flow_id"],
  flows: ["retired_on", "retired_key", "retired_source_table", "retired_document_key"],
  loan_payments: ["parts_difference_reason"],
  movement_bank_postings: ["occurred_on_basis"],
  portfolio_groups: ["basket"],
  portfolio_group_items: ["link_gross"],
  currencies: ["symbol_after", "display_digits"],
};
const TRASPASO_COLUMNS_BEFORE_397 = ["id", "created_at", "from_currency", "to_currency"];

const columnsOf = (dbi: Database.Database, table: string) =>
  (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);

function triggerSqlBefore397(dbi: Database.Database, table: string): string {
  const watch = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === table)?.watch ?? null;
  const columns =
    table === "cc_traspaso_deuda_links"
      ? TRASPASO_COLUMNS_BEFORE_397
      : columnsOf(dbi, table).filter((c) => !(MISSED_BEFORE_397[table] ?? []).includes(c));
  const sql = writeLogTriggerSql(table, columns, watch);
  return sql[sql.length - 1]!;
}

/** A copy of the test database with the write-log update triggers as they stood before migration 397. */
function db396(): Database.Database {
  const image = db.serialize();
  // The test database is in WAL mode, which an in-memory copy cannot open: mark the image as a
  // rollback-journal database (file format bytes 18 and 19).
  image[18] = 1;
  image[19] = 1;
  const dbi = new Database(image);
  for (const table of WRITE_LOG_TABLES_397) {
    reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: triggerSqlBefore397(dbi, table) }, "test 396 state");
  }
  return dbi;
}

const allTriggers = (dbi: Database.Database) =>
  dbi.prepare(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all() as {
    name: string;
    tbl_name: string;
    sql: string;
  }[];
const triggerOrder = (dbi: Database.Database, table: string) =>
  (dbi.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`).all(table) as { name: string }[]).map(
    (r) => r.name
  );
type Logged = { source: string; account_id: number | null; raw_date: string | null; kind: string };
const logged = (dbi: Database.Database) =>
  dbi
    .prepare(`SELECT source, account_id, raw_date, kind FROM mark_input_changes WHERE id > ? ORDER BY id`)
    .all(LOG_FROM.get(dbi)!) as Logged[];
const LOG_FROM = new WeakMap<Database.Database, number>();
const startLog = (dbi: Database.Database) =>
  LOG_FROM.set(dbi, (dbi.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM mark_input_changes`).get() as { n: number }).n);

/** A plan and a movement of a fresh account of the copy, written the same way in each database. */
function writeRows(dbi: Database.Database): { account: number; plan: number; movement: number } {
  const account = Number(
    dbi
      .prepare(`INSERT INTO accounts (asset_group_id, name) VALUES ((SELECT MIN(id) FROM asset_groups), 'vitest 397 account')`)
      .run().lastInsertRowid
  );
  const plan = Number(
    dbi
      .prepare(
        `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount, currency, cuotas_totales, merchant)
         VALUES (?, 'vitest-397', 'vitest-397-p1', '2030-01-05', 1200.5, 'clp', 3, 'VITEST 397 SHOP')`
      )
      .run(account).lastInsertRowid
  );
  const movement = Number(
    dbi
      .prepare(`INSERT INTO movements (account_id, amount, currency, occurred_on, note) VALUES (?, -5000, 'clp', '2030-01-06', 'vitest 397')`)
      .run(account).lastInsertRowid
  );
  return { account, plan, movement };
}

describe("migration 397: the write logs watch the columns added after them", () => {
  it("re-creates exactly the stale update triggers, in each table's trigger order, and nothing else", () => {
    const dbi = db396();
    const before = allTriggers(dbi);
    const orders = Object.fromEntries(WRITE_LOG_TABLES_397.map((t) => [t, triggerOrder(dbi, t)]));
    const { reinstalled } = runWriteLogColumns397(dbi);
    expect(reinstalled.sort()).toEqual(WRITE_LOG_TABLES_397.map((t) => `write_log_${t}_au`).sort());
    for (const t of WRITE_LOG_TABLES_397) expect(triggerOrder(dbi, t), t).toEqual(orders[t]);
    const after = allTriggers(dbi);
    const changed = after.filter((t, i) => t.sql !== before[i]!.sql).map((t) => t.name);
    expect(after.map((t) => t.name)).toEqual(before.map((t) => t.name));
    expect(changed.sort()).toEqual(reinstalled.sort());
    // The result is the test database's own trigger, the one every fresh database has.
    for (const t of WRITE_LOG_TABLES_397) {
      const name = `write_log_${t}_au`;
      expect(after.find((r) => r.name === name)!.sql, name).toBe(allTriggers(db).find((r) => r.name === name)!.sql);
    }
    // Run again: nothing left to do.
    expect(runWriteLogColumns397(dbi).reinstalled).toEqual([]);
    dbi.close();
  });

  it("logs a plan's or a movement's flow re-pointed alone, and the inserts as before", () => {
    const stale = db396();
    const current = db396();
    runWriteLogColumns397(current);
    const results = [stale, current].map((dbi) => {
      startLog(dbi);
      const rows = writeRows(dbi);
      const onInsert = logged(dbi);
      const { plan, movement } = rows;
      const flowOf = (table: string, id: number) =>
        (dbi.prepare(`SELECT flow_id AS f FROM ${table} WHERE id = ?`).get(id) as { f: number }).f;
      const planFlow = flowOf("cc_installment_purchases", plan);
      const movementFlow = flowOf("movements", movement);
      expect(planFlow).not.toBeNull();
      expect(movementFlow).not.toBeNull();
      // Each row is pointed at the other's flow: only the row's flow_id changes.
      startLog(dbi);
      dbi.prepare(`UPDATE movements SET flow_id = ? WHERE id = ?`).run(planFlow, movement);
      const onMovementRepoint = logged(dbi);
      startLog(dbi);
      dbi.prepare(`UPDATE cc_installment_purchases SET flow_id = ? WHERE id = ?`).run(movementFlow, plan);
      const onPlanRepoint = logged(dbi);
      startLog(dbi);
      dbi.prepare(`UPDATE cc_installment_purchases SET merchant = 'VITEST 397 SHOP TWO' WHERE id = ?`).run(plan);
      const onWatchedChange = logged(dbi);
      return { rows, onInsert, onMovementRepoint, onPlanRepoint, onWatchedChange };
    });
    const [before, after] = results as [(typeof results)[0], (typeof results)[0]];
    // Writing the rows logs the same (the flow the insert assigns is not a write of its own).
    expect(after.rows).toEqual(before.rows);
    expect(after.onInsert).toEqual(before.onInsert);
    expect(after.onInsert.filter((r) => r.kind === "write" && ["movements", "cc_installment_purchases"].includes(r.source))).toEqual([]);
    // A flow re-pointed alone logged nothing; now it is a write of the row's table.
    expect(before.onMovementRepoint).toEqual([]);
    expect(after.onMovementRepoint).toEqual([{ source: "movements", account_id: null, raw_date: null, kind: "write" }]);
    expect(before.onPlanRepoint).toEqual([]);
    expect(after.onPlanRepoint).toEqual([{ source: "cc_installment_purchases", account_id: null, raw_date: null, kind: "write" }]);
    // A watched change is the mark rows it always was.
    expect(after.onWatchedChange).toEqual(before.onWatchedChange);
    expect(after.onWatchedChange.length).toBeGreaterThan(0);
    expect(after.onWatchedChange.every((r) => r.kind === "mark")).toBe(true);
    stale.close();
    current.close();
  });

  it("logs the other columns it missed", () => {
    const dbi = db396();
    runWriteLogColumns397(dbi);
    const entry = Number(
      dbi
        .prepare(`INSERT INTO expense_entries (amount, currency, spent_on, merchant, note) VALUES (1000, 'clp', '2030-01-07', 'VITEST A', 'manual:vitest 397')`)
        .run().lastInsertRowid
    );
    startLog(dbi);
    dbi.prepare(`UPDATE expense_entries SET merchant = 'VITEST B' WHERE id = ?`).run(entry);
    dbi.prepare(`UPDATE currencies SET symbol_after = 1 - symbol_after WHERE code = 'eur'`).run();
    expect(logged(dbi)).toEqual([
      { source: "expense_entries", account_id: null, raw_date: null, kind: "write" },
      { source: "currencies", account_id: null, raw_date: null, kind: "write" },
    ]);
    dbi.close();
  });
});
