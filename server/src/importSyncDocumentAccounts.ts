/** The import-sync coverage matrix's columns: one per cartola account, one per statement currency of each card. */
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { ccStatementCoverageCurrencies } from "./importSyncDocumentFilePath.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { isHomeCurrency } from "./displayUnits.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import type { ImportSyncDocumentAccount } from "./importSyncDocumentTypes.js";

function accountLabel(accountId: number): string {
  const row = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as
    | { name: string }
    | undefined;
  return row?.name?.trim() || `Account ${accountId}`;
}

/**
 * The checking and cuenta vista cartola columns, then each card master: one column per currency
 * its statements are in (`cc_statement_currency`, the billing frame first), one column with none
 * for a peso-only card or a card with no statement yet.
 */
export function listImportSyncDocumentAccounts(): ImportSyncDocumentAccount[] {
  const accounts: ImportSyncDocumentAccount[] = [];
  const checkingId = cartolaCashAccountIdOptional("cuenta_corriente");
  if (checkingId != null) {
    accounts.push({
      account_id: checkingId,
      label: accountLabel(checkingId),
      document_kind: "checking_cartola",
    });
  }
  const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
  if (vistaId != null) {
    accounts.push({
      account_id: vistaId,
      label: accountLabel(vistaId),
      document_kind: "cuenta_vista_cartola",
    });
  }
  for (const accountId of listCreditCardMasterAccountIds()) {
    const label = accountLabel(accountId);
    const currencies = ccStatementCoverageCurrencies(accountId, cardBillingCurrency(accountId));
    if (currencies.length === 0) {
      accounts.push({ account_id: accountId, label, document_kind: "cc_statement" });
      continue;
    }
    // A peso-only card's one column names no currency (its links and late-document keys as they were).
    const named = currencies.length > 1 || !isHomeCurrency(currencies[0]!);
    for (const currency of currencies) {
      accounts.push({
        account_id: accountId,
        label,
        document_kind: "cc_statement",
        ...(named ? { cc_statement_currency: currency } : {}),
      });
    }
  }
  return accounts;
}
