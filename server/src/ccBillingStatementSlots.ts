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
 * A billing month's statements by currency. The open buckets of a month (one per card currency,
 * `openWebPasteSourcePdf`) stand in the slot as ONE statement, the primary currency's: the
 * open-month sums read every bucket's lines by their shared statement date, as they did when one
 * primary bucket held every currency, so another currency's bucket takes no slot of its own
 * (docs/card-statement-streams-plan.md S1; the per-stream open month is S2).
 */
export function statementSlotsByBillingMonth(accountId: number): Map<string, CcStatementSlotByCurrency> {
  const byMonth = new Map<string, CcStatementSlotByCurrency>();
  const primary = ccIssuerBySlug(ccIssuerSlugForMasterAccount(accountId))!.statement_currencies.primary;
  for (const st of listCcStatementsForAccount(accountId)) {
    const bm = st.billing_month;
    if (!bm) continue;
    if (st.source_kind === "listing_open" && st.currency !== primary) continue;
    let slot = byMonth.get(bm);
    if (!slot) {
      slot = new Map();
      byMonth.set(bm, slot);
    }
    assignStatementToSlot(slot, st, st.currency);
  }
  return byMonth;
}
