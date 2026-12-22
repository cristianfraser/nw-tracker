import type { Database as DatabaseType } from "better-sqlite3";
import { markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 470";

const STATEMENTS = {
  table: "cc_statements",
  targets: (r: string) => [
    { account: `${r}.account_id`, date: `COALESCE(NULLIF(${r}.period_from, ''), ${r}.statement_date)` },
  ],
  watch: [
    "account_id", "statement_date", "period_from", "period_to", "pay_by", "currency",
    "monto_pagado_anterior_minor", "monto_pagado_anterior_date", "source_pdf", "saldo_anterior_minor",
    "abono_minor", "compras_cargos_minor", "deuda_total_minor", "monto_facturado_minor", "next_period_from",
    "next_period_to",
  ],
};

const BILLING_MONTHS = {
  table: "cc_billing_month_metrics",
  targets: (r: string) => [{ account: `${r}.account_id`, date: `${r}.as_of_date` }],
  watch: ["account_id", "billing_month", "as_of_date", "as_of_kind", "metric", "currency", "amount"],
};

const columnsOf = (dbi: DatabaseType, table: string): string[] =>
  (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);

const triggerName = (sql: string): string => /^CREATE TRIGGER (\S+)/.exec(sql)![1]!;

/**
 * Migration 470: `cc_statements` update triggers also watch the billed amounts and no longer log the
 * import fingerprint; `cc_billing_month_metrics` logs dated mark rows in place of undated writes.
 */
export function runCardChangesDated470(dbi: DatabaseType): void {
  const statementUpdates = [
    ...markInputTriggerSql(STATEMENTS).filter((sql) => triggerName(sql) === "mark_input_cc_statements_au"),
    ...writeLogTriggerSql("cc_statements", columnsOf(dbi, "cc_statements"), STATEMENTS.watch),
  ];
  reinstallTableTriggersInOrder(
    dbi,
    "cc_statements",
    Object.fromEntries(statementUpdates.map((sql) => [triggerName(sql), sql])),
    LABEL
  );

  for (const op of ["ai", "ad", "au"]) dbi.exec(`DROP TRIGGER write_log_cc_billing_month_metrics_${op}`);
  const table = "cc_billing_month_metrics";
  for (const sql of [...markInputTriggerSql(BILLING_MONTHS), ...writeLogTriggerSql(table, columnsOf(dbi, table), BILLING_MONTHS.watch)]) {
    dbi.exec(sql);
  }
}
