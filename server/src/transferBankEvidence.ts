/**
 * Whether a bank's own documents hold the checking side of a transfer row, so that the row is the bank's line
 * and not only what a mail or a person says. For the deposits reconciliation (`flowsDepositsReconciliation.ts`).
 *
 * One of:
 *  - the bank's line became the transfer and was kept (`broker_transfer_lines`), the row still carries a bank
 *    document's own evidence, a foreign account's statement lists it, or a mirror conversion took the line's place;
 *  - a cartola on file covers the day the bank filed it, and the ledger's movements over that cartola add up to
 *    the two balances it prints: a row the bank never listed would leave them apart. That is the proof left of a
 *    bank credit an older import made a transfer in place.
 *
 * A row written from a mail that no bank document has confirmed (`bankListedMovements.ts`) is never held.
 */
import { isBankListedRow } from "./bankRowFacts.js";
import { bankListedSql } from "./bankListedMovements.js";
import { sumClpThroughBankPostedDate } from "./checkingCartolaBalances.js";
import { cartolaClosingDay, cartolaOpeningDay, type CartolaMonthPeriod } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { bankPostedOn } from "./movementBankPostings.js";

type PrintedCartola = { opens: string; closes: string; opening: number; closing: number };

/** Reads one database state: make one per payload. */
export function transferBankEvidence(): (movementId: number, checkingAccountId: number) => boolean {
  const cartolas = new Map<number, PrintedCartola[]>();
  const cartolasOf = (accountId: number): PrintedCartola[] => {
    let list = cartolas.get(accountId);
    if (list == null) {
      const rows = db
        .prepare(
          `SELECT period_month, period_from, period_to, saldo_inicial_clp AS opening, saldo_final_clp AS closing FROM checking_cartola_imports
           WHERE account_id = ? AND saldo_inicial_clp IS NOT NULL AND saldo_final_clp IS NOT NULL`
        )
        .all(accountId) as (CartolaMonthPeriod & { opening: number; closing: number })[];
      list = rows.map((r) => ({ opens: cartolaOpeningDay(r), closes: cartolaClosingDay(r), opening: r.opening, closing: r.closing }));
      cartolas.set(accountId, list);
    }
    return list;
  };
  const addsUp = new Map<string, boolean>();
  const cartolaAddsUp = (accountId: number, c: PrintedCartola): boolean => {
    const key = `${accountId}|${c.opens}|${c.closes}`;
    let ok = addsUp.get(key);
    if (ok == null) {
      ok = sumClpThroughBankPostedDate(accountId, c.closes) - sumClpThroughBankPostedDate(accountId, c.opens) === c.closing - c.opening;
      addsUp.set(key, ok);
    }
    return ok;
  };
  const listed = db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND ${bankListedSql("m")}`);
  const line = db.prepare(`SELECT 1 FROM broker_transfer_lines WHERE movement_id = ? AND account_id = ?`);
  const merged = db.prepare(`SELECT 1 FROM movement_mirror_merges WHERE transfer_movement_id = ? AND in_movement_id IS NOT NULL`);
  const statement = db.prepare(
    `SELECT 1 FROM foreign_account_statement_rows r JOIN foreign_account_statements s ON s.id = r.statement_id WHERE r.movement_id = ? AND s.account_id = ?`
  );
  return (movementId, accountId) => {
    if (listed.get(movementId) == null) return false;
    if (isBankListedRow(movementId) || merged.get(movementId) != null || line.get(movementId, accountId) != null || statement.get(movementId, accountId) != null) return true;
    const day = bankPostedOn(movementId, accountId);
    return cartolasOf(accountId).some((c) => c.opens < day && day <= c.closes && cartolaAddsUp(accountId, c));
  };
}
