import { ccIssuerSlugForMasterAccount } from "./ccIssuerForAccount.js";
import { ccIssuerBySlug } from "./ccIssuers.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";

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
 * (docs/card-statement-streams-plan.md §A).
 */
export function statementSlotsByBillingMonth(accountId: number): Map<string, CcStatementSlotByCurrency> {
  const byMonth = new Map<string, CcStatementSlotByCurrency>();
  for (const st of listCcStatementsForAccount(accountId)) {
    const bm = st.billing_month;
    if (!bm) continue;
    let slot = byMonth.get(bm);
    if (!slot) {
      slot = new Map();
      byMonth.set(bm, slot);
    }
    assignStatementToSlot(slot, st, st.currency);
  }
  return byMonth;
}
