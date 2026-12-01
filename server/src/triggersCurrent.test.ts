import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { currentFlowInsertTriggerSql, FLOW_SOURCES } from "./flows/flowTriggerSpecs.js";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, WRITE_LOGGED_TABLES, writeLogTriggerSql } from "./markInputTriggers.js";
import { flowRetireDeleteTriggerSql } from "./migrationHooks/flowRetirement290.js";

/**
 * Every mark-input, write-log and flow insert / delete trigger installed in the test database (the
 * schema baseline plus every migration, as a fresh database gets them) is the one the current
 * builders give for the table as it is now, text for text — the comparison the boot check makes for
 * the movements flow trigger (`flows/flowTriggerCheck.ts`). A trigger built over a table's columns
 * before a later migration added one (a write log that misses a column, migration 397) or a builder
 * that no longer states what a migration wrote in place (the flow values of migrations 316, 319 and
 * 396) fails here. There are no exceptions.
 *
 * The write-log update triggers are built over the table's current columns, the order
 * `pragma_table_info` gives; the flow delete triggers as migration 380 installed them (the latest
 * holding rules).
 */

const nameOf = (sql: string) => /^CREATE TRIGGER (\S+)/.exec(sql)![1]!;
const tableOf = (sql: string) => /^CREATE TRIGGER \S+ AFTER (?:INSERT|UPDATE|DELETE) ON (\S+)/.exec(sql)![1]!;

/** Trigger name → its expected text, grouped by table. */
function expectedTriggers(): Map<string, Map<string, string>> {
  const all: string[] = [];
  for (const spec of CURRENT_MARK_INPUT_SPECS) all.push(...markInputTriggerSql(spec));
  for (const table of WRITE_LOGGED_TABLES) {
    const columns = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`logged table ${table} does not exist`);
    const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === table);
    all.push(...writeLogTriggerSql(table, columns, spec?.watch ?? null));
  }
  for (const spec of FLOW_SOURCES) {
    all.push(currentFlowInsertTriggerSql(spec.table));
    all.push(flowRetireDeleteTriggerSql(spec, { refundLinks: true, restatedEvidence: true, annulledPurchases: true }));
  }
  const out = new Map<string, Map<string, string>>();
  for (const sql of all) {
    const table = tableOf(sql);
    if (!out.has(table)) out.set(table, new Map());
    out.get(table)!.set(nameOf(sql), sql);
  }
  return out;
}

const installed = () =>
  new Map(
    (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid`).all() as { name: string; sql: string }[]).map(
      (t) => [t.name, t.sql]
    )
  );

describe("installed triggers are the current builders' text", () => {
  const expected = expectedTriggers();

  for (const [table, triggers] of [...expected].sort(([a], [b]) => a.localeCompare(b))) {
    it(table, () => {
      const now = installed();
      for (const [name, sql] of triggers) expect(now.get(name), name).toBe(sql);
    });
  }

  it("no mark-input or write-log trigger is installed that the builders do not give", () => {
    const names = new Set([...expected.values()].flatMap((m) => [...m.keys()]));
    const strays = [...installed().keys()].filter((n) => /^(mark_input|write_log)_/.test(n) && !names.has(n));
    expect(strays).toEqual([]);
  });
});
