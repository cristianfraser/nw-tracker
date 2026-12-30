/**
 * The day a fund goal's cuotas were sold. Fintual mails a withdrawal when it pays it, up to days after the sale, and the
 * price, what the goal held between the two days and the tax year are the sale's. So a sale has its day and its money
 * another, with the pesos in Fintual's balance between them (`fintualFundSaleRows.ts`). By strength of source:
 *
 *   1. the certificado, which prints the day (`fintual_certificado_sales`: kept, since the mail's row takes the place of its own);
 *   2. the mail's pesos and cuotas against the price Fintual published for each business day before the payment, when they
 *      are one day's and no day's price is missing;
 *   3. the payment's day, which proves nothing (`basis = 'payment'`).
 *
 * Only a sale booked with its record is dated: the rows on file from before are a person's to correct
 * (`scripts/fintual-fund-sale-days.ts`). Every call judges every record again from what is stored, so the order in which
 * the mail, the certificado and the prices arrive does not matter.
 */
import { addDaysIso, type FundAccountTransactionsPayload } from "nw-tracker-contracts";
import { BROKER_SETTLEMENT_WINDOW_DAYS, fintualClpBalanceAccountId } from "./brokerAdapter.js";
import { ensureBrokerCashAccounts } from "./brokerAccountsFromMail.js";
import { db } from "./db.js";
import { fromMinorIn, HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { fundSalePayments, fundSalesOnFile, forgetUnpaidFundSales, mergeFundSale, redateFundSale, splitFundSale, type FundSale } from "./fintualFundSaleRows.js";
import { fintualGoalByImportKey, type FintualGoal } from "./fintualGoals.js";
import { FINTUAL_UNITS_TOLERANCE } from "./fintualGoalMails.js";
import { fintualGoalUnitsFromMovementsThroughDate } from "./fintualGoalUnits.js";
import { publishedFundUnit } from "./fintualPublicSeriePrice.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { movementWrite } from "./movementWrites.js";
import { requireAt } from "./requireAt.js";

export type SaleDay = Pick<FundSale, "sold_on" | "basis">;

/** Keeps the withdrawals a certificado prints, in place of what an older one printed of the same days. */
export function recordCertificadoSales(transactions: FundAccountTransactionsPayload["transactions"]): void {
  const byGoal = new Map<string, FundAccountTransactionsPayload["transactions"]>();
  for (const t of transactions) byGoal.set(t.investment.id, [...(byGoal.get(t.investment.id) ?? []), t]);
  const clear = db.prepare(`DELETE FROM fintual_certificado_sales WHERE goal_id = ? AND sold_on BETWEEN ? AND ?`);
  const add = db.prepare(`INSERT INTO fintual_certificado_sales (goal_id, sold_on, position, amount_minor, units) VALUES (?, ?, ?, ?, ?)`);
  for (const [goal, rows] of byGoal) {
    const days = rows.map((r) => r.date).sort();
    clear.run(goal, days[0], days[days.length - 1]);
    const sales = rows.filter((r) => r.clp_out > 0 && r.units_out > 0);
    sales.forEach((s, i) => add.run(goal, s.date, i, toMinorIn(s.clp_out, HOME_CURRENCY), s.units_out));
  }
}

type PrintedSale = { sold_on: string; position: number; amount_minor: number; units: number };

/** The one business day before the payment, or on it, whose published price turns the cuotas into the pesos; null unless every day's is on file. */
export function saleDayByPrice(seriesKey: string, sale: Pick<FundSale, "amount_minor" | "units" | "paid_on">): string | null {
  const pesos = fromMinorIn(sale.amount_minor, HOME_CURRENCY);
  const fits: string[] = [];
  for (let back = BROKER_SETTLEMENT_WINDOW_DAYS; back >= 0; back -= 1) {
    const day = addDaysIso(sale.paid_on, -back);
    if (!isChileBusinessDay(day)) continue;
    const price = publishedFundUnit(seriesKey, day);
    if (price == null) return null;
    // Whole pesos, and cuotas and prices of four decimals.
    if (Math.abs(sale.units * price - pesos) <= 0.5 + 0.00005 * (price + sale.units)) fits.push(day);
  }
  return fits.length === 1 ? requireAt(fits, 0, "the one day that fits") : null;
}

/** The day of each sale by the strongest source on file: a printed sale is one mail's, the earlier the earlier payment's. */
export function saleDays(sales: readonly FundSale[]): Map<string, SaleDay> {
  const goalOf = db.prepare(`SELECT import_key FROM accounts WHERE id = ?`).pluck();
  const printedOf = db.prepare(`SELECT sold_on, position, amount_minor, units FROM fintual_certificado_sales WHERE goal_id = ? AND amount_minor = ? AND sold_on BETWEEN ? AND ? ORDER BY sold_on, position`);
  const taken = new Set<string>();
  const out = new Map<string, SaleDay>();
  for (const s of [...sales].sort((a, b) => a.paid_on.localeCompare(b.paid_on) || a.message_id.localeCompare(b.message_id))) {
    const goal: FintualGoal | null = fintualGoalByImportKey((goalOf.get(s.goal_account_id) as string | null) ?? "") ?? null;
    const printed = goal == null ? [] : (printedOf.all(goal.goalId, s.amount_minor, addDaysIso(s.paid_on, -BROKER_SETTLEMENT_WINDOW_DAYS), s.paid_on) as PrintedSale[]);
    const key = (p: PrintedSale) => `${goal?.goalId}|${p.sold_on}|${p.position}`;
    const mine = printed.find((p) => Math.abs(p.units - s.units) < FINTUAL_UNITS_TOLERANCE && !taken.has(key(p)));
    if (mine != null) taken.add(key(mine));
    const priced = mine != null || goal == null ? null : saleDayByPrice(goal.seriesKey, s);
    out.set(s.message_id, mine != null ? { sold_on: mine.sold_on, basis: "certificado" } : priced != null ? { sold_on: priced, basis: "price" } : { sold_on: s.paid_on, basis: "payment" });
  }
  return out;
}

/** Whether the goal's ledger holds the cuotas on every day before `until`, the one they leave it on now: one that goes below zero cannot be valued. */
function heldUntil(sale: FundSale, soldOn: string, until: string): boolean {
  for (let day = soldOn; day < until; day = addDaysIso(day, 1)) {
    if ((fintualGoalUnitsFromMovementsThroughDate(sale.goal_account_id, day) ?? 0) - sale.units < -FINTUAL_UNITS_TOLERANCE) return false;
  }
  return true;
}

/** Fintual's peso balance, created when a sale first needs it. */
function balanceAccountId(): number {
  ensureBrokerCashAccounts("fintual", [HOME_CURRENCY as "clp"]); // convention-ok: Fintual's own cash account is a peso one
  return fintualClpBalanceAccountId();
}

/**
 * Dates every recorded sale and gives it the rows its day asks for. Call it at the end of whatever books a goal's mails, a
 * peso account's lines or a certificado, before Fintual's cash openings are settled; it writes only what changed.
 */
export function settleFundSales(): void {
  movementWrite(() =>
    db.transaction(() => {
      forgetUnpaidFundSales();
      const sales = fundSalesOnFile();
      if (sales.length === 0) return;
      const days = saleDays(sales);
      const restate = db.prepare(`UPDATE fund_sales SET sold_on = ?, basis = ? WHERE message_id = ?`);
      for (const sale of sales) {
        const day = days.get(sale.message_id);
        if (day == null) throw new Error(`fund sale of mail ${sale.message_id}: not dated`);
        // With no payment, the sale into Fintual's own balance: one row, on the day of the sale.
        const paidOn = fundSalePayments(sale.message_id).map((p) => p.occurred_on).sort()[0];
        if (paidOn != null && (day.basis === "payment" || day.sold_on >= paidOn)) mergeFundSale(sale);
        else if (!heldUntil(sale, day.sold_on, sale.sale_movement_id == null ? (paidOn ?? sale.paid_on) : sale.sold_on)) continue;
        else if (sale.sale_movement_id != null) redateFundSale(sale, day.sold_on);
        else splitFundSale({ ...sale, ...day }, balanceAccountId());
        // Only once the rows say it: a day the ledger cannot hold yet is judged again when more of it is on file.
        if (sale.sold_on !== day.sold_on || sale.basis !== day.basis) restate.run(day.sold_on, day.basis, sale.message_id);
      }
    })()
  );
}
