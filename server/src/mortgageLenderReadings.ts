/**
 * `mortgage.lender_statement`: which loan a reading of a lender's portal is of, and the ones that wait.
 *
 * A loan that says its lender (`loanLenderCredits.ts`) takes its reading at once. Any other reading is
 * kept (`mortgage_lender_readings`) until a loan proves to be its credit: nothing a person typed names
 * the lender, so the lender's own figures have to continue the loan's ledger, every paid cuota
 * written or already there and the stated balance equal to the ledger's. Then all the waiting
 * readings are applied, oldest first, or none is; the loan keeps the credit number from there on.
 * They are tried again when a reading arrives, when a property is created and when a cuota is logged
 * by hand, and until then a condition says what is missing (`mortgageLenderConditions.ts`).
 */
import type {
  MortgageHistoryOnFileRequest,
  MortgageHistoryOnFileResult,
  MortgageLenderStatementApplyDetails,
  MortgageLenderStatementPayload,
} from "nw-tracker-contracts";
import { lenderMerchantPatternsOfLoan, propertyLoanPairsWithLoan } from "./accountRoles.js";
import { db } from "./db.js";
import { DEPTO_LOAN_CURRENCY, DEPTO_PAYMENT_CURRENCY } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { requestExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { IngestConflict, IngestRefusal, rolledBack } from "./ingestReceiver.js";
import { InputError } from "./inputError.js";
import { loanAccountIdForLenderOptional, loanHasLenderCredit, loanOfLenderCredit, recordLoanLenderCredit } from "./loanLenderCredits.js";
import { NO_LOAN_ON_FILE, waitingLenderReadings, type WaitingLenderReading } from "./mortgageLenderConditions.js";
import {
  MissingLenderRateError,
  applyLenderStatementToLoan,
  capitalMissingFromHistory,
  listsWholeHistory,
  openingBalanceOfReading,
} from "./mortgageLenderStatementApply.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";

/** The loans no document has named: created by hand, in the currencies the lender states. */
function unnamedLoans(): number[] {
  return propertyLoanPairsWithLoan()
    .map((p) => p.loanAccountId)
    .filter((id) => lenderMerchantPatternsOfLoan(id).length === 0 && !loanHasLenderCredit(id))
    .filter((id) => {
      const [opening] = deptoLedgerForLoan(id);
      return opening?.loan_currency === DEPTO_LOAN_CURRENCY && opening.payment_currency === DEPTO_PAYMENT_CURRENCY;
    });
}

type Attempt = { details: MortgageLenderStatementApplyDetails } | { reason: string };

/** Applies every reading to the loan; the reason it is not theirs when one does not fit. The caller rolls back. */
function applyAll(loanId: number, readings: readonly WaitingLenderReading[]): Attempt {
  let last: MortgageLenderStatementApplyDetails | null = null;
  let agreed = false;
  for (const { payload } of readings) {
    try {
      last = applyLenderStatementToLoan(payload, loanId);
    } catch (e) {
      // What the reading states against the ledger is why it waits; anything else is a fault of the server.
      if (e instanceof IngestConflict || e instanceof IngestRefusal || e instanceof InputError || e instanceof MissingLenderRateError) return { reason: e.message };
      throw e;
    }
    const open = last.paid.find((p) => p.outcome === "waiting");
    if (open) return { reason: `cuota ${open.cuota}: ${open.detail}` };
    if (last.balance?.status === "mismatch") {
      return { reason: `the lender states a balance of ${last.balance.lender_balance_uf} UF and the ledger ${last.balance.ledger_balance_uf} UF` };
    }
    if (last.balance) agreed = true;
  }
  return last && agreed ? { details: last } : { reason: "the loan's ledger opens after the lender's last reading" };
}

/** The cuotas the portal lists by itself, the last months': what a reading of a longer history is cut to. */
const RECENT_CUOTAS = 6;

/** The balance to open the loan with, by the lender's figures; empty when they give none or the UF of a day is not on file. */
function openingAdvice(readings: readonly WaitingLenderReading[]): string {
  const newest = readings.at(-1)?.payload;
  if (!newest) return "";
  const whole = readings.filter((r) => listsWholeHistory(r.payload)).at(-1)?.payload;
  const takes = "a loan that opens before that day with that balance takes the cuotas from there on.";
  try {
    const missing = whole ? capitalMissingFromHistory(whole) : null;
    if (missing === null || missing === 0) {
      const opening = openingBalanceOfReading(whole && missing === 0 ? whole : recentCuotas(newest));
      return opening ? ` By the lender's figures the loan owed ${opening.balance_uf} UF before cuota ${opening.cuota}, paid on ${opening.paid_on}: ${takes}` : "";
    }
    const opening = openingBalanceOfReading(recentCuotas(newest));
    return (
      ` The lender lent ${whole?.credit.original_debt_uf} UF, and its cuotas leave ${missing} UF of what was paid back unexplained: ` +
      `prepayments, which its portal does not list.` +
      (opening ? ` If none came after ${opening.paid_on}, the loan owed ${opening.balance_uf} UF before cuota ${opening.cuota}, paid that day: ${takes}` : "")
    );
  } catch (e) {
    if (e instanceof MissingLenderRateError) return "";
    throw e;
  }
}

function recentCuotas(payload: MortgageLenderStatementPayload): MortgageLenderStatementPayload {
  const history = payload.history.filter((h) => h.status === "paid").sort((a, b) => b.cuota - a.cuota);
  return { ...payload, history: history.slice(0, RECENT_CUOTAS) };
}

function waitingReason(readings: readonly WaitingLenderReading[], tried: readonly { loanId: number; reason: string }[], several: boolean): string {
  const figures = openingAdvice(readings);
  if (several) return "The lender's figures fit more than one loan, so they are applied to none.";
  if (tried.length === 0) return NO_LOAN_ON_FILE + figures;
  return `The lender's portal was read, and its figures do not continue the ledger of a loan on file (${tried.map((t) => t.reason).join("; ")}).${figures}`;
}

/** Applies the waiting readings of one credit if a loan proves to be it; else says on them why they wait. */
function settleCredit(lender: string, creditNumber: string): Attempt {
  const readings = waitingLenderReadings(lender, creditNumber);
  const attempts = unnamedLoans().map((loanId) => {
    const attempt = rolledBack(() => applyAll(loanId, readings));
    forgetRolledBackSavepoint();
    return { loanId, attempt };
  });
  const fitting = attempts.filter((a) => "details" in a.attempt);
  const [only] = fitting;
  if (only && fitting.length === 1) {
    const applied = applyAll(only.loanId, readings);
    if (!("details" in applied)) throw new Error(`loan ${only.loanId} took the lender's readings once and not again: ${applied.reason}`);
    recordLoanLenderCredit(only.loanId, lender, creditNumber);
    db.prepare(`DELETE FROM mortgage_lender_readings WHERE lender = ? AND credit_number = ?`).run(lender, creditNumber);
    return applied;
  }
  const tried = attempts.flatMap((a) => ("reason" in a.attempt ? [{ loanId: a.loanId, reason: a.attempt.reason }] : []));
  const reason = waitingReason(readings, tried, fitting.length > 1);
  db.prepare(`UPDATE mortgage_lender_readings SET waiting_reason = ? WHERE lender = ? AND credit_number = ? AND waiting_reason <> ?`).run(
    reason,
    lender,
    creditNumber,
    reason
  );
  return { reason };
}

/** Tries every waiting reading again: a loan was created, or its ledger grew by hand. */
export function applyWaitingLenderReadings(): void {
  const credits = db.prepare(`SELECT DISTINCT lender, credit_number FROM mortgage_lender_readings ORDER BY lender, credit_number`).all() as {
    lender: string;
    credit_number: string;
  }[];
  if (credits.length === 0) return;
  withExpenseLinkSyncDeferred(() =>
    db.transaction(() => {
      for (const c of credits) settleCredit(c.lender, c.credit_number);
      requestExpenseLinkSync();
    })()
  );
}

export function applyMortgageLenderStatement(payload: MortgageLenderStatementPayload): MortgageLenderStatementApplyDetails {
  const loanId = loanOfLenderCredit(payload.lender, payload.credit_number);
  if (loanId != null) return applyLenderStatementToLoan(payload, loanId);
  return db.transaction((): MortgageLenderStatementApplyDetails => {
    db.prepare(
      `INSERT INTO mortgage_lender_readings (lender, credit_number, read_at, payload_json, waiting_reason) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (lender, credit_number, read_at) DO UPDATE SET payload_json = excluded.payload_json`
    ).run(payload.lender, payload.credit_number, payload.read_at, JSON.stringify(payload), NO_LOAN_ON_FILE);
    const settled = settleCredit(payload.lender, payload.credit_number);
    requestExpenseLinkSync();
    return "details" in settled ? settled.details : { waiting_for_loan: settled.reason, quote: null, paid: [] };
  })();
}

/**
 * Up to when a lender's cuotas are on file (`mortgage_history_on_file`): the last one in the ledger of
 * the loan that is known to be its; before that, the last one of the readings that wait, once one of
 * them lists the credit from its first cuota. Null: the whole history is still to be taken.
 */
export function mortgageHistoryOnFile({ lender }: MortgageHistoryOnFileRequest): MortgageHistoryOnFileResult {
  const loanId = loanAccountIdForLenderOptional(lender);
  const paidOn =
    loanId != null
      ? deptoLedgerForLoan(loanId).filter((r) => numericCuota(r.cuota) != null).map((r) => r.occurred_on)
      : waitingPaidDays(lender);
  return { paid_through: paidOn.sort().at(-1) ?? null };
}

function waitingPaidDays(lender: string): string[] {
  const readings = waitingLenderReadings(lender);
  if (!readings.some((r) => listsWholeHistory(r.payload))) return [];
  return readings.flatMap((r) => r.payload.history.flatMap((h) => h.paid_on ?? []));
}
