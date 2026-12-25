import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 504: the write-log triggers of the certificate tables. */
export function runTermDepositCertificates504(dbi: DatabaseType): void {
  const tables = {
    term_deposit_certificates: ["bank", "year", "certificate_number", "created_at"],
    term_deposit_periods: ["id", "bank", "deposit_number", "start_on", "end_on", "currency", "principal_minor", "payout_minor", "created_at"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
