/**
 * The withdrawals of a fund goal booked before sales had a day of their own (`fintualFundSales.ts`): each is one transfer on
 * its payment's day, and no run changes it. This finds the ones a source on file proves were sold earlier, for a person to
 * look at and accept (`scripts/fintual-fund-sale-days.ts`). Only a row its mail wrote or matched is listed: the mail states
 * the payment's day, and the whole of a withdrawal the bank received in parts.
 */
import { accountOrNull, fintualClpBalanceAccountId } from "./brokerAdapter.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { fundSalePayments, fundSaleRowMails, fundSalesOnFile, joinFundSale, recordFundSale, redateFundSale, type FundSale } from "./fintualFundSaleRows.js";
import { saleDays, settleFundSales, type SaleDay } from "./fintualFundSales.js";
import { fintualGoalAccountIds } from "./fintualNamedGoals.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { movementWrite } from "./movementWrites.js";

type Row = { id: number; message_id: string; sent_at: string; goal_account_id: number; goal: string; to_account_id: number; occurred_on: string; amount_minor: number; units: number; note: string | null; mailed_minor: number | null };

export type UndatedFundSale = FundSale & SaleDay & { goal: string; booked_on: string; movement_ids: number[] };

/** The undated withdrawals, each with the day the sources on file give it (`basis = 'payment'`: none does). */
export function undatedFundSales(): UndatedFundSale[] {
  const balance = accountOrNull(() => fintualClpBalanceAccountId());
  const goals = new Set(fintualGoalAccountIds());
  const banks = new Set(listMovementBalanceCashAccountIds());
  const dated = fundSaleRowMails();
  const rows = (
    db
      .prepare(
        `SELECT m.id, t.message_id, t.occurred_at AS sent_at, m.from_account_id AS goal_account_id, a.name AS goal, m.to_account_id, m.occurred_on, m.amount_minor, ABS(m.units_delta) AS units, m.note, w.amount_minor AS mailed_minor
         FROM movements m JOIN movement_event_times t ON t.movement_id = m.id AND t.source = 'broker_mail' AND t.message_id IS NOT NULL JOIN accounts a ON a.id = m.from_account_id
         LEFT JOIN fintual_paid_withdrawals w ON w.message_id = t.message_id
         WHERE m.currency = '${HOME_CURRENCY}' AND m.units_delta <> 0 AND m.to_account_id IS NOT NULL ORDER BY m.occurred_on, m.id`
      )
      .all() as Row[]
  ).filter((r) => goals.has(r.goal_account_id) && (r.to_account_id === balance || banks.has(r.to_account_id)) && !dated.has(r.id));
  // The bank received it in parts of one day: the first has the mail, and all of them its words.
  const partsOf = db.prepare(
    `SELECT m.id, m.amount_minor, ABS(m.units_delta) AS units FROM movements m WHERE m.from_account_id = ? AND m.to_account_id = ? AND m.occurred_on = ? AND m.note IS ? AND m.units_delta <> 0
       AND (m.id = ? OR NOT EXISTS (SELECT 1 FROM movement_event_times t WHERE t.movement_id = m.id)) ORDER BY m.id`
  );
  const found = rows.flatMap((r) => {
    const whole = r.mailed_minor == null || r.mailed_minor === r.amount_minor;
    const parts = (whole ? [{ id: r.id, amount_minor: r.amount_minor, units: r.units }] : partsOf.all(r.goal_account_id, r.to_account_id, r.occurred_on, r.note, r.id)) as { id: number; amount_minor: number; units: number }[];
    const amount_minor = parts.reduce((n, p) => n + p.amount_minor, 0);
    if (!whole && amount_minor !== r.mailed_minor) return [];
    const paid_on = chileWallClockAt(new Date(r.sent_at)).ymd;
    const units = Math.round(parts.reduce((n, p) => n + p.units, 0) * 1e4) / 1e4;
    const sale: FundSale = { message_id: r.message_id, sale_movement_id: null, goal_account_id: r.goal_account_id, amount_minor, units, paid_to: r.to_account_id === balance ? "balance" : "bank", paid_on, sold_on: paid_on, basis: "payment" };
    return [{ sale, goal: r.goal, booked_on: r.occurred_on, movement_ids: parts.map((p) => p.id) }];
  });
  const days = saleDays(found.map((f) => f.sale));
  return found.map(({ sale, ...f }) => ({ ...sale, ...f, ...days.get(sale.message_id) }));
}

/** The ones proven sold before the day they are booked on. */
export const provenUndatedFundSales = (): UndatedFundSale[] => undatedFundSales().filter((s) => s.basis !== "payment" && s.sold_on < s.booked_on);

/** Records these sales, which dates them as a new one is. */
export function dateFundSales(sales: readonly UndatedFundSale[]): void {
  db.transaction(() => {
    for (const s of sales) recordFundSale({ message_id: s.message_id, paid_to: s.paid_to, paid_on: s.paid_to === "balance" ? s.booked_on : s.paid_on }, s.movement_ids);
    settleFundSales();
  })();
}

/** Takes back {@link dateFundSales} for the sales these movements are of: one row again, on the payment's day, which no run dates. */
export function undateFundSales(movementIds: readonly number[]): number {
  return movementWrite(() =>
    db.transaction(() => {
      const mailOf = fundSaleRowMails();
      const unknown = movementIds.filter((id) => !mailOf.has(id));
      if (unknown.length > 0) throw new Error(`not a row of a dated sale: movement ${unknown.join(", ")}`);
      const mails = new Set(movementIds.map((id) => mailOf.get(id)));
      const sales = fundSalesOnFile().filter((s) => mails.has(s.message_id));
      for (const sale of sales) {
        for (const payment of fundSalePayments(sale.message_id)) joinFundSale(payment.movement_id);
        if (sale.paid_to === "balance") {
          redateFundSale(sale, sale.paid_on);
          db.prepare(`DELETE FROM fund_sales WHERE message_id = ?`).run(sale.message_id);
        }
      }
      return sales.length;
    })()
  );
}
