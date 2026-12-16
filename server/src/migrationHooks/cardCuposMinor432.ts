import type { Database as DatabaseType } from "better-sqlite3";
import { minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/** Migration 432: `credit_card_cupos.amount` stored as `amount_minor` (docs/money-integers-plan.md §5.1). */
export function runCardCuposMinor432(dbi: DatabaseType): void {
  const currency = { column: "currency" };
  rebuildWithMinorColumns(dbi, {
    table: "credit_card_cupos",
    label: "migration 432",
    columns: [{ column: "amount", currency }],
    createSql: `CREATE TABLE "credit_card_cupos__minor" (
  account_id INTEGER NOT NULL REFERENCES credit_card_account_config(account_id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${minorAmountColumnsSql("amount", currency, { notNull: true, checks: ["amount_minor >= 0"] })},
  PRIMARY KEY (account_id, currency)
)`,
  });
}
