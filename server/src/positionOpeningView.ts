/**
 * What the position's own page and its table row show of its opening holding
 * (`positionOpeningHoldings.ts`): the «history before <day> missing» mark and what the person
 * entered. Read from the stored row only; a position with no row has neither, so its payloads carry
 * nothing of this. A bank account or a card has the mark from `accountEarlyHistory.ts`.
 */
import type { PositionOpeningHoldingDto } from "nw-tracker-contracts/dto/accounts";
import { accountEarlyHistory } from "./accountEarlyHistory.js";
import { cashBalanceMissingBeforeDay } from "./cashOpeningView.js";
import { fintualNamedGoalHistoryMissingBefore } from "./fintualNamedGoals.js";
import { openingEntryCostKnown, positionOpeningCurrency, positionOpeningEvidence, positionOpeningHolding, uncountedEntrySplitDay, type PositionOpeningHolding } from "./positionOpeningHoldings.js";

/** The first day a document speaks of the position: its first purchase on file, or an earlier dividend or sale. */
function firstDocumentDay(row: PositionOpeningHolding): string | null {
  const days = positionOpeningEvidence(row.id).map((e) => e.day);
  if (row.known_from_day != null) days.push(row.known_from_day);
  return days.length === 0 ? null : days.reduce((a, b) => (a < b ? a : b));
}

export function positionOpeningHoldingDto(accountId: number): PositionOpeningHoldingDto | null {
  const row = positionOpeningHolding(accountId);
  if (row == null) return null;
  return {
    first_document_day: firstDocumentDay(row),
    known_from_day: row.known_from_day,
    missing: row.closed_at == null,
    basis: row.basis,
    units: row.units,
    currency: positionOpeningCurrency(accountId),
    cost_known: row.movement_id != null && openingEntryCostKnown(row.movement_id),
    by_hand:
      row.manual_units == null
        ? null
        : {
            units: row.manual_units,
            acquired_on: row.manual_acquired_on,
            uncounted_split_day: uncountedEntrySplitDay(row),
            cost: row.manual_cost != null && row.manual_cost_currency != null ? { value: row.manual_cost, currency: row.manual_cost_currency } : null,
          },
  };
}

/** The day an account's «history before … missing» mark names; null while nothing is missing. */
export function historyMissingBeforeDay(accountId: number): string | null {
  return ownRecordMissingBeforeDay(accountId) ?? accountEarlyHistory(accountId)?.before_day ?? null;
}

/** The mark of an account whose own records state it: a position, a broker's cash or a Fintual goal. */
export function ownRecordMissingBeforeDay(accountId: number): string | null {
  const row = positionOpeningHolding(accountId);
  if (row != null) return row.closed_at != null ? null : firstDocumentDay(row);
  // A broker cash account that spent money no document brought in (`cashOpeningBalances.ts`).
  const cash = cashBalanceMissingBeforeDay(accountId);
  if (cash != null) return cash;
  // A Fintual goal a mail created has the same mark (`fintualNamedGoals.ts`).
  return fintualNamedGoalHistoryMissingBefore(accountId);
}
