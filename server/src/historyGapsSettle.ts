/** Every account's missing history at once (`historyGapCondition.ts` says what it is): at boot and each night. */
import { settleAccountEarlyHistory } from "./accountEarlyHistorySettle.js";
import { resolveAppMessages } from "./appMessages.js";
import { cardAnchorsMissing } from "./cards/billingLedger.js";
import { settleCardClosings } from "./cards/cardClosedByHand.js";
import { settleCardStatementGaps } from "./cards/cardStatementGapsSettle.js";
import { upsertCreditCardValuationsFromLedger } from "./ccCreditCardValuations.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { hasMissingHistory, historyGapsConditionKey, reportHistoryGaps } from "./historyGapCondition.js";

/** Works it out and reports it; returns how many accounts have some. */
export function settleHistoryGaps(): number {
  return db.transaction(() => {
    const cards = listCreditCardMasterAccountIds();
    // A gap found here (a database from before there were any) has its points still to write, and so may a card with no plan.
    for (const id of cards) if (settleCardStatementGaps(id) || cardAnchorsMissing(id)) upsertCreditCardValuationsFromLedger(id);
    settleCardClosings();
    settleAccountEarlyHistory();
    const accounts = db
      .prepare(
        `SELECT account_id FROM bank_history_gaps WHERE closed_at IS NULL UNION SELECT account_id FROM card_statement_gaps
         UNION SELECT account_id FROM account_early_history
         UNION SELECT CAST(substr(condition_key, length('history-gaps:') + 1) AS INTEGER) FROM app_messages
           WHERE resolved_at IS NULL AND condition_key LIKE 'history-gaps:%'
         UNION SELECT CAST(substr(condition_key, length('history-gaps:') + 1) AS INTEGER) FROM condition_facts WHERE condition_key LIKE 'history-gaps:%'`
      )
      .pluck()
      .all() as number[];
    let missing = 0;
    for (const id of accounts) {
      // The condition of an account that is gone has nobody else to end it.
      if (db.prepare(`SELECT 1 FROM accounts WHERE id = ?`).get(id) == null) resolveAppMessages(historyGapsConditionKey(id));
      else {
        reportHistoryGaps(id);
        if (hasMissingHistory(id)) missing += 1;
      }
    }
    return missing;
  })();
}
