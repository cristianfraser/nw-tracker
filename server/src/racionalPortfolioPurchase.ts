/**
 * «Invertiste $X en tu Portafolio …»: the purchase of a managed portfolio. The mail states the pesos that went
 * into each fund and into the portfolio's caja, and no share count, which no other document states either.
 *
 * - **The caja's pesos** are booked as stated: Racional CLP → caja.
 * - **A fund's pesos** need its shares (a purchase without them is no tax lot). They are booked with the shares
 *   the portfolio's own liquidation sold, and only when the documents prove both are the same shares
 *   ({@link provenPurchaseShares}). Until then the row waits (`portfolio_shares_unstated`).
 *
 * The mails are sent whole on every run, so a purchase that waits books once the list brought the liquidation:
 * the same ledger whichever came first.
 */
import type { BrokerNotification } from "nw-tracker-contracts";
import { addDaysIso, chileDayOf, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { brokerCleanThrough } from "./brokerReadCoverage.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { toMinorIn } from "./displayUnits.js";
import { groupsThatFit } from "./matching/groupsThatFit.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_OPENING_UNITS } from "./movementFlowType.js";
import { recordedSplitsOfAccount } from "./stockSplitRows.js";

type OutOfCash = { id: number; occurred_on: string; amount: number };

/**
 * The transfers from Racional CLP into the caja or a position that are the whole purchase already (booked by
 * hand, in one row or several of one day), the nearest day first; null when none add up to it.
 */
export function portfolioPurchaseOnFile(racionalClpId: number, cajaId: number | null, day: string, total: number, taken: ReadonlySet<number>): number[] | null {
  const rows = (
    db
      .prepare(
        `SELECT m.id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount
         FROM movements m JOIN accounts a ON a.id = m.to_account_id
         WHERE m.from_account_id = ? AND m.currency = ? AND (a.id = ? OR a.equity_ticker IS NOT NULL)
           AND ABS(julianday(m.occurred_on) - julianday(?)) <= ?
         ORDER BY m.occurred_on, m.id`
      )
      .all(racionalClpId, HOME_CURRENCY, cajaId, day, BROKER_SETTLEMENT_WINDOW_DAYS) as OutOfCash[]
  ).filter((r) => !taken.has(r.id));
  const distance = (d: string) => Math.abs(daysBetweenIso(day, d));
  const isTotal = (g: readonly OutOfCash[]) => toMinorIn(g.reduce((s, r) => s + r.amount, 0), HOME_CURRENCY) === toMinorIn(total, HOME_CURRENCY);
  for (const d of [...new Set(rows.map((r) => r.occurred_on))].sort((a, b) => distance(a) - distance(b))) {
    const ofDay = rows.filter((r) => r.occurred_on === d);
    const whole = [...ofDay.filter((r) => isTotal([r])).map((r) => [r]), ...groupsThatFit(ofDay, isTotal)];
    if (whole.length > 0) return whole[0]!.map((r) => r.id);
  }
  return null;
}

type LedgerRow = {
  id: number;
  occurred_on: string;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  amount_minor: number;
  currency: string;
  units_delta: number | null;
  flow_kind: string | null;
};

const stmtRowsOf = db.prepare(
  `SELECT id, occurred_on, account_id, from_account_id, to_account_id, amount_minor, currency, units_delta, flow_kind
   FROM movements WHERE account_id = @id OR from_account_id = @id OR to_account_id = @id ORDER BY occurred_on, id`
);

/** Longer than the time between two monthly commissions. */
export const PORTFOLIO_ENDED_AFTER_DAYS = 35;

/** Whether Racional's list was read with nothing left to fix on `day` or later. */
function listReadCleanSince(day: string): boolean {
  const readThrough = brokerCleanThrough("racional");
  return readThrough != null && chileDayOf(new Date(readThrough)) >= day;
}

/** The shares proven, or the day from which a read of Racional's list would prove them (all else holds). */
export type PurchaseSharesProof = { shares: string } | { list_read_needed_from: string };

/** Whether no liquidation will ever prove the shares of these purchases: which bought how many is stated nowhere. */
export function portfolioSharesNeverProven(purchases: readonly BrokerNotification[]): boolean {
  return purchases.length !== 1 || purchases[0]!.portfolio?.positions.length !== 1;
}

/**
 * The shares a portfolio purchase bought, when the documents prove they are the ones its liquidation sold;
 * else null. All of it must hold:
 * - it is the only portfolio purchase Racional's mails state, and it bought one fund;
 * - the fund's only movement is one sale into Racional CLP, on or after the purchase, with no split between;
 * - the caja got this purchase's pesos, then only commissions, and gave the rest back on the day of that sale,
 *   which leaves it at exactly zero: any other trade of the portfolio would have moved it;
 * - Racional's own list was read whole a commission month past the sale ({@link PORTFOLIO_ENDED_AFTER_DAYS}).
 *   No document says a sale was of everything, but a portfolio that still held shares is charged again within
 *   the month, and a row of it after the sale breaks the rule above. The same read lists a split, and one that
 *   is not on file blocks the list, so «no split recorded» is then «no split».
 */
export function provenPurchaseShares(o: {
  purchases: readonly BrokerNotification[];
  day: string;
  positionId: number;
  racionalClpId: number;
  cajaId: number;
  /** The purchase's own caja row when it is on file. */
  cajaRowId: number | null;
}): PurchaseSharesProof | null {
  const only = o.purchases.length === 1 ? o.purchases[0] : undefined;
  if (only?.portfolio == null || only.portfolio.positions.length !== 1 || !(only.portfolio.cash > 0)) return null;
  const position = (stmtRowsOf.all({ id: o.positionId }) as LedgerRow[]).filter((r) => r.flow_kind !== FLOW_KIND_OPENING_UNITS);
  const sale = position.length === 1 ? position[0]! : null;
  if (sale == null || sale.flow_kind !== "stock_sell" || sale.to_account_id !== o.racionalClpId || sale.currency !== HOME_CURRENCY) return null;
  if (sale.units_delta == null || !(sale.units_delta > 0) || sale.occurred_on < o.day) return null;
  if (recordedSplitsOfAccount(o.positionId, db).some((s) => s.ex_date > o.day && s.ex_date <= sale.occurred_on)) return null;

  let left = toMinorIn(only.portfolio.cash, HOME_CURRENCY);
  let returned = 0;
  for (const r of stmtRowsOf.all({ id: o.cajaId }) as LedgerRow[]) {
    if (r.id === o.cajaRowId) continue;
    if (r.currency !== HOME_CURRENCY || r.occurred_on < o.day || r.occurred_on > sale.occurred_on) return null;
    if (r.account_id === o.cajaId && r.flow_kind === "cash_fee") left -= Math.abs(r.amount_minor);
    else if (r.from_account_id === o.cajaId && r.to_account_id === o.racionalClpId && r.occurred_on === sale.occurred_on) {
      left -= r.amount_minor;
      returned += 1;
    } else return null;
  }
  if (returned !== 1 || left !== 0) return null;
  const endedFrom = addDaysIso(sale.occurred_on, PORTFOLIO_ENDED_AFTER_DAYS);
  return listReadCleanSince(endedFrom) ? { shares: String(sale.units_delta) } : { list_read_needed_from: endedFrom };
}
