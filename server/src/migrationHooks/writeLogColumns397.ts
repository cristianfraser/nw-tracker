import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogUpdateTriggerSql397 } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * The tables whose write-log UPDATE trigger was built before columns a later migration added (or
 * renamed in place), so an update of one of those columns alone logged nothing, and the columns it
 * missed:
 *
 * - `cc_installment_purchases` (270): `flow_id` (279)
 * - `cc_statement_lines` (270, edited by 319): `kind` (276), `flow_id` (279)
 * - `movements` (270): `flow_id` (279)
 * - `expense_entries` (270, edited by 316): `merchant` (275), `flow_id` (279)
 * - `income_entries` (270, edited by 316): `flow_id` (279)
 * - `flows` (279): `retired_on`, `retired_key`, `retired_source_table`, `retired_document_key` (290)
 * - `loan_payments` (293): `parts_difference_reason` (309)
 * - `movement_bank_postings` (270): `occurred_on_basis` (329)
 * - `portfolio_groups` (337): `basket` (362)
 * - `portfolio_group_items` (270): `link_gross` (394)
 * - `currencies` (312): `symbol_after`, `display_digits` (364)
 * - `cc_traspaso_deuda_links` (322, by edit): every column watched, in another order than the
 *   builder writes them (re-created so the text is the builder's, as everywhere else).
 *
 * Found by comparing every installed trigger with the builders' output (`triggersCurrent.test.ts`);
 * the same on a database built from scratch and on one migrated from before migration 395.
 */
export const WRITE_LOG_TABLES_397 = [
  "cc_installment_purchases",
  "cc_statement_lines",
  "movements",
  "expense_entries",
  "income_entries",
  "flows",
  "loan_payments",
  "movement_bank_postings",
  "portfolio_groups",
  "portfolio_group_items",
  "currencies",
  "cc_traspaso_deuda_links",
] as const;

/**
 * Migration 397 hook: re-creates the write-log UPDATE trigger of each table above over its columns
 * now (`writeLogUpdateTriggerSql397`), keeping the table's trigger order
 * (`reinstallTableTriggersInOrder`). Nothing else changes. Pure: no `db` import.
 */
export function runWriteLogColumns397(dbi: DatabaseType): { reinstalled: string[] } {
  const reinstalled: string[] = [];
  for (const table of WRITE_LOG_TABLES_397) {
    const name = `write_log_${table}_au`;
    reinstalled.push(
      ...reinstallTableTriggersInOrder(dbi, table, { [name]: writeLogUpdateTriggerSql397(dbi, table) }, "migration 397")
    );
  }
  return { reinstalled };
}
