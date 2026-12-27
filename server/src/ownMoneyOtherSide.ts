/**
 * What is on file of the other side of a move of the owner's own money: the days each account's documents answer for,
 * and whether a day they do not is in a history gap the app states. One reading for the counts of a document replay
 * (`ownMoneyPairing.ts`) and for the early history the app marks (`accountEarlyHistorySettle.ts`). Moves are in pesos.
 */
import { addDaysIso, daysBetweenIso, LATE_DOCUMENT_RECENT_DAYS } from "nw-tracker-contracts";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { bankDocumentsCover, bankDocumentsFirstDay, bankDocumentsSettledThrough } from "./bankDataCoverage.js";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { cardStatementGaps } from "./cards/cardStatementGaps.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { historyMissingBeforeDay } from "./positionOpeningView.js";

export type OtherSideCounts = {
  /** The app holds no account it could be on. */
  other_account_not_held: number;
  /** An account it may be on has a history gap the app states over those days, or before its first document. */
  other_side_history_missing: number;
  /**
   * A card payment that names no card, on days a card on file has statements for and they do not list it, and another
   * card's documents do not cover: it may have paid that one, or a card the app does not hold.
   */
  maybe_a_card_not_held: number;
  /** No document of an account it may be on answers for those days, and nothing says which account it is. */
  other_side_not_covered: number;
  /** The document that would list it has not arrived yet. */
  other_side_not_stated_yet: number;
  /** Every account it may be on has its documents for those days: nothing is left to wait for. */
  both_sides_on_file: number;
};

/** The days one account's documents answer for: whether they cover a span, and the first and last day any of them states. */
export type DaysOnFile = { cover: (from: string, to: string) => boolean; first: string | null; last: string | null };

/** A card's days in `currency`: a statement of another currency lists none of its payments. */
export function cardDaysOnFile(cardId: number, currency: string): DaysOnFile {
  const spans = (
    db
      .prepare(`SELECT DISTINCT period_from, period_to FROM cc_statements WHERE account_id = ? AND currency = ? AND period_from IS NOT NULL AND period_to IS NOT NULL`)
      .all(cardId, currency) as { period_from: string; period_to: string }[]
  )
    .map((p) => ({ first: normalizeTransactionDateIso(p.period_from), last: normalizeTransactionDateIso(p.period_to) }))
    // A printed day that does not read answers for no day.
    .filter((s): s is { first: string; last: string } => s.first != null && s.last != null)
    .sort((a, b) => a.first.localeCompare(b.first));
  return {
    cover: (from, to) => {
      let unknownFrom = from;
      for (const s of spans) {
        if (s.first > unknownFrom) break;
        if (s.last >= unknownFrom) unknownFrom = addDaysIso(s.last, 1);
      }
      return unknownFrom > to;
    },
    first: spans[0]?.first ?? null,
    last: spans.reduce<string | null>((max, s) => (max == null || s.last > max ? s.last : max), null),
  };
}

function daysOnFile(accountId: number): DaysOnFile {
  const kind = accountKindSlugForAccountId(accountId) ?? "";
  if (CARTOLA_CHECKING_KIND_SLUGS.has(kind)) {
    return { cover: (from, to) => bankDocumentsCover(accountId, from, to), first: bankDocumentsFirstDay(accountId), last: bankDocumentsSettledThrough(accountId) };
  }
  if (kind === "credit_card") return cardDaysOnFile(accountId, HOME_CURRENCY); // convention-ok: the moves are pesos
  // No document of any other account says which days it answers for: known from its first movement on.
  const first = db.prepare(`SELECT MIN(occurred_on) FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).pluck().get(accountId) as string | null;
  return { cover: (from) => first != null && first <= from, first, last: null };
}

/** {@link daysOnFile}, each account read once. */
export function daysOnFileReader(): (accountId: number) => DaysOnFile {
  const known = new Map<number, DaysOnFile>();
  return (id) => {
    const days = known.get(id) ?? daysOnFile(id);
    known.set(id, days);
    return days;
  };
}

/** Whether a stretch of missing statements between two on file touches `from`–`to`. */
export function inStatementGap(accountId: number, from: string, to: string): boolean {
  return (
    openBankHistoryGaps(accountId).some((g) => g.from_day <= to && g.to_day >= from) ||
    cardStatementGaps(accountId).some((g) => g.currency === HOME_CURRENCY && g.from_day <= to && g.to_day >= from) // convention-ok: the moves are pesos
  );
}

/** Whether the app says the account's history is missing on a day of `from`–`to`. */
function historyStatedMissing(accountId: number, from: string, to: string): boolean {
  const before = historyMissingBeforeDay(accountId);
  return (before != null && from < before) || inStatementGap(accountId, from, to);
}

/** Whether a move of `family` that may be on `others`, of which `open` lack the documents of its days, may have paid a card the app does not hold. */
export function mayHavePaidCardNotHeld(family: string, others: readonly number[], open: readonly number[]): boolean {
  return family === "card_payments" && open.length > 0 && open.length < others.length;
}

/**
 * What is on file of the other side of a move of `from`–`to` that may be on any of `others`. An account whose
 * documents stopped long before is not where it went, unless every one's did.
 */
export function otherSideState(family: string, others: readonly number[], from: string, to: string, onFile: (accountId: number) => DaysOnFile): keyof OtherSideCounts {
  if (others.length === 0) return "other_account_not_held";
  if (others.some((id) => !onFile(id).cover(from, to) && historyStatedMissing(id, from, to))) return "other_side_history_missing";
  const states = others.map((id) => {
    const { cover, last } = onFile(id);
    if (cover(from, to)) return "covered";
    if (last == null || to <= last || !(from > last || cover(from, last))) return "missing";
    return daysBetweenIso(last, from) > LATE_DOCUMENT_RECENT_DAYS ? "stopped" : "later";
  });
  const reaching = states.filter((s) => s !== "stopped");
  if (reaching.length === 0 || reaching.includes("missing")) {
    return mayHavePaidCardNotHeld(family, others, others.filter((_, i) => states[i] !== "covered")) ? "maybe_a_card_not_held" : "other_side_not_covered";
  }
  return reaching.includes("later") ? "other_side_not_stated_yet" : "both_sides_on_file";
}
