/**
 * Whether a card line is an additional cardholder's, and which plastics are one's.
 *
 * Two sources: the ones a person declares (`cc-cards.json`), and the ones the documents proved
 * (`additional_card_plastics`): the bank's listing says «additional» on a purchase without naming
 * its plastic, and the statement that bills it prints the plastic without saying whose it is.
 * Matched one to one, the two together say both (`additionalCardPlastics.ts`).
 */
import { ccCardRegistry } from "./ccCardRegistry.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";

/** What a line stores as its origin plastic when the bank says it is an additional card's and nothing on file says which. */
export const UNNAMED_ADDITIONAL_CARD = "additional";

/** Every plastic known to be an additional cardholder's. One with statements of its own is the holder's, whatever was learned. */
export function additionalCardLast4s(): readonly string[] {
  return dbStateMemo("additional_card_last4s", 0, () => {
    const learned = db
      .prepare(`SELECT last4 FROM additional_card_plastics WHERE last4 NOT IN (SELECT card_last4 FROM cc_statements WHERE card_last4 IS NOT NULL) ORDER BY last4`)
      .all() as { last4: string }[];
    return [...new Set([...ccCardRegistry().additional_card_last4s, ...learned.map((r) => r.last4)])];
  });
}

/**
 * Additional-cardholder purchase: the origin plastic is a known additional one, or the unnamed one.
 * A bare origin ≠ statement-card mismatch is NOT enough — the user's own predecessor/successor
 * plastics show up as foreign origins on transition-month statements (e.g. the 3333 successor
 * charging while statements were still 1111-branded) and those are the user's own gastos.
 */
export function isAdditionalCardExpenseLine(
  originCardLast4: string | null | undefined,
  primaryCardLast4: string | null | undefined,
  additional: readonly string[] = additionalCardLast4s()
): boolean {
  const origin = String(originCardLast4 ?? "").trim();
  const primary = String(primaryCardLast4 ?? "").trim();
  if (!origin || !primary) return false;
  if (origin === primary) return false;
  return origin === UNNAMED_ADDITIONAL_CARD || additional.includes(origin);
}
