/**
 * Deposits into a housing savings account and who paid them. Such a row is presumed to come from an own
 * checking account, and stays unlinked when no debit pairs with it. A person may say that someone else paid it
 * straight in: that is the event a third party's checking credit is, so it takes the same state, the income
 * classification of the row's flow (`flow_income_overrides`, and `flow_refunds` for a refund of spending; the
 * writers are in `flowsCheckingIncomeOverrides.ts` and `checkingExpenseRefunds.ts`).
 *
 * A checking credit is income until something says otherwise; a savings deposit is not. So here the
 * classification itself is the mark: with none on file the row is no income, and «excluded» is the same as
 * taking the mark off. The row stays a `deposit` either way: it is capital that entered the account, so its
 * balance, deposits and returns do not read the mark.
 */
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { movementDescription } from "./bankRowFacts.js";
import { db } from "./db.js";
import { HOUSING_SAVINGS_KIND } from "./monthPrecisionAccountKinds.js";
import { minorAmountSql } from "./moneySql.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import type { OutsideDepositState } from "nw-tracker-contracts/dto/flows";

/** Subquery over a movement `m`: a person classified it as income, so it is no leg of a transfer between own accounts. */
export const CLASSIFIED_AS_INCOME_SQL = `SELECT 1 FROM flow_income_overrides o
  WHERE o.flow_id = m.flow_id AND o.is_excluded = 0 AND (o.income_kind IS NOT NULL OR o.force_include = 1)`;

/** Who paid a deposit in: an own debit linked to it, the tax office, someone else (a person said so), or nothing on file says. */
type SavingsDepositFunding = "own_debit" | "tax_refund" | "outside" | "unknown";

export type SavingsDeposit = { movement_id: number; account_id: number; occurred_on: string; amount_clp: number; funding: SavingsDepositFunding };

const SAVINGS_DEPOSITS_SQL = `SELECT m.id AS movement_id, m.account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount_clp,
    CASE WHEN EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND l.counterpart_flow_id = m.flow_id) THEN 'own_debit'
         WHEN EXISTS (SELECT 1 FROM f22_settlements f WHERE f.kind = 'refund' AND f.movement_id = m.id) THEN 'tax_refund'
         WHEN EXISTS (${CLASSIFIED_AS_INCOME_SQL}) THEN 'outside'
         ELSE 'unknown' END AS funding
  FROM movements m
  WHERE m.account_id IS NOT NULL AND m.flow_kind = 'deposit' AND m.currency = '${HOME_CURRENCY}' AND m.amount_minor > 0`;

const onSavingsAccount = (d: SavingsDeposit) => accountKindSlugForAccountId(d.account_id) === HOUSING_SAVINGS_KIND;

/** What the pages offer on a row, by the rule the writers enforce: only a deposit nothing on file explains can be marked. */
export function outsideDepositState(deposit: SavingsDeposit | undefined): OutsideDepositState {
  if (deposit?.funding === "outside") return "marked";
  return deposit?.funding === "unknown" ? "can_mark" : null;
}

/** The savings deposit a movement is; null for any other row. */
export function savingsDepositOf(movementId: number): SavingsDeposit | null {
  const row = db.prepare(`${SAVINGS_DEPOSITS_SQL} AND m.id = ?`).get(movementId) as SavingsDeposit | undefined;
  return row != null && onSavingsAccount(row) ? row : null;
}

/** Every savings deposit, by movement. */
export function savingsDepositsByMovement(): Map<number, SavingsDeposit> {
  const rows = db.prepare(SAVINGS_DEPOSITS_SQL).all() as SavingsDeposit[];
  return new Map(rows.filter(onSavingsAccount).map((d) => [d.movement_id, d]));
}

/** The savings deposits a person said someone else paid in, oldest first. */
export function listOutsideDeposits(): SavingsDeposit[] {
  const rows = db.prepare(`${SAVINGS_DEPOSITS_SQL} AND EXISTS (${CLASSIFIED_AS_INCOME_SQL}) ORDER BY m.occurred_on, m.id`).all() as SavingsDeposit[];
  return rows.filter((d) => d.funding === "outside" && onSavingsAccount(d));
}

/** What names such a row in a list of income or of spending: its note, which is optional here, else the account it was paid into. */
export function creditDescription(movementId: number, accountId: number): string {
  return movementDescription(movementId) || (db.prepare(`SELECT name FROM accounts WHERE id = ?`).pluck().get(accountId) as string);
}
