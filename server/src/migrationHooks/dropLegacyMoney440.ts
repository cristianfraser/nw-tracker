import type { Database as DatabaseType } from "better-sqlite3";
import { CARD_LINE_KIND_TRIGGERS } from "../cards/lineKindTriggers.js";
import { currentFlowInsertTriggerSql } from "../flows/flowTriggerSpecs.js";
import { reinstallMovementFlowInsertTrigger } from "./movementFlowTrigger.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 440: money in minor units, step 3 (docs/history/money-integers-plan.md). Every reader reads the
 * stored `<column>_minor` (step 2), so the generated decimal columns of migrations 434–439 go. First
 * what the schema still reads through them moves to the coins — the card line kind triggers and the
 * card line and movement flow insert triggers (their current builders), the F22 settlement identity
 * index —, then each column is dropped (SQLite refuses a drop a trigger, index or CHECK still names,
 * which is the proof nothing does). No row moves.
 */
const LEGACY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  cc_annulled_purchases: ["amount"],
  cc_facturado_payment_charges: ["amount"],
  cc_feed_billing_close_amounts: ["amount"],
  cc_feed_installment_plans: ["stamp_tax"],
  cc_header_payment_legs: ["amount"],
  cc_installment_payments: ["amount"],
  cc_installment_purchases: ["total_amount"],
  cc_manual_payments: ["amount"],
  cc_plan_prepayments: ["amount"],
  cc_planted_payment_lines: ["amount"],
  cc_statement_lines: ["amount", "cuota_amount"],
  cc_statements: ["saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior"],
  cc_traspaso_deuda_links: ["from_amount", "to_amount"],
  credit_card_cupos: ["amount"],
  expense_entries: ["amount"],
  f22_settlements: ["amount"],
  fintual_synthetic_retiro_transfers: ["amount_clp"],
  flow_evidence: ["stated_amount"],
  flows: ["amount", "counter_amount"],
  income_entries: ["amount"],
  loan_payments: [
    "balance_after",
    "min_payment",
    "max_payment",
    "principal",
    "extra_principal",
    "interest",
    "insurance_fire",
    "insurance_life",
    "prepayment_charge",
  ],
  movement_dividend_details: ["gross_amount", "withholding_amount"],
  movement_mirror_merges: ["out_amount", "in_amount"],
  movements: ["amount", "counter_amount"],
  payroll_work_earnings: ["liquido"],
  pending_arrivals: ["amount"],
  santander_synthetic_cc_payment_transfers: ["amount_clp"],
  us_f1040_settlements: ["amount"],
};

const LABEL = "migration 440";

export function runDropLegacyMoney440(dbi: DatabaseType): void {
  reinstallTableTriggersInOrder(
    dbi,
    "cc_statement_lines",
    { ...CARD_LINE_KIND_TRIGGERS, flow_cc_statement_lines_ai: currentFlowInsertTriggerSql("cc_statement_lines") },
    LABEL
  );
  reinstallMovementFlowInsertTrigger(dbi, LABEL);
  dbi.exec(`DROP INDEX f22_settlements_identity;
CREATE UNIQUE INDEX f22_settlements_identity
  ON f22_settlements (tax_year, kind, COALESCE(account_id, 0), COALESCE(offset_tax_year, 0), occurred_on, amount_minor)`);

  let dropped = 0;
  for (const [table, columns] of Object.entries(LEGACY_COLUMNS)) {
    const generated = new Set(
      (dbi.prepare(`SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 2`).all(table) as { name: string }[]).map((c) => c.name)
    );
    for (const column of columns) {
      if (!generated.has(column)) throw new Error(`${LABEL}: ${table}.${column} is not a generated column`);
      dbi.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
      dropped++;
    }
  }
  const left = dbi
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%GENERATED ALWAYS AS (%\\_minor%' ESCAPE '\\'`)
    .all() as { name: string }[];
  if (left.length > 0) throw new Error(`${LABEL}: generated money columns left on ${left.map((t) => t.name).join(", ")}`);
  console.log(`${LABEL}: ${dropped} legacy money column(s) dropped`);
}
