/**
 * Interest / bank-paid yield (`savings_earnings`) and account-charged commissions (`cash_fee`)
 * on ledger cash accounts (pesos and any foreign currency).
 *
 * Both move the account balance (see `signedNativeDeltaForAccountMovement` / signed CLP) but are the
 * account's own rentability — **not** personal capital. So the "deposited" line for these accounts
 * is `balance − net interest` where net interest = Σ interest − Σ fees, making P/L = interest −
 * fees (in the account's native currency; the CLP display converts at the same rate as the
 * balance, so no phantom FX shows up as capital). Amounts are summed as ABS with the sign carried
 * by the kind: foreign single-leg rows are stored positive by convention, and a CLP fee row is stored
 * negative for the balance walk — either way the fee reduces net interest here.
 */
import { minorAmountSql } from "./moneySql.js";
import type { Database } from "better-sqlite3";
import { db } from "./db.js";

export const SAVINGS_EARNINGS_FLOW_KIND = "savings_earnings";
/** Commission charged to the cash balance (Racional portafolio comisión) — P/L cost, not capital. */
export const CASH_FEE_FLOW_KIND = "cash_fee";

/** Σ interest − Σ fees on `accountId` through `asOfYmd`, in `currency` (its legs in it). */
export function foreignCashInterestThroughDate(
  accountId: number,
  asOfYmd: string,
  currency: string,
  dbHandle: Database = db
): number {
  const leg = `(CASE WHEN currency = @c THEN ${minorAmountSql("amount_minor", "currency")} WHEN counter_currency = @c THEN ${minorAmountSql("counter_amount_minor", "counter_currency")} END)`;
  const row = dbHandle
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN flow_kind = '${SAVINGS_EARNINGS_FLOW_KIND}'
                                THEN ABS(${leg})
                                ELSE -ABS(${leg}) END), 0) AS s
       FROM movements
       WHERE account_id = @a
         AND flow_kind IN ('${SAVINGS_EARNINGS_FLOW_KIND}', '${CASH_FEE_FLOW_KIND}')
         AND ${leg} IS NOT NULL
         AND occurred_on <= @d`
    )
    .get({ a: accountId, c: currency, d: asOfYmd }) as { s: number };
  return row.s;
}
