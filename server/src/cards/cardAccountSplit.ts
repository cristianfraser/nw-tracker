/**
 * «Are these two accounts one card?», asked in the open `card-account-split` condition when the statements that
 * would say so are not on file, and a person's yes: the two are joined (`joinCardAccounts.ts`). Nothing joins
 * them without it.
 */
import { ingestNoticeConditionKey, ingestNoticeFamilyOfKey, ingestNoticeSubject, ingestNoticeSubjectOfKey } from "nw-tracker-contracts";
import type { AppMessagesAttentionResponse, CardAccountSplitQuestionDto } from "nw-tracker-contracts/dto";
import { hasOpenAppMessage, resolveAppMessages } from "../appMessages.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { CardAccountsNotOneError, joinCardAccounts } from "./joinCardAccounts.js";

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

/** Adds to each open condition that asks whether two accounts are one card the two cards. */
export function withCardSplitQuestions(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  return {
    ...body,
    open: body.open.map((entry) => {
      const question = entry.message.condition_key == null ? null : questionOf(entry.message.condition_key);
      return question == null ? entry : { ...entry, card_split_question: question };
    }),
  };
}

/** A person said the two cards of an open condition are one: joins their accounts and ends the condition. */
export function confirmOneCard(older: string, newer: string): { account_id: number } {
  const key = conditionKey(older, newer);
  if (!hasOpenAppMessage(key)) throw new InputError(`no open question about cards ·${older} and ·${newer}`, 404);
  const [a, b] = [older, newer].map(resolveMasterAccountIdForImportCardLast4);
  if (a == null || b == null || a === b) throw new InputError(`cards ·${older} and ·${newer} are not on two accounts`, 409);
  return db.transaction(() => {
    try {
      const account_id = joinCardAccounts(a, b);
      resolveAppMessages(key);
      return { account_id };
    } catch (e) {
      if (e instanceof CardAccountsNotOneError) throw new InputError(e.message, 409);
      throw e;
    }
  })();
}
