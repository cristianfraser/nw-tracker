/**
 * «Needs attention» for a transfer written from a broker's mail that no bank document lists although those
 * cover its posting days: a retiro (`fintualSplitRetiros.ts`), `retiro-unlisted:<movement>`, and a deposit
 * (`brokerMailTransfers.ts`), `deposit-unlisted:<movement>`. Its pesos count in
 * the account until a person settles it, so it is said once and stays open; the pipeline's step does
 * not fail on it every night. It ends on the first check that no longer finds it: the bank listed it,
 * its credits took its place, or the movement is gone.
 *
 * And for a recent deposit whose bank line only a person can say, `deposit-line-tie:<movement>` (`depositLineTies.ts`): the
 * account is right, and its line still counts as money that left. A person who ends it is not told again.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { conditionEndedByHand, hasOpenAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { listOverdueUnlistedDeposits } from "./brokerMailTransfers.js";
import { LATE_DOCUMENT_RECENT_DAYS } from "./documentLateDays.js";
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

const DEPOSIT_KEY_PREFIX = "deposit-unlisted:";
const DEPOSIT_UNLISTED_TITLE = "A deposit a broker's mail announced is not in the bank's documents";

/** The same for the deposits; returns what it says of each. `dryRun` raises and ends nothing. */
export function reportUnlistedDeposits(today: string, dryRun = false): string[] {
  const unlisted = listOverdueUnlistedDeposits(today).map((d) => ({
    key: `${DEPOSIT_KEY_PREFIX}${d.movement_id}`,
    text:
      `${d.broker} deposit movement ${d.movement_id} (mail of ${d.mail_day}): the bank's documents cover through ${d.window_end} and no debit was matched to it. ` +
      `Its pesos are off the account's shown balance: find the debit on the account's page (it may be filed as spending, or dated outside the window), enter the deposit by hand on the broker's peso account, pair the two in /panel/mirror-pairs and delete this movement`,
  }));
  if (!dryRun) {
    const found = new Set(unlisted.map((d) => d.key));
    for (const key of openAppMessageKeys(DEPOSIT_KEY_PREFIX)) if (!found.has(key)) resolveAppMessages(key);
    for (const d of unlisted) raiseConditionOnce(d.key, DEPOSIT_UNLISTED_TITLE, `${d.text}.`);
  }
  return unlisted.map((d) => d.text);
}

export const DEPOSIT_TIE_KEY_PREFIX = "deposit-line-tie:";
const DEPOSIT_TIE_TITLE = "A deposit waits for you to say which bank movement paid it";
export const depositTieKey = (movementId: number): string => `${DEPOSIT_TIE_KEY_PREFIX}${movementId}`;

/**
 * Raises the condition of each recent tie (`depositLineTies.ts`), and ends the ones that are no tie any more. An older one
 * is old history: the reconciliation page lists it, and nothing asks for it. One whose lines may not all be listed yet
 * (`may_change`) is not asked for either. One already raised stays until it is settled. Returns the keys raised.
 */
export function reportTiedDeposits(
  ties: readonly { movement_id: number; day: string; may_change: boolean; lines: readonly { id: number }[] }[],
  today: string
): string[] {
  const tied = new Map(ties.map((t) => [depositTieKey(t.movement_id), t]));
  for (const key of openAppMessageKeys(DEPOSIT_TIE_KEY_PREFIX)) if (!tied.has(key)) resolveAppMessages(key);
  const since = addDaysIso(today, -LATE_DOCUMENT_RECENT_DAYS);
  return [...tied].flatMap(([key, t]) => {
    if (((t.day < since || t.may_change) && !hasOpenAppMessage(key)) || conditionEndedByHand(key)) return [];
    const lines = `checking movement${t.lines.length === 1 ? "" : "s"} ${t.lines.map((l) => l.id).join(", ")}`;
    const raised = raiseConditionOnce(
      key,
      DEPOSIT_TIE_TITLE,
      `The deposit of ${t.day} is on its account (movement ${t.movement_id}), and ${lines} may be the money that paid it: what the bank and its mails state does not prove it, or fits several. Say which in /flows/deposits/reconciliation; until then it counts as money that left the account.`
    );
    return raised ? [key] : [];
  });
}
