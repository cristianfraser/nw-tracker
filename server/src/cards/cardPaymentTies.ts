/**
 * What is judged of a card's planted payments once a write's lines are on file:
 *
 * - a planted payment a statement turned out to bill loses its line, when a bank listing brought the line
 *   of the payment that held that document until now;
 * - `card-payment-tie:<account>`: equal payments days apart where the documents bill fewer than were made and do
 *   not say which (`cardPaymentPairing.ts`). What the card owes is right either way, and the later payment keeps
 *   the planted line. A document that names one ends it, and so does the payment's own deletion, at the next check. Closed by hand,
 *   it comes back only for another payment.
 */
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "../appMessages.js";
import { confirmManualPaymentForPlanted, HEADER_EVIDENCE, listPlantedPaymentLines } from "../ccPlantedPayments.js";
import { applyCardLinePlan } from "../ccCrossImportDedupe.js";
import { db } from "../db.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { pairCardPayments, type CardPaymentPairing } from "./cardPaymentPairing.js";
import { cardPaymentEvidence, cardPaymentsOnFile, type CardPaymentOnFile } from "./cardPaymentsOnFile.js";
import { noteCardLineWritten } from "./lineWriteSession.js";
import { cardRelistTieKey, reportRelistTies } from "./renamedRelistings.js";
import { describeRemovedCardLine, notifyRemovedCardLinesWithFiled } from "./removedCardLines.js";

const KEY_PREFIX = "card-payment-tie:";
export const cardPaymentTieKey = (accountId: number): string => `${KEY_PREFIX}${accountId}`;
export const CARD_PAYMENT_TIE_TITLE = "Several payments may be the one a card document states";

const selName = db.prepare(`SELECT name FROM accounts WHERE id = ?`);

/** The planted payments of the card against its documents; null when none is planted. */
function pairingOfPlanted(accountId: number): CardPaymentPairing<CardPaymentOnFile> | null {
  const planted = listPlantedPaymentLines(accountId);
  return planted.length === 0 ? null : pairCardPayments(cardPaymentsOnFile(accountId, planted), cardPaymentEvidence(accountId));
}

const selMerchant = db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`);

/** After a bank listing, inside its write: the planted lines of the payments a statement holds now go, into its line when it has one. */
export function dropPlantedPaymentsBilled(accountId: number): void {
  const pairing = pairingOfPlanted(accountId);
  if (pairing == null) return;
  const billed = new Map<number, number | null>();
  for (const [p, by] of pairing.held) if (p.planted_line_id != null && by.kind !== "listing_line") billed.set(p.planted_line_id, by.line_id);
  if (billed.size === 0) return;
  const inHeader = [...billed].flatMap(([id, line]) => (line == null ? [id] : []));
  const removed = inHeader.map((id) => describeRemovedCardLine(id, "payment_in_statement_header", null));
  for (const p of listPlantedPaymentLines(accountId)) {
    const line = billed.get(p.line_id);
    if (line === undefined) continue;
    const merchant = line == null ? HEADER_EVIDENCE : (selMerchant.get(line) as { merchant: string | null }).merchant;
    confirmManualPaymentForPlanted(p, merchant ?? "");
  }
  applyCardLinePlan(accountId, {
    deleteLineIds: inHeader,
    fold: [...billed].flatMap(([fromLineId, intoLineId]) => (intoLineId == null ? [] : [{ fromLineId, intoLineId }])),
  });
  noteCardLineWritten(accountId);
  notifyRemovedCardLinesWithFiled(accountId, removed);
}

/** Judges again every card with a tie on file, open or closed by hand: a deleted payment is no card write. */
export function recheckCardPaymentTies(): void {
  for (const key of new Set([...openAppMessageKeys(KEY_PREFIX), ...acknowledgedConditionKeys(KEY_PREFIX)])) {
    const accountId = Number(key.slice(KEY_PREFIX.length).split(":")[0]);
    if (selName.get(accountId) == null) resolveAppMessages(key);
    else if (key === cardRelistTieKey(accountId)) reportRelistTies(accountId);
    else reportCardPaymentTies(accountId);
  }
}

export function reportCardPaymentTies(accountId: number): void {
  const ties = (pairingOfPlanted(accountId)?.ties ?? []).filter((t) => t.left.some((p) => p.planted_line_id != null));
  if (ties.length === 0) {
    resolveAppMessages(cardPaymentTieKey(accountId));
    return;
  }
  const { name } = selName.get(accountId) as { name: string };
  const lines = ties.map((t) => {
    const days = (xs: readonly string[]) => [...xs].sort().join(", ");
    return (
      `${t.payments[0]!.amount} ${t.payments[0]!.currency.toUpperCase()} paid on ${days(t.payments.map((p) => p.paid_on))}; ` +
      `the documents state ${t.payments.length - t.left.length}, dated ${days(t.evidence.map((e) => e.date))}. The line of ${days(t.left.map((p) => p.paid_on))} is the app's own.`
    );
  });
  raiseConditionOnce(
    cardPaymentTieKey(accountId),
    CARD_PAYMENT_TIE_TITLE,
    `«${name}» has equal payments days apart, and its documents state fewer of them without saying which. All of them count once in what the card owes; only the day of the app's own line may be another's. ` +
      `If the bank shows them all, there is nothing to correct: the next document that lists one ends this. If one was never made, delete its movement and the app's line on the card's page.\n` +
      lines.join("\n"),
    { facts: ties.flatMap((t) => t.payments.map((p) => `${p.paid_on} ${p.amount} ${p.currency}`)) }
  );
}
