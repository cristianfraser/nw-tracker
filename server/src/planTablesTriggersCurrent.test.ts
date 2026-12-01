import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { currentFlowInsertTriggerSql, FLOW_SOURCES } from "./flows/flowTriggerSpecs.js";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "./markInputTriggers.js";
import { flowRetireDeleteTriggerSql } from "./migrationHooks/flowRetirement290.js";

/**
 * The triggers installed on the five cuota-plan tables, in the test database (the schema baseline
 * plus every migration, as a fresh database gets them), are the ones the current trigger builders
 * give, text for text — the comparison the boot check makes for the movements flow trigger
 * (`flows/flowTriggerCheck.ts`). Migration 396 rewrote these triggers in place
 * (`migrationHooks/planAmountCurrency396.ts`); its own test builds its triggers, this one reads the
 * real chain's.
 *
 * Two installed triggers are not what today's builders give, by history the builders do not
 * encode; each is applied to the builder's output below, so any other drift fails:
 *
 * - `write_log_cc_installment_purchases_au` was written by migration 270 over the table's columns
 *   then, before migration 279 added `flow_id`; no migration re-created it, so it does not watch
 *   `flow_id` (a plan's flow changing alone logs no write).
 * - `flow_cc_installment_purchases_ai`: the flow source spec (`flows/flowTriggerSpecs.ts`, plan
 *   values) still states the plan's amount as `total_amount_clp, 'clp'` — the text migrations
 *   279–288 installed —, which migration 396 rewrote to the plan's `total_amount, currency`.
 */

const PLAN_TABLES = [
  "cc_installment_purchases",
  "cc_installment_payments",
  "cc_plan_prepayments",
  "cc_facturado_payment_charges",
  "cc_feed_installment_plans",
] as const;

/** Columns a write-log trigger was built before (see the module comment). */
const WRITE_LOG_COLUMNS_ADDED_LATER: Partial<Record<string, readonly string[]>> = {
  cc_installment_purchases: ["flow_id"],
};

/** Migration 396's rewrite of a flow insert trigger the source spec still states in pesos. */
const FLOW_INSERT_396: Partial<Record<string, readonly [string, string]>> = {
  cc_installment_purchases: ["NEW.total_amount_clp, 'clp'", "NEW.total_amount, NEW.currency"],
};

const nameOf = (sql: string) => /^CREATE TRIGGER (\S+)/.exec(sql)![1]!;

function expectedTriggers(table: string): Map<string, string> {
  const out = new Map<string, string>();
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === table);
  if (spec) for (const sql of markInputTriggerSql(spec)) out.set(nameOf(sql), sql);
  const later = WRITE_LOG_COLUMNS_ADDED_LATER[table] ?? [];
  const columns = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[])
    .map((c) => c.name)
    .filter((c) => !later.includes(c));
  for (const sql of writeLogTriggerSql(table, columns, spec?.watch ?? null)) out.set(nameOf(sql), sql);
  const flow = FLOW_SOURCES.find((s) => s.table === table);
  if (flow) {
    const rewrite = FLOW_INSERT_396[table];
    const insert = currentFlowInsertTriggerSql(flow.table);
    out.set(`flow_${table}_ai`, rewrite ? insert.split(rewrite[0]).join(rewrite[1]) : insert);
    // The delete trigger as migration 380 installed it, the latest holding rules.
    out.set(`flow_${table}_ad`, flowRetireDeleteTriggerSql(flow, { refundLinks: true, restatedEvidence: true, annulledPurchases: true }));
  }
  return out;
}

describe("the cuota-plan tables' installed triggers", () => {
  for (const table of PLAN_TABLES) {
    it(`${table}: each is the current builders' text`, () => {
      const installed = db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`)
        .all(table) as { name: string; sql: string }[];
      const expected = expectedTriggers(table);
      expect(installed.map((t) => t.name).sort()).toEqual([...expected.keys()].sort());
      for (const t of installed) expect(t.sql, t.name).toBe(expected.get(t.name));
    });
  }
});
