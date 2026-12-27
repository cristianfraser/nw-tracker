/**
 * Interest credited in a window: every `savings_earnings` movement on an account (a bank account's
 * interest, a broker's sweep, a savings account's earnings), in the currency it was credited in,
 * with the payers behind the account (`payers.ts`) and, on a savings account, which part of the
 * credit it is (`movement_interest_parts`: interest, or the inflation adjustment). No conversion, no reajuste, no code.
 */
import { minorAmountSql } from "../moneySql.js";
import { db } from "../db.js";
import { inStatedOrder } from "../movementStatedOrder.js";
import type { DateWindow } from "../dateWindow.js";
import type { InterestPart } from "../savingsRows.js";
import { loadAccountPayers, type AccountPayer } from "./payers.js";

export type InterestFact = {
  movementId: number;
  date: string;
  accountId: number;
  currency: string;
  /** As credited, in `currency` (positive: earned). */
  amount: number;
  /** Who stands behind the account; empty when no broker role or bank number names one. */
  payers: AccountPayer[];
  /** Null on an account whose bank does not split its credits. */
  part: InterestPart | null;
};

/** The window's interest, by date, a day in its stated order. */
export function interestFacts(window: DateWindow): InterestFact[] {
  const payers = loadAccountPayers();
  const rows = db
    .prepare(
      `SELECT id, account_id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, p.part
         FROM movements LEFT JOIN movement_interest_parts p ON p.movement_id = movements.id
        WHERE flow_kind = 'savings_earnings' AND account_id IS NOT NULL AND occurred_on >= ? AND occurred_on <= ?`
    )
    .all(window.fromYmd, window.throughYmd) as { id: number; account_id: number; occurred_on: string; amount: number; currency: string; part: InterestPart | null }[];
  return inStatedOrder(rows).map((r) => ({
    movementId: r.id,
    date: r.occurred_on,
    accountId: r.account_id,
    currency: r.currency,
    amount: r.amount,
    payers: payers.get(r.account_id) ?? [],
    part: r.part,
  }));
}
