/**
 * «Are these two accounts one card?», asked in the open `card-account-split` condition when the statements that
 * would say so are not on file, and a person's answer. Yes: the two are joined (`joinCardAccounts.ts`). No: they stay
 * two for good, and what the older one owes counts again (`cardReplacements.ts`). Closing the condition by hand is no
 * answer: it stays listed as closed and still true (`conditionFacts.ts`), and can be answered there.
 */
import { ingestNoticeConditionKey, ingestNoticeFamilyOfKey, ingestNoticeSubject, ingestNoticeSubjectOfKey } from "nw-tracker-contracts";
import type { AppMessagesAttentionResponse, CardAccountSplitQuestionDto } from "nw-tracker-contracts/dto";
import { hasOpenAppMessage, resolveAppMessages } from "../appMessages.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { recordTwoCards } from "./cardReplacements.js";
import { CardAccountsNotOneError, joinCardAccounts } from "./joinCardAccounts.js";
import { noteCardLineFinancingLinks, withCardLineSession } from "./lineWriteSession.js";

const conditionKey = (older: string, newer: string) => ingestNoticeConditionKey("card-account-split", ingestNoticeSubject(older, newer));

function questionOf(key: string): CardAccountSplitQuestionDto | null {
  if (ingestNoticeFamilyOfKey(key) !== "card-account-split") return null;
  const m = /^(\d{4})-(\d{4})$/.exec(ingestNoticeSubjectOfKey(key) ?? "");
  if (!m) throw new Error(`${key} does not name two cards`);
  const [older, newer] = [m[1]!, m[2]!];
  const accounts = [older, newer].map(resolveMasterAccountIdForImportCardLast4);
  // Joined or gone since it was reported: the next card import ends the condition.
  if (accounts.includes(null) || accounts[0] === accounts[1]) return null;
  return { older_last4: older, newer_last4: newer };
}

/** Adds the two cards to each condition, open or closed by hand, that asks whether two accounts are one card. */
export function withCardSplitQuestions(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  return {
    ...body,
    open: body.open.map((entry) => {
      const question = entry.message.condition_key == null ? null : questionOf(entry.message.condition_key);
      return question == null ? entry : { ...entry, card_split_question: question };
    }),
    acknowledged: body.acknowledged.map((entry) => {
      const question = questionOf(entry.condition_key);
      return question == null ? entry : { ...entry, card_split_question: question };
    }),
  };
}

/** The two accounts a standing condition asks about, with its key. */
function askedAccounts(older: string, newer: string): { key: string; a: number; b: number } {
  const key = conditionKey(older, newer);
  if (!hasOpenAppMessage(key) && !acknowledgedConditionKeys(key).includes(key)) throw new InputError(`no open question about cards ·${older} and ·${newer}`, 404);
  const [a, b] = [older, newer].map(resolveMasterAccountIdForImportCardLast4);
  if (a == null || b == null || a === b) throw new InputError(`cards ·${older} and ·${newer} are not on two accounts`, 409);
  return { key, a, b };
}

/** A person said the two cards of an open condition are one: joins their accounts, which ends the condition. */
export function confirmOneCard(older: string, newer: string): { account_id: number } {
  const { a, b } = askedAccounts(older, newer);
  return db.transaction(() => {
    try {
      return { account_id: joinCardAccounts(a, b) };
    } catch (e) {
      if (e instanceof CardAccountsNotOneError) throw new InputError(e.message, 409);
      throw e;
    }
  })();
}

/** A person said they are two cards: what the older one owes counts again, nothing joins them and nobody is asked again. */
export function confirmTwoCards(older: string, newer: string): void {
  const { key, a, b } = askedAccounts(older, newer);
  db.transaction(() => {
    withCardLineSession(a, "a card said not to be replaced", () => {
      noteCardLineFinancingLinks(a);
      recordTwoCards(a, b, newer);
    });
    resolveAppMessages(key);
  })();
}
