import { ccIssuerSlugForMasterAccount } from "./ccIssuerForAccount.js";
import { ccIssuerBySlug } from "./ccIssuers.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import { billingMonthForManualLedgerPurchase, pdfClosedBillingMonthsForAccount } from "./cards/facturacion.js";
import { isStaleOpenBucket } from "./cards/facturacionByStatementDate.js";

/** A billing month's statements, by lowercase currency code. */
export type CcStatementSlotByCurrency = Map<string, CcStatementRow>;

function assignStatementToSlot(slot: CcStatementSlotByCurrency, st: CcStatementRow, currency: string): void {
  const current = slot.get(currency);
  if (!current) {
    slot.set(currency, st);
    return;
  }
  const curPdf = isStatementSourceKind(current.source_kind);
  const nextPdf = isStatementSourceKind(st.source_kind);
  if (curPdf && !nextPdf) return;
  slot.set(currency, st);
}

/**
 * The statement a facturación row is dated and keyed by: the issuer's primary currency's, else
 * whichever other statement the slot holds (a month only a secondary currency's statement closed).
 */
export function primaryStatementOfSlot(accountId: number, slot: CcStatementSlotByCurrency): CcStatementRow | null {
  const primary = ccIssuerBySlug(ccIssuerSlugForMasterAccount(accountId))!.statement_currencies.primary;
  return slot.get(primary) ?? slot.values().next().value ?? null;
}

/**
 * A billing month's statements by stream: one statement per currency (a statement over a listing of
 * the same currency, else the latest), the open buckets of a month (one per card currency,
 * `openWebPasteSourcePdf`) each in its own stream like any statement
 * (docs/history/card-statement-streams-plan.md §A).
 *
 * An open bucket stands for its month only while that month is not closed by statement: the open
 * month, the next cycle, a provisionally closed month. A bucket of a statement-closed month
 * (`pdfClosedBillingMonthsForAccount`) is stale (`isStaleOpenBucket`): its lines belong to the open
 * month, read there once, and it is no slot of its own month. The same rule for every stream: the
 * primary's bucket of a closed month was already outranked by its statement (or, in a month closed
 * by a secondary statement alone, stood in as the slot while its lines also counted in the open
 * month); a secondary bucket of a month that closed without its statement — proven not coming —
 * now reads «no statement» there until a card write settles it (`settleBucketsOfStatementsNotComing`).
 */
export function statementSlotsByBillingMonth(accountId: number): Map<string, CcStatementSlotByCurrency> {
  const byMonth = new Map<string, CcStatementSlotByCurrency>();
  const openBillingMonth = billingMonthForManualLedgerPurchase(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  for (const st of listCcStatementsForAccount(accountId)) {
    const bm = st.billing_month;
    if (!bm) continue;
    if (isStaleOpenBucket(st, openBillingMonth, pdfClosed)) continue;
    let slot = byMonth.get(bm);
    if (!slot) {
      slot = new Map();
      byMonth.set(bm, slot);
    }
    assignStatementToSlot(slot, st, st.currency);
  }
  return byMonth;
}
