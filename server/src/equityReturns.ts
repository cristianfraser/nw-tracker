/**
 * Equity MTM returns: dividends are investment return, not capital.
 *
 * Cost basis = deposited capital. A cash payout (`dividend_payout` transfer, stock →
 * cash) reduces the deposited line as a negative capital flow; a reinvestment is a
 * separate `stock_buy` that nets it out (see `equityBrokerageCapitalFlows.ts`).
 * Total return = value − deposited.
 */

import { returnKeptFlowShare } from "./valuationIncomplete.js";
import { minorAmountSql } from "./moneySql.js";
import { accountUsesEquityMtm } from "./brokerageEquityMtm.js";
import { db } from "./db.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { MOVEMENT_AMOUNT_COLUMNS_SQL, type MovementAmountFields } from "./movementAmounts.js";
import { flowAdjustedPct } from "./periodReturns.js";
import { flowEventInUnit, nativeFlowLeg, type DisplayUnitCode, type FlowEvent, referenceAmountAtMid } from "./rates.js";

/**
 * Every dividend a return counts (`dividend_payout` transfers; of a position with shares of unknown
 * cost, the part paid on the others), in the currency it was paid in (the
 * cash account's): pesos at face, any other currency with its own amount and its reference pesos.
 */
function dividendEventsForAccount(accountId: number, everyShare = false): FlowEvent[] {
  if (!Number.isFinite(accountId) || accountId <= 0 || !accountUsesEquityMtm(accountId)) return [];
  const rows = db
    .prepare(
      `SELECT id, occurred_on, ${MOVEMENT_AMOUNT_COLUMNS_SQL}
       FROM movements
       WHERE account_id IS NULL
         AND from_account_id = ?
         AND flow_kind = 'dividend_payout'
         AND ${minorAmountSql("amount_minor", "currency")} != 0
       ORDER BY occurred_on, id`
    )
    .all(accountId) as ({ id: number; occurred_on: string } & MovementAmountFields)[];
  const out: FlowEvent[] = [];
  for (const r of rows) {
    // The part paid on shares whose cost is on file: the rest is left out with their value (`valuationIncomplete.ts`).
    const paid = Math.abs(r.amount) * (everyShare ? 1 : returnKeptFlowShare(accountId, r.id));
    if (paid === 0) continue;
    if (isHomeCurrency(r.currency)) {
      out.push({ occurred_on: r.occurred_on, amt: paid });
      continue;
    }
    const clp = referenceAmountAtMid(paid, r.currency, HOME_CURRENCY, r.occurred_on);
    if (clp != null && Number.isFinite(clp)) out.push({ occurred_on: r.occurred_on, amt: clp, ...nativeFlowLeg(paid, r.currency) });
  }
  return out;
}

/**
 * Σ of the dividends received in `unit`, each at its own day's rate (its own amount in the currency
 * it was paid in); with `throughYmd`, only those paid on or before that day.
 */
export function totalDividendsInUnitForAccount(accountId: number, unit: DisplayUnitCode, throughYmd?: string): number {
  let sum = 0;
  for (const e of dividendEventsForAccount(accountId)) {
    if (throughYmd != null && e.occurred_on > throughYmd) continue;
    sum += flowEventInUnit(e, unit);
  }
  return sum;
}

/** Σ of every dividend the position paid, on the shares of unknown cost too: what was received, beside the part a return counts. */
export function dividendsReceivedInUnitForAccount(accountId: number, unit: DisplayUnitCode, throughYmd?: string): number {
  let sum = 0;
  for (const e of dividendEventsForAccount(accountId, true)) {
    if (throughYmd != null && e.occurred_on > throughYmd) continue;
    sum += flowEventInUnit(e, unit);
  }
  return sum;
}

export type EquityReturnSnapshot = {
  /** Total dividends received as payouts (already netted in `total_return`), in the unit. */
  dividends: number;
  total_return: number | null;
  return_on_deposited_pct: number | null;
};

/**
 * An equity position's returns in `unit`; `deposited` and `value` are in `unit`, and `value` is the
 * part a return counts (less the shares of unknown cost, whose gain cannot be stated).
 */
export function equityReturnSnapshot(
  accountId: number,
  deposited: number | null,
  value: number | null,
  unit: DisplayUnitCode
): EquityReturnSnapshot | null {
  if (!accountUsesEquityMtm(accountId)) return null;
  const total_return =
    value != null && Number.isFinite(value) && deposited != null ? value - deposited : null;
  // Lifetime return on the capital deposited — the shared rule's prior-less frame, so a
  // position sold off (bought and sold within its lifetime) reads null, not −100%.
  const return_on_deposited_pct =
    deposited == null ? null : flowAdjustedPct(total_return, null, deposited, value, unit);
  return {
    dividends: totalDividendsInUnitForAccount(accountId, unit),
    total_return,
    return_on_deposited_pct,
  };
}
