/**
 * Whether a bank's own documents hold the checking side of a transfer row, so that the row is the bank's line
 * and not only what a mail or a person says. For the deposits reconciliation (`flowsDepositsReconciliation.ts`).
 *
 * One of:
 *  - the bank's line became the transfer and was kept (`broker_transfer_lines`), a bank document confirmed the row
 *    a mail had written, the row still carries a bank
 *    document's own evidence, a foreign account's statement lists it, or a mirror conversion took the place of a
 *    line a bank listed (`in_listed_on`: a credit typed by hand has none);
 *  - a cartola on file covers the day the bank filed it, and the ledger's movements over that cartola add up to
 *    the two balances it prints: a row the bank never listed would leave them apart. That is the proof left of a
 *    bank credit an older import made a transfer in place. It proves the sum and not the row, so it does not hold
 *    beside a row of the same pesos the other way that no bank document shows either: the two cancel out.
 *
 * A row written from a mail that no bank document has confirmed (`bankListedMovements.ts`) is never held.
 */
import { bankListedSql } from "./bankListedMovements.js";
import { sumClpThroughBankPostedDate } from "./checkingCartolaBalances.js";
import { cartolaClosingDay, cartolaOpeningDay, type CartolaMonthPeriod } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { MOVEMENT_AMOUNT_COLUMNS_SQL } from "./movementAmounts.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL, bankPostedOn } from "./movementBankPostings.js";
import { signedClpDeltaForAccountMovement, type MovementClpDeltaRow } from "./movementTransfer.js";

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
  const kept = db.prepare(
    `SELECT 1 FROM broker_transfer_lines WHERE movement_id = @id AND account_id = @account
     UNION ALL SELECT 1 FROM transfer_notice_movements WHERE movement_id = @id AND account_id = @account AND confirmed_on IS NOT NULL
     UNION ALL SELECT 1 FROM fintual_synthetic_retiro_transfers WHERE movement_id = @id AND confirmed_on IS NOT NULL
     UNION ALL SELECT 1 FROM santander_synthetic_cc_payment_transfers WHERE movement_id = @id AND confirmed_on IS NOT NULL
     UNION ALL SELECT 1 FROM foreign_account_statement_rows r JOIN foreign_account_statements s ON s.id = r.statement_id WHERE r.movement_id = @id AND s.account_id = @account
     UNION ALL SELECT 1 FROM movement_mirror_merges g JOIN movements m ON m.id = g.transfer_movement_id
       WHERE m.id = @id AND ((m.to_account_id = @account AND g.in_listed_on IS NOT NULL) OR (m.from_account_id = @account AND g.out_listed_on IS NOT NULL))
     UNION ALL SELECT 1 FROM flow_evidence e JOIN movements m ON m.id = e.source_row_id
       WHERE e.source_table = 'movements' AND m.id = @id AND e.source_kind IN ('cartola', 'daily_listing')
         AND @account = COALESCE(m.account_id, IIF(e.stated_amount_minor < 0, m.from_account_id, m.to_account_id))`
  );
  /** Whether a bank document's own record of the row is on file. */
  const shownByItself = (id: number, account: number): boolean => kept.get({ id, account }) != null;
  const near = db.prepare(
    `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, m.flow_kind
     FROM movements m ${BANK_POSTING_JOIN_SQL}
     WHERE ? IN (m.account_id, m.from_account_id, m.to_account_id) AND ${BANK_POSTED_ON_SQL} > ? AND ${BANK_POSTED_ON_SQL} <= ? AND ${bankListedSql("m")}`
  );
  /** Whether another row no bank document shows moves the same pesos the other way in the cartola: the sum would not miss the two. */
  const cancelledOut = (movementId: number, accountId: number, c: PrintedCartola): boolean => {
    const rows = (near.all(accountId, accountId, c.opens, c.closes) as (MovementClpDeltaRow & { id: number })[]).map((r) => ({ id: r.id, pesos: signedClpDeltaForAccountMovement(r, accountId) }));
    const own = rows.find((r) => r.id === movementId);
    if (own == null) throw new Error(`transfer ${movementId}: not among the rows of its cartola on account ${accountId}`);
    return rows.some((r) => r.pesos === -own.pesos && !shownByItself(r.id, accountId));
  };
  return (movementId, accountId) => {
    if (listed.get(movementId) == null) return false;
    if (shownByItself(movementId, accountId)) return true;
    const day = bankPostedOn(movementId, accountId);
    return cartolasOf(accountId).some((c) => c.opens < day && day <= c.closes && cartolaAddsUp(accountId, c) && !cancelledOut(movementId, accountId, c));
  };
}
