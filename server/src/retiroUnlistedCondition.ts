/**
 * «Needs attention» for a retiro written from its mail that no bank document lists although those
 * cover its posting days (`fintualSplitRetiros.ts`): `retiro-unlisted:<movement>`. Its pesos count in
 * the account until a person settles it, so it is said once and stays open; the pipeline's step does
 * not fail on it every night. It ends on the first check that no longer finds it: the bank listed it,
 * its credits took its place, or the movement is gone.
 */
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import type { UnlistedRetiro } from "./fintualSplitRetiros.js";

const KEY_PREFIX = "retiro-unlisted:";
const RETIRO_UNLISTED_TITLE = "A retiro its mail announced is not in the bank's documents";

/** What the check says of one: its movement, the days covered, why no credit is it, and how to settle it. */
export function describeUnlistedRetiro(r: UnlistedRetiro): string {
  return (
    `retiro movement ${r.movement_id} (paid ${r.paid_on}, $${r.amount_clp}): the bank's documents cover through ${r.deadline ?? r.paid_on} ` +
    `and none lists it: ${r.why}. Its pesos count in the account until it is settled: link the bank's credits in /panel/mirror-pairs and delete this movement, or delete it if the money never came`
  );
}

/** Raises the condition of each retiro of a whole check, and ends the ones it no longer finds. */
export function reportUnlistedRetiros(unlisted: readonly UnlistedRetiro[]): void {
  const found = new Set(unlisted.map((r) => `${KEY_PREFIX}${r.movement_id}`));
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!found.has(key)) resolveAppMessages(key);
  for (const r of unlisted) raiseConditionOnce(`${KEY_PREFIX}${r.movement_id}`, RETIRO_UNLISTED_TITLE, `${describeUnlistedRetiro(r)}.`);
}
