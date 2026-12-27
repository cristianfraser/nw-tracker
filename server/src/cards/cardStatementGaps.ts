/**
 * Billing months of a card whose statement never came, per currency (`card_statement_gaps`): the card's twin of
 * `bankHistoryGaps.ts`. Missing history is expected (a new installation has the statements its mail kept), so the
 * statements after a hole are imported and the hole is recorded here.
 *
 * **The printed periods decide, never the calendar.** Two statements of one currency follow each other when the later
 * one's period starts by the day after the earlier one's ends (Santander repeats the closing day, the other issuers
 * print the next). A later start leaves days no statement answers for, and the billing months between the two are the
 * missing ones; days with no billing month between them are an issuer moving its cycle.
 *
 * **A month the neighbours prove had no bill is no gap** ({@link provenNoBill}). Equal balances that are not zero prove
 * nothing: a card with one subscription prints the same figure every month.
 *
 * **What the card owes inside a gap is not known** (`cardOwedUnknownOn`, `cardReplacements.ts`): its charges and
 * payments are on no document, and the balance walked from the last statement would be drawn as a fact. It is known
 * again at `known_from`, the first day a figure of a later document states it.
 *
 * **Gaps are derived, never edited** (`settleCardStatementGaps`, `cardStatementGapsSettle.ts`): the statements on file decide them, whatever
 * order they arrived in, inside the write that changed them.
 */
import { addCalendarMonths } from "nw-tracker-contracts";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";

export type CardStatementGap = {
  currency: string;
  /** The day after the statement before the gap closed, through the day before the one after it starts. */
  from_day: string;
  to_day: string;
  first_missing_month: string;
  last_missing_month: string;
  /** The first day what the card owes is known again; `from_day` when the gap leaves it known. */
  known_from: string;
};

/** What one statement states, as the gaps read it. An amount it does not print is null. */
export type GapStatement = {
  currency: string;
  billing_month: string;
  /** Null when the statement prints no period that reads: it answers for its month and bounds no gap. */
  period: { from: string; to: string } | null;
  /** What it closes with, and the previous balance and payment it prints. */
  closing: number | null;
  previous: number | null;
  previous_paid: number | null;
};

/** What the gaps of one card need to know besides its statements. */
export type GapContext = {
  /** The billing months of every other currency's statements. */
  otherCurrencyMonths: ReadonlySet<string>;
  /** When the debt is known again after a gap whose next statement bills `nextMonth`. */
  knownFrom: (gap: Omit<CardStatementGap, "known_from">, nextMonth: string) => string;
};

/**
 * Whether the statements on either side prove nothing was billed between them: the earlier closed at zero, the later
 * prints a previous balance of zero with nothing paid, and the hole is one month (whose bill is that previous
 * balance) or every month of it has another currency's statement — the card was billed, and an issuer sends none
 * for a currency with no activity.
 */
function provenNoBill(before: GapStatement, after: GapStatement, missing: readonly string[], ctx: GapContext, frame: string): boolean {
  if (before.closing !== 0 || after.previous !== 0 || (after.previous_paid ?? 0) !== 0) return false;
  return missing.length === 1 || (before.currency !== frame && missing.every((m) => ctx.otherCurrencyMonths.has(m)));
}

/** The gaps of one card's statements in one currency, oldest first. Pure; `frame` is the card's billing currency. */
export function cardStatementGapsOf(statements: readonly GapStatement[], frame: string, ctx: GapContext): CardStatementGap[] {
  const onFile = new Set(statements.map((s) => s.billing_month));
  const dated = statements
    .flatMap((s) => (s.period == null ? [] : [{ ...s, period: s.period }]))
    .sort((a, b) => a.period.to.localeCompare(b.period.to) || a.period.from.localeCompare(b.period.from));
  const out: CardStatementGap[] = [];
  let before = dated[0];
  for (const after of dated.slice(1)) {
    const previous = before!;
    before = after;
    const from_day = addDaysIso(previous.period.to, 1);
    if (after.period.from <= from_day) continue;
    const missing: string[] = [];
    for (let m = addCalendarMonths(previous.billing_month, 1); m < after.billing_month; m = addCalendarMonths(m, 1)) {
      if (!onFile.has(m)) missing.push(m);
    }
    if (missing.length === 0 || provenNoBill(previous, after, missing, ctx, frame)) continue;
    const gap = {
      currency: previous.currency,
      from_day,
      to_day: addDaysIso(after.period.from, -1),
      first_missing_month: missing[0]!,
      last_missing_month: missing.at(-1)!,
    };
    out.push({ ...gap, known_from: ctx.knownFrom(gap, after.billing_month) });
  }
  return out;
}

/** The card's gaps on file, by currency and day. */
export function cardStatementGaps(accountId: number): readonly CardStatementGap[] {
  return dbStateMemo("card_statement_gaps", accountId, () =>
    db
      .prepare(
        `SELECT currency, from_day, to_day, first_missing_month, last_missing_month, known_from
         FROM card_statement_gaps WHERE account_id = ? ORDER BY from_day, currency`
      )
      .all(accountId) as CardStatementGap[]
  );
}

/** The gap that leaves what the card owes on `ymd` unknown: the day is in it, or after it while no later document states the debt. */
export function cardGapOwedUnknownOn(accountId: number, ymd: string): CardStatementGap | null {
  return cardStatementGaps(accountId).find((g) => g.from_day <= ymd && ymd < g.known_from) ?? null;
}

/** The days the charts of these cards hatch, as spans that do not touch: each gap, to the eve of the day the debt is known again. */
export function cardStatementGapSpans(accountIds: readonly number[]): StatementGapSpanDto[] {
  const spans = accountIds
    .flatMap((id) => cardStatementGaps(id))
    .map((g) => {
      const unknownThrough = addDaysIso(g.known_from, -1);
      return { from: g.from_day, to: unknownThrough > g.to_day ? unknownThrough : g.to_day };
    })
    .sort((a, b) => a.from.localeCompare(b.from));
  const out: StatementGapSpanDto[] = [];
  for (const s of spans) {
    const last = out.at(-1);
    if (last == null || s.from > addDaysIso(last.to, 1)) out.push(s);
    else if (s.to > last.to) last.to = s.to;
  }
  return out;
}

/** «2020-02», or «2020-02 to 2020-05». */
export function missingMonthsText(g: { first_missing_month: string; last_missing_month: string }): string {
  return g.first_missing_month === g.last_missing_month ? g.first_missing_month : `${g.first_missing_month} to ${g.last_missing_month}`;
}
