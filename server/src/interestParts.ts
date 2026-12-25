/**
 * Which part of a savings account's yearly credit a movement is (`movement_interest_parts`): the
 * bank's interest, which is income (DJ 1890), or the inflation adjustment of the balance, which is
 * not. Every writer of such a credit marks it as it writes it; the credits from before the table were
 * marked once, by migration 511.
 */
import { SAVINGS_EARNINGS_FLOW_KIND } from "./cashAccountInterest.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { insertMovement } from "./movementWrites.js";

/** The kind of account whose bank credits interest and the inflation adjustment apart. */
export const HOUSING_SAVINGS_KIND = "cuenta_ahorro_vivienda";

const INTEREST_PARTS = ["interest", "inflation_adjustment"] as const;
export type InterestPart = (typeof INTEREST_PARTS)[number];

/** The part a hand-entered movement names, or null when it names none. */
export function interestPartOfInput(value: unknown): InterestPart | null {
  if (value === undefined || value === null) return null;
  const part = INTEREST_PARTS.find((p) => p === value);
  if (!part) throw new InputError(`interest_part must be one of ${INTEREST_PARTS.join(", ")}`);
  return part;
}

/** Writes the credit with its mark. */
export function insertSavingsCredit(row: { accountId: number; amount: number; currency: string; occurredOn: string; note: string | null }, part: InterestPart): number {
  if (row.amount <= 0) throw new InputError("a savings account's interest and inflation adjustment are credits: the amount must be positive");
  return db.transaction(() => {
    const id = insertMovement({ ...row, flowKind: SAVINGS_EARNINGS_FLOW_KIND });
    db.prepare(`INSERT INTO movement_interest_parts (movement_id, part) VALUES (?, ?)`).run(id, part);
    return id;
  })();
}
