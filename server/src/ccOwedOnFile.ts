/**
 * What the anchors and the dated evidence on file say a card owes, whether or not they answer for the day. The owed walk
 * every figure reads is `ccOwedWalk.ts`; this half asks nothing about unknown debt, so what decides that
 * (`cards/cardDebtKnown.ts`) can read it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import {
  addToCcOwed,
  emptyCcOwed,
  normalizedInstallmentPurchaseEvents,
  normalizedPostCloseLines,
  postCloseNativeAdjustment,
  sumCcOwed,
  type CcOwedNative,
} from "./ccBillingBalances.js";
import { assertCardFrameIsHome, cardBillingCurrency } from "./cards/cardCurrencies.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { lastOnOrBefore } from "./datedRows.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { isHomeCurrency } from "./displayUnits.js";
import { assertValuationCurrency } from "./valuationValue.js";

/** Owed per currency on a date, with the anchor the walk started from. */
export type CcOwedByCurrencyMark = { owed: CcOwedNative; as_of_date: string };

// Every anchor of a card. The frame needs no rank here: `emptyCcOwed` already holds its key first.
const stmtNativeAnchors = db.prepare(
  `SELECT as_of_date, currency, amount FROM cc_owed_anchors WHERE account_id = ?
   ORDER BY as_of_date, CASE WHEN currency = 'clp' THEN 1 WHEN currency = 'usd' THEN 2 ELSE 3 END, currency`
);
// Kept: the peso `valuations` rows are the card's value cache (one peso row per anchor date).
const stmtClpAnchorBefore = db.prepare(
  `SELECT as_of_date, value AS value_clp, currency FROM valuations
   WHERE account_id = ? AND as_of_date < ?
   ORDER BY as_of_date DESC LIMIT 1`
);
const stmtClpAnchorOnOrBefore = db.prepare(
  `SELECT as_of_date, value AS value_clp, currency FROM valuations
   WHERE account_id = ? AND as_of_date <= ?
   ORDER BY as_of_date DESC LIMIT 1`
);

/** One anchor date of a card with what it states per currency. */
type AnchorDay = { date: string; rows: readonly { currency: string; amount: number }[] };

/**
 * A card's per-currency anchors, ascending by date: read once per database state (a build walks
 * every card on every day), dropped by any write or a logged write of another connection.
 */
function nativeAnchorDays(accountId: number): readonly AnchorDay[] {
  return dbStateMemo("cc_owed_anchor_days", accountId, () => {
    const out: { date: string; rows: { currency: string; amount: number }[] }[] = [];
    for (const r of stmtNativeAnchors.all(accountId) as { as_of_date: string; currency: string; amount: number }[]) {
      let last = out.at(-1);
      if (last?.date !== r.as_of_date) {
        last = { date: r.as_of_date, rows: [] };
        out.push(last);
      }
      last.rows.push({ currency: r.currency, amount: r.amount });
    }
    return out;
  });
}

/** Whether the card has per-currency anchors (the anchor writer has run for it). */
export function ccHasNativeOwedAnchors(accountId: number): boolean {
  return nativeAnchorDays(accountId).length > 0;
}

function nativeAnchorOwed(frame: string, anchor: AnchorDay): CcOwedNative {
  const out = emptyCcOwed(frame);
  for (const r of anchor.rows) addToCcOwed(out, r.currency, r.amount);
  return out;
}

/**
 * A card with no per-currency anchors walks its peso `valuations` rows as anchors of its peso
 * sub-balance. That holds only for a card whose billing frame is pesos: for any other a peso
 * valuation is its value, not a sub-balance it owes, so this throws naming the card.
 */
export function assertPesoValuationAnchors(accountId: number, where: string): void {
  assertCardFrameIsHome(accountId, `${where} (its peso valuations read as anchors: it has no per-currency anchor)`);
}

/** `ccOwedByCurrencyAtYmd` by what is on file, whether or not it answers for the day: only to tell whether that matters. */
export function ccOwedOnFileAtYmd(accountId: number, asOfYmd: string, opts?: { strictlyBefore?: boolean }): CcOwedByCurrencyMark | null {
  const strict = opts?.strictlyBefore ?? asOfYmd >= chileCalendarTodayYmd();
  const frame = cardBillingCurrency(accountId);
  const anchorDays = nativeAnchorDays(accountId);
  if (anchorDays.length > 0) {
    const anchor = lastOnOrBefore(anchorDays, asOfYmd, { strictlyBefore: strict });
    if (!anchor) return ccOwedFromOpening(accountId, frame, asOfYmd);
    const d = anchor.date;
    const adj = postCloseNativeAdjustment(accountId, d, asOfYmd, { includeInstallmentPurchases: true });
    return { owed: sumCcOwed(frame, nativeAnchorOwed(frame, anchor), adj), as_of_date: d };
  }
  const row = (strict ? stmtClpAnchorBefore : stmtClpAnchorOnOrBefore).get(accountId, asOfYmd) as
    | { as_of_date: string; value_clp: number; currency: string }
    | undefined;
  if (!row) return ccOwedFromOpening(accountId, frame, asOfYmd);
  assertPesoValuationAnchors(accountId, "ccOwedByCurrencyAtYmd");
  assertValuationCurrency(row.currency, frame, "ccOwedByCurrencyAtYmd");
  if (!Number.isFinite(row.value_clp)) return null;
  const adj = postCloseNativeAdjustment(accountId, row.as_of_date, asOfYmd, {
    includeInstallmentPurchases: true,
  });
  return { owed: sumCcOwed(frame, { [frame]: row.value_clp }, adj), as_of_date: row.as_of_date };
}

/**
 * The eve of a card's opening: the day before its first dated evidence (a statement line or a cuota
 * plan's purchase, the walk's own entries), where the walk starts from an implicit zero anchor.
 * Null for a card with nothing on file.
 */
export function cardOpeningEve(accountId: number): string | null {
  let first: string | null = null;
  for (const e of [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)]) {
    if (e.amount != null && (first == null || e.iso < first)) first = e.iso;
  }
  return first == null ? null : addDaysIso(first, -1);
}

/** {@link ccOwedOnFileAtYmd} with no anchor on file before the date: the walk from zero on the card's opening eve. */
function ccOwedFromOpening(accountId: number, frame: string, asOfYmd: string): CcOwedByCurrencyMark | null {
  if (isHomeCurrency(frame)) return null;
  const eve = cardOpeningEve(accountId);
  if (eve == null || asOfYmd <= eve) return null;
  return { owed: postCloseNativeAdjustment(accountId, eve, asOfYmd, { includeInstallmentPurchases: true }), as_of_date: eve };
}
