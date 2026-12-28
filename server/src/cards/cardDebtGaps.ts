/**
 * The days a total leaves out the debt of a card because it is not known: a stretch with statements missing
 * (`cardStatementGaps.ts`), or the time after the last bill of a card whose debt is not known since (`cardDebtKnown.ts`).
 * The total is then higher by a debt nobody can state, so every surface that sums or nets a card marks those days: the
 * charts hatch them (`card_debt_gaps`), the month and year rows say so (`card_debt`), and no all-time high falls on one.
 */
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { linkedCreditCardMasterIds } from "../linkedCreditCards.js";
import { nodeNetsLinkedCards } from "../nodeValue.js";
import { cardDebtUnknownSince, cardOwesNothingFrom } from "./cardDebtKnown.js";
import { cardStatementGaps, mergedSpans } from "./cardStatementGaps.js";

/** The days the debt of one of `cardIds` is not known, whole or in one currency, through today; spans do not touch. */
export function cardDebtGapSpans(cardIds: readonly number[]): StatementGapSpanDto[] {
  return mergedSpans(
    cardIds.flatMap((id) => {
      const since = cardDebtUnknownSince(id);
      const nothingFrom = cardOwesNothingFrom(id)?.on;
      return [
        ...cardStatementGaps(id)
          .filter((g) => g.known_from > g.from_day)
          .map((g) => ({ from: g.from_day, to: addDaysIso(nothingFrom != null && nothingFrom < g.known_from ? nothingFrom : g.known_from, -1) }))
          .filter((s) => s.from <= s.to),
        ...(since != null ? [since] : []),
      ];
    })
  );
}

/** The cards a group's figures count: those among its members, and those its cash is net of. */
export function cardsCountedInGroup(groupSlug: string, memberIds: readonly number[]): number[] {
  const masters = new Set(listCreditCardMasterAccountIds());
  const netted = groupSlug === "net_worth" || nodeNetsLinkedCards(groupSlug) ? linkedCreditCardMasterIds() : [];
  return [...new Set([...memberIds.filter((id) => masters.has(id)), ...netted])];
}

/** The payload field of a chart that counts `cardIds`; empty when the debt of each is known on every day. */
export function cardDebtGapsField(cardIds: readonly number[]): { card_debt_gaps?: StatementGapSpanDto[] } {
  const spans = cardDebtGapSpans(cardIds);
  return spans.length > 0 ? { card_debt_gaps: spans } : {};
}

export const inSpans = (spans: readonly StatementGapSpanDto[], day: string): boolean => spans.some((s) => s.from <= day && day <= s.to);

/**
 * Month (or, with `yearly`, year) rows with the closes that lack a card's debt marked. `monthly` are the rows the yearly
 * ones were rolled up from: a year whose last month has no row (a card's own rows skip the months it has no value) would
 * show its last known month as the year's close, so that close is `unknown`; any other is what the rest closed at.
 */
export function withCardDebtMarks<T extends { as_of_date: string; card_debt?: "unknown" | "partial" }>(
  rows: readonly T[],
  cardIds: readonly number[],
  yearly?: { monthly: readonly { as_of_date: string }[] }
): T[] {
  const spans = cardDebtGapSpans(cardIds);
  if (spans.length === 0) return [...rows];
  const today = chileCalendarTodayYmd();
  return rows.map((row) => {
    const day = row.as_of_date > today ? today : row.as_of_date;
    if (!inSpans(spans, day)) return row;
    const closed = yearly == null || yearly.monthly.some((m) => m.as_of_date.slice(0, 7) === day.slice(0, 7));
    return { ...row, card_debt: closed ? ("partial" as const) : ("unknown" as const) };
  });
}
