/**
 * The rows of a fund goal's sale that a mail paid (`fund_sales`): one transfer goal → bank that carries the cuotas, or, once the
 * day of the sale is known and earlier (`fintualFundSales.ts`), two. The sale takes the cuotas out of the goal into Fintual's
 * peso balance on its day, and the payment keeps its row, its day and everything filed on it, and leaves from that balance.
 *
 * Whatever gives a payment's bank line back, or deletes the payment, joins the two first ({@link joinFundSale}): it then finds
 * the one transfer the mail wrote. Its mail books it again, and records it again.
 */
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { fromMinorIn, HOME_CURRENCY } from "./displayUnits.js";
import { movementArrival, movementArrivesAs } from "./flows/flowFirstSeen.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { deleteMovements, insertMovement, restateMovementDay, restateTransferSource } from "./movementWrites.js";
import { requireAt } from "./requireAt.js";

export type FundSale = {
  message_id: string;
  sale_movement_id: number | null;
  goal_account_id: number;
  amount_minor: number;
  units: number;
  paid_to: "bank" | "balance";
  paid_on: string;
  sold_on: string;
  basis: "certificado" | "price" | "payment";
};

export type FundSalePayment = { movement_id: number; units: number; from_account_id: number; units_delta: number | null; occurred_on: string; note: string | null };

const COLUMNS = "message_id, sale_movement_id, goal_account_id, amount_minor, units, paid_to, paid_on, sold_on, basis";

/** SQL: the account the pesos of transfer `alias` were sold from: its goal, also when they went through Fintual's balance. */
export const soldFromAccountSql = (alias: string): string =>
  `COALESCE((SELECT fs.goal_account_id FROM fund_sale_payments fp JOIN fund_sales fs ON fs.message_id = fp.message_id WHERE fp.movement_id = ${alias}.id), ${alias}.from_account_id)`;

export const fundSalesOnFile = (dbHandle: Database = db): FundSale[] => dbHandle.prepare(`SELECT ${COLUMNS} FROM fund_sales ORDER BY paid_on, message_id`).all() as FundSale[];

export function fundSalePayments(messageId: string, dbHandle: Database = db): FundSalePayment[] {
  return dbHandle
    .prepare(
      `SELECT p.movement_id, p.units, m.from_account_id, m.units_delta, m.occurred_on, m.note FROM fund_sale_payments p JOIN movements m ON m.id = p.movement_id
       WHERE p.message_id = ? ORDER BY p.movement_id`
    )
    .all(messageId) as FundSalePayment[];
}

/** Remembers the sale a mail's rows were just written for, whole: `movementIds` carry its cuotas. */
export function recordFundSale(sale: { message_id: string; paid_to: "bank" | "balance"; paid_on: string }, movementIds: readonly number[], dbHandle: Database = db): void {
  const read = dbHandle.prepare(`SELECT id, from_account_id AS goal, amount_minor, ABS(units_delta) AS units FROM movements WHERE id = ? AND from_account_id IS NOT NULL AND units_delta IS NOT NULL`);
  const rows = movementIds.map((id) => {
    const row = read.get(id) as { id: number; goal: number; amount_minor: number; units: number } | undefined;
    if (row == null) throw new Error(`fund sale of mail ${sale.message_id}: movement ${id} takes no cuotas out of a goal`);
    return row;
  });
  const first = requireAt(rows, 0, "the rows of a fund sale");
  if (rows.some((r) => r.goal !== first.goal)) throw new Error(`fund sale of mail ${sale.message_id}: its rows are of several goals`);
  const own = sale.paid_to === "balance" ? first.id : null;
  const units = Math.round(rows.reduce((n, r) => n + r.units, 0) * 1e4) / 1e4;
  dbHandle
    .prepare(`INSERT INTO fund_sales (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'payment')`)
    .run(sale.message_id, own, first.goal, rows.reduce((n, r) => n + r.amount_minor, 0), units, sale.paid_to, sale.paid_on, sale.paid_on);
  if (sale.paid_to === "balance") return;
  for (const r of rows) dbHandle.prepare(`INSERT INTO fund_sale_payments (movement_id, message_id, units) VALUES (?, ?, ?)`).run(r.id, sale.message_id, r.units);
}

/** Gives the sale a row of its own on its day, or moves the one it has, and lets its payments leave from the balance. */
export function splitFundSale(sale: FundSale, balanceAccountId: number, dbHandle: Database = db): void {
  const payments = fundSalePayments(sale.message_id, dbHandle);
  const first = payments[0];
  if (first == null) throw new Error(`fund sale of mail ${sale.message_id}: nothing paid it`);
  for (const p of payments) if (p.from_account_id !== balanceAccountId || p.units_delta != null) restateTransferSource(p.movement_id, { fromAccountId: balanceAccountId, unitsDelta: null }, dbHandle);
  if (sale.sale_movement_id != null) return;
  const id = insertMovement(
    { fromAccountId: sale.goal_account_id, toAccountId: balanceAccountId, amount: fromMinorIn(sale.amount_minor, HOME_CURRENCY), currency: HOME_CURRENCY, occurredOn: sale.sold_on, note: first.note, unitsDelta: sale.units, evidence: APP_EVIDENCE },
    dbHandle
  );
  // Money the person had been told of already.
  movementArrivesAs(id, movementArrival(first.movement_id, dbHandle), dbHandle);
  dbHandle.prepare(`UPDATE fund_sales SET sale_movement_id = ? WHERE message_id = ?`).run(id, sale.message_id);
}

/** The payments carry the cuotas out of the goal again, and the sale has no row of its own. */
export function mergeFundSale(sale: FundSale, dbHandle: Database = db): void {
  if (sale.sale_movement_id != null) deleteMovements([sale.sale_movement_id], dbHandle);
  for (const p of fundSalePayments(sale.message_id, dbHandle)) {
    if (p.from_account_id !== sale.goal_account_id || p.units_delta == null) restateTransferSource(p.movement_id, { fromAccountId: sale.goal_account_id, unitsDelta: p.units }, dbHandle);
  }
}

/** Moves the sale's own row to its day, unless a person moved it off the day the app gave it. */
export function redateFundSale(sale: FundSale, soldOn: string, dbHandle: Database = db): void {
  if (sale.sale_movement_id == null) return;
  const on = dbHandle.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).pluck().get(sale.sale_movement_id) as string;
  if (on === sale.sold_on && on !== soldOn) restateMovementDay(sale.sale_movement_id, soldOn, dbHandle);
}

/** Makes payment `movementId` the one transfer its mail wrote again, and forgets the sale; returns it. Null: no sale is known of it. */
export function joinFundSale(movementId: number, dbHandle: Database = db): FundSale | null {
  const sale = dbHandle.prepare(`SELECT ${COLUMNS.split(", ").map((c) => `s.${c}`).join(", ")} FROM fund_sales s JOIN fund_sale_payments p ON p.message_id = s.message_id WHERE p.movement_id = ?`).get(movementId) as FundSale | undefined;
  if (sale == null) return null;
  mergeFundSale(sale, dbHandle);
  dbHandle.prepare(`DELETE FROM fund_sales WHERE message_id = ?`).run(sale.message_id);
  return sale;
}

/** Drops the sales none of whose rows is left: a person deleted the payment, so the sale's own row goes too and the mail may book it again. */
export function forgetUnpaidFundSales(dbHandle: Database = db): void {
  const gone = dbHandle
    .prepare(
      `SELECT message_id, sale_movement_id FROM fund_sales s
       WHERE IIF(paid_to = 'balance', sale_movement_id IS NULL, NOT EXISTS (SELECT 1 FROM fund_sale_payments p WHERE p.message_id = s.message_id))`
    )
    .all() as { message_id: string; sale_movement_id: number | null }[];
  for (const s of gone) {
    if (s.sale_movement_id != null) deleteMovements([s.sale_movement_id], dbHandle);
    dbHandle.prepare(`DELETE FROM fund_sales WHERE message_id = ?`).run(s.message_id);
  }
}

/** The row a mail's sale stands on: its first payment, or the sale into the balance. Null when none is recorded. */
export function fundSaleRowOfMail(messageId: string, dbHandle: Database = db): number | null {
  const row = dbHandle
    .prepare(`SELECT COALESCE((SELECT MIN(p.movement_id) FROM fund_sale_payments p WHERE p.message_id = s.message_id), s.sale_movement_id) AS id FROM fund_sales s WHERE s.message_id = ?`)
    .get(messageId) as { id: number | null } | undefined;
  return row?.id ?? null;
}

/** Every row of a recorded sale, by the mail it is of. */
export function fundSaleRowMails(dbHandle: Database = db): Map<number, string> {
  const rows = dbHandle
    .prepare(`SELECT movement_id AS id, message_id FROM fund_sale_payments UNION ALL SELECT sale_movement_id, message_id FROM fund_sales WHERE sale_movement_id IS NOT NULL`)
    .all() as { id: number; message_id: string }[];
  return new Map(rows.map((r) => [r.id, r.message_id]));
}
