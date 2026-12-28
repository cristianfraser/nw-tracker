/**
 * What ends the debt of a card whose statements stopped while it owed (migration 605): one payment of all it owed
 * (`card_paid_in_full`, derived by `cardPaidInFull` in `cardDebtKnown.ts`), or a person's word that it was closed on a day
 * (`card_closed_marks`, written by `cardClosedByHand.ts`). Only the rows: what they mean of a day is
 * `cardOwesNothingFrom` (`cardDebtKnown.ts`), the one reader.
 *
 * The payment's row and a mark's `contradicted_on` are there for the change log: they change what is known of days before
 * the payment or the document that made them, which its own row does not trim from the card's cached series. Neither
 * decides anything alone: the reader works both out again from what is on file.
 */
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";

/** The payment that settled what the card owed in `currency`, by its day. */
export type CardPaidInFull = { currency: string; paid_on: string };

export function cardPaidInFullRows(accountId: number): readonly CardPaidInFull[] {
  return dbStateMemo("card_paid_in_full", accountId, () =>
    db.prepare(`SELECT currency, paid_on FROM card_paid_in_full WHERE account_id = ? ORDER BY currency`).all(accountId) as CardPaidInFull[]
  );
}

/** The day a person said the card was closed; null when nobody did. */
export function cardClosedMark(accountId: number): string | null {
  return dbStateMemo("card_closed_mark", accountId, () => {
    const day = db.prepare(`SELECT closed_on FROM card_closed_marks WHERE account_id = ?`).pluck().get(accountId) as string | undefined;
    return day ?? null;
  });
}
