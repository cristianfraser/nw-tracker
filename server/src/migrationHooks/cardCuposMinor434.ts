import type { Database as DatabaseType } from "better-sqlite3";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/** Migration 434: `credit_card_cupos.amount` stored as `amount_minor` (docs/history/money-integers-plan.md §5.1). */
export function runCardCuposMinor434(dbi: DatabaseType): void {
  const currency = { column: "currency" };
  const report = rebuildWithMinorColumns(dbi, {
    table: "credit_card_cupos",
    scales: MINOR_SCALES_V1,
    label: "migration 434",
    columns: [{ column: "amount", currency }],
    createSql: `CREATE TABLE "credit_card_cupos__minor" (
  account_id INTEGER NOT NULL REFERENCES credit_card_account_config(account_id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${minorAmountColumnsSql("amount", currency, { scales: MINOR_SCALES_V1, notNull: true, checks: ["amount_minor >= 0"] })},
  PRIMARY KEY (account_id, currency)
)`,
  });
  logMinorRebuild("migration 434", report);
}
