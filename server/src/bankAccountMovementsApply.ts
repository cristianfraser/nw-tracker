import { normalizeAccountNumber } from "nw-tracker-contracts";
import type {
  BankAccountMovementsApplyDetails,
  BankAccountMovementsPayload,
  ForeignAccountMovementsApplyDetails,
} from "nw-tracker-contracts";
import { db } from "./db.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { retryPaidWithdrawals } from "./fintualPaidWithdrawals.js";
import { settleSplitRetiros } from "./fintualSplitRetiros.js";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { settleUnemploymentFundPayments } from "./afcCertImport.js";
import { createImportBatch } from "./importBatches.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { isHomeCurrency } from "./displayUnits.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { confirmForeignAccountMovements } from "./foreignAccountMovementsConfirm.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { chileWallClockAt } from "./chileDate.js";

type DeclaredNumber = { account_id: number; number: string };

function declaredNumbers(issuer: string, currency: string): DeclaredNumber[] {
  return db
    .prepare(`SELECT account_id, number FROM bank_account_numbers WHERE issuer = ? AND currency = ?`)
    .all(issuer, currency) as DeclaredNumber[];
}

/**
 * The ledger account an ingested bank-account listing names. A peso checking listing is the
 * cuenta corriente; a listing in any other currency is the account `bank_account_numbers` declares
 * for the number the listing names in that currency (dollars 2026-10-10, any currency 2026-11-12) —
 * such an account has no other identity, so a foreign listing without a number, or with a number
 * no account declares, is refused.
 */
export function accountIdForIssuerBankAccount(account: BankAccountMovementsPayload["account"]): number {
  if (account.product !== "checking") throw new Error(`No ledger account for the ${account.issuer} ${account.product} account`);
  if (isHomeCurrency(account.currency)) {
    if (account.issuer === "santander") {
      const accountId = cartolaCashAccountIdOptional("cuenta_corriente");
      if (accountId == null) {
        throw new IngestRefusal("undeclared_account", "No ledger account is the Santander checking account yet: its cartola creates it, so import that first.");
      }
      return accountId;
    }
    throw new Error(`No ledger account for the ${account.issuer} ${account.product} account`);
  }
  const code = account.currency.toUpperCase();
  if (account.number === undefined) {
    throw new Error(`A ${code} ${account.issuer} ${account.product} listing must name its account number — refused`);
  }
  const named = declaredNumbers(account.issuer, account.currency).filter(
    (r) => normalizeAccountNumber(r.number) === normalizeAccountNumber(account.number!)
  );
  if (named.length === 0) {
    throw new IngestRefusal(
      "undeclared_account",
      `No ledger account declares the ${account.issuer} ${code} account number ending …${account.number.slice(-4)} (bank_account_numbers) — refused`
    );
  }
  if (named.length > 1) {
    throw new Error(`Two ledger accounts declare the ${account.issuer} ${code} account number ending …${account.number.slice(-4)} — refused`);
  }
  return named[0]!.account_id;
}

/**
 * A listing that names its account number must be the mapped account's (2026-10-09): the bank's
 * dollar cuenta corriente downloads under the same filename as the peso one, and its rows would
 * otherwise land in the peso ledger. Checked against `bank_account_numbers` (issuer + the
 * listing's currency, leading zeros ignored): a number declared for another account, or a
 * declared number for this account that differs, is a hard error. An account with no declared
 * number (demo, a fresh install) has nothing to check against and is accepted.
 */
export function assertListingNamesAccount(accountId: number, account: BankAccountMovementsPayload["account"]): void {
  if (account.number === undefined) return;
  const rows = declaredNumbers(account.issuer, account.currency);
  const own = rows.find((r) => r.account_id === accountId);
  const named = rows.filter((r) => normalizeAccountNumber(r.number) === normalizeAccountNumber(account.number!));
  if (own && normalizeAccountNumber(own.number) !== normalizeAccountNumber(account.number)) {
    throw new Error(
      `bank_account.movements names ${account.issuer} ${account.product} account number ending …${account.number.slice(-4)}, ` +
        `which is not the number declared for ledger account ${accountId} (…${own.number.slice(-4)}) — refused`
    );
  }
  const other = named.find((r) => r.account_id !== accountId);
  if (other) {
    throw new Error(
      `bank_account.movements names ${account.issuer} account number ending …${account.number.slice(-4)}, ` +
        `which is declared for ledger account ${other.account_id}, not the ${account.product} account ${accountId} — refused`
    );
  }
}

/**
 * Apply a `bank_account.movements` listing. A PESO account's rows the ledger does not hold yet
 * (not a repeat, not covered by the month's cartola, not a transfer leg the ledger already has)
 * are inserted (`importCheckingPartialMovements`), and the import is logged as a
 * `checking_recent_xlsx` batch under `sourceRef` with the rows the feeder could not read — as the
 * xlsx import always did. An account in any other currency has its rows confirmed against the
 * ledger and never inserted (`confirmForeignAccountMovements`).
 *
 * `fetchedAt` is when the listing was read (the envelope's `source.fetched_at`, or the upload's
 * request time): a peso row the bank dated after that Chile day is a post-14:00 movement listed
 * under the next workday and is stored on the fetch day, its bank date kept as posting day. A
 * peso listing without it is refused (`missing_fetched_at`).
 */
export function applyBankAccountMovements(
  payload: BankAccountMovementsPayload,
  sourceRef: string,
  fetchedAt: Date | undefined
): BankAccountMovementsApplyDetails | ForeignAccountMovementsApplyDetails {
  // A peso listing is imported, one in any other currency confirmed.
  requireLoadedCurrency(payload.account.currency, "bank_account.movements account");
  for (const m of payload.movements) requireLoadedCurrency(m.currency, "bank_account.movements movement");
  const accountId = accountIdForIssuerBankAccount(payload.account);
  assertListingNamesAccount(accountId, payload.account);
  if (!isHomeCurrency(payload.account.currency)) {
    if (payload.rejected_rows.length > 0) {
      throw new Error(
        `a ${payload.account.currency.toUpperCase()} listing with rows the feeder could not read: ${payload.rejected_rows.join("; ")}`
      );
    }
    return confirmForeignAccountMovements(accountId, payload.account.currency, payload.movements, sourceRef);
  }
  if (fetchedAt === undefined) {
    throw new IngestRefusal(
      "missing_fetched_at",
      `a ${payload.account.issuer} peso ${payload.account.product} listing must say when it was read (source.fetched_at) — refused`
    );
  }
  const result = importCheckingPartialMovements(
    accountId,
    payload.movements.map((m) => ({
      occurred_on: m.date,
      description: m.description,
      amount_clp: m.amount,
      document_no: m.document_no ?? "",
    })),
    { fetchedAt },
    payload.listing_order
  );
  const batch_id = createImportBatch("checking_recent_xlsx", sourceRef, {
    format: "ultimos_movimientos",
    inserted: result.inserted,
    skipped_duplicate: result.skipped_duplicate,
    skipped_superseded_by_cartola: result.skipped_superseded_by_cartola,
    skipped_superseded_by_transfer: result.skipped_superseded_by_transfer,
    skipped_superseded_by_mail: result.skipped_superseded_by_mail,
    errors: payload.rejected_rows,
  });
  settleUnemploymentFundPayments();
  return { account_id: accountId, batch_id, ...result };
}

/**
 * {@link applyBankAccountMovements} for a listing the feeder fetched: a peso one also records the days it
 * answers for (`bankDataCoverage.ts`). An upload does not: its time says when the file was sent, not
 * when the bank wrote it.
 */
export function applyFetchedBankAccountMovements(
  payload: BankAccountMovementsPayload,
  sourceRef: string,
  fetchedAt: Date | undefined
): ReturnType<typeof applyBankAccountMovements> {
  const details = applyBankAccountMovements(payload, sourceRef, fetchedAt);
  // A row the feeder could not read may be the one someone waits for: such a listing answers for no day.
  if (fetchedAt !== undefined && isHomeCurrency(payload.account.currency) && payload.rejected_rows.length === 0) {
    recordBankListingRead(details.account_id, chileWallClockAt(fetchedAt).ymd, payload.movements.map((m) => m.date));
    // Judged once the listing's days are on record.
    settleSplitRetiros();
    retryPaidWithdrawals();
    settleAutomaticMirrorPairs();
    settleUnemploymentFundPayments();
  } else if (isHomeCurrency(payload.account.currency)) retryPaidWithdrawals();
  return details;
}
