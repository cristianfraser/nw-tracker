/**
 * One digest of every name a document's account or card is found by (`cards/documentAccount.ts`,
 * `ccConsolidatedCards.ts`, the bank account numbers): it changes when a document refused as
 * `undeclared_account` may now have a place, and a feeder holding old ones compares it.
 */
import { createHash } from "node:crypto";
import type { AccountsOnFileResult } from "nw-tracker-contracts";
import { ccCardRegistry } from "./ccCardRegistry.js";
import { db } from "./db.js";

const selNames = db.prepare(
  `SELECT 'bank' AS kind, issuer AS a, number AS b, account_id FROM bank_account_numbers
   UNION SELECT 'contract', issuer, contract_number, account_id FROM card_contracts
   UNION SELECT 'card', '', card_last4, account_id FROM credit_card_account_config WHERE card_last4 IS NOT NULL
   UNION SELECT 'plastic', '', card_last4, account_id FROM cc_statements WHERE card_last4 IS NOT NULL
   ORDER BY 1, 2, 3, 4`
);

export function accountsOnFile(): AccountsOnFileResult {
  return { digest: createHash("sha256").update(JSON.stringify([selNames.raw().all(), ccCardRegistry().import_redirect_last4])).digest("hex") };
}
