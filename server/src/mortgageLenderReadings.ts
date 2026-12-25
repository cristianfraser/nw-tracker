/**
 * `mortgage.lender_statement` and `mortgage.loan_facts`: which loan a lender's reading is of, and the
 * ones that wait.
 *
 * A loan that says its lender (`loanLenderCredits.ts`) takes its reading at once; what its ledger cannot
 * take yet is kept, and written as far as the figures reach (`loanFillForward.ts`). Any other reading is
 * kept (`mortgage_lender_readings`) until a loan proves to be its credit: nothing a person typed names
 * the lender, so the lender's own figures have to continue the loan's ledger, every paid cuota
 * written or already there and the stated balance equal to the ledger's. Then all the waiting
 * readings are applied, oldest first, or none is (an applied one is kept, marked); the loan keeps the credit number from there on. The
 * amount lent names it too, when one loan alone opened with it and one waiting credit alone states it.
 * A person can say it is not that loan's credit: all goes back, and no figure names it again.
 * They are tried again when a reading arrives, when a property is created, when a cuota is logged by
 * hand and when a prepayment is confirmed, typed or taken back, and until then a condition says what
 * is missing (`mortgageLenderConditions.ts`).
 */
import type {
  MortgageHistoryOnFileRequest,
  MortgageHistoryOnFileResult,
  MortgageLenderStatementApplyDetails,
  MortgageLenderStatementPayload,
  MortgageLoanFactsPayload,
} from "nw-tracker-contracts";
import type { LoanFillStopDto } from "nw-tracker-contracts/dto";
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { lenderMerchantPatternsOfLoan, propertyLoanPairsWithLoan } from "./accountRoles.js";
import { db } from "./db.js";
import { isDeptoPrepagoCuota } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { requestExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { IngestConflict, IngestRefusal, rolledBack } from "./ingestReceiver.js";
import { InputError } from "./inputError.js";
import { recordLenderFields } from "./loanFieldStatements.js";
import { LoanFillRefused, loanFillStopText, planLoanFill, takeLendersFigures, writeLoanFill } from "./loanFillForward.js";
import { letLastPrepaymentsWait } from "./loanLedgerPayments.js";
import { isRefusedCredit, loanAccountIdForLenderOptional, loanHasLenderCredit, loanOfLenderCredit, recordLoanLenderCredit, type LenderCredit } from "./loanLenderCredits.js";
import { balanceSourceOf } from "./loanPaymentBalanceSource.js";
import { waitingPrepayments } from "./loanCapitalPayments.js";
import { LONGEST_CUOTA_GAP } from "./loanPrepaymentLedger.js";
import { statedPrepayments } from "./loanStatedPrepayments.js";
import { NO_LOAN_ON_FILE } from "./mortgageLenderConditions.js";
import {
  MissingLenderRateError,
  applyLenderStatementToLoan,
  capitalMissingFromHistory,
  listsWholeHistory,
  openingBalanceOfReading,
  storedCuotaOf,
  type LenderCurrencies,
} from "./mortgageLenderStatementApply.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { readingOfLoanFacts, readingOfStatement, waitingLenderReadings, type LenderReading, type ReadingKind, type WaitingLenderReading } from "./mortgageWaitingReadings.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";

/** The loans no document has named: created by hand, in the currencies the lender states. */
function unnamedLoans({ loan, payment }: LenderCurrencies, credit: LenderCredit): number[] {
  return propertyLoanPairsWithLoan()
    .map((p) => p.loanAccountId)
    .filter((id) => lenderMerchantPatternsOfLoan(id).length === 0 && !loanHasLenderCredit(id) && !isRefusedCredit(id, credit.lender, credit.credit_number))
    .filter((id) => {
      const [opening] = deptoLedgerForLoan(id);
      return opening?.loan_currency === loan && opening.payment_currency === payment;
    });
}

const unitOf = (c: LenderCurrencies): string => c.loan.toUpperCase();

type Attempt = { details: MortgageLenderStatementApplyDetails } | { reason: string };

/** What a reading states against the ledger is why it waits; anything else is a fault of the server. */
function whyItWaits(e: unknown): string {
  if (e instanceof IngestConflict || e instanceof IngestRefusal || e instanceof InputError || e instanceof MissingLenderRateError || e instanceof LoanFillRefused) return e.message;
  throw e;
}

/** Applies every reading to the loan; the reason it is not theirs when one does not fit. The caller rolls back. */
function applyAll(loanId: number, readings: readonly WaitingLenderReading[]): Attempt {
  let last: MortgageLenderStatementApplyDetails | null = null;
  let agreed = false;
  for (const { payload, currencies } of readings) {
    try {
      last = applyLenderStatementToLoan(payload, loanId, currencies);
    } catch (e) {
      return { reason: whyItWaits(e) };
    }
    const open = last.paid.find((p) => p.outcome === "waiting");
    if (open) return { reason: `cuota ${open.cuota}: ${open.detail}` };
    if (last.balance?.status === "mismatch") {
      return { reason: `the lender states a balance of ${last.balance.lender_balance_uf} ${unitOf(currencies)} and the ledger ${last.balance.ledger_balance_uf} ${unitOf(currencies)}` };
    }
    if (last.balance) agreed = true;
  }
  return last && agreed ? { details: last } : { reason: "the loan's ledger opens after the lender's last reading" };
}

/** The cuotas the portal lists by itself, the last months': what a reading of a longer history is cut to. */
const RECENT_CUOTAS = 6;

/** The balance to open the loan with, by the lender's figures; empty when they give none or the rate of a day is not on file. */
function openingAdvice(readings: readonly WaitingLenderReading[]): string {
  const last = readings.at(-1);
  if (!last) return "";
  const { payload: newest, currencies } = last;
  const unit = unitOf(currencies);
  const whole = readings.filter((r) => listsWholeHistory(r.payload)).at(-1)?.payload;
  const takes = "a loan that opens before that day with that balance takes the cuotas from there on.";
  const first = whole?.credit.original_debt_uf == null ? "" : ` A loan that opens with the ${whole.credit.original_debt_uf} ${unit} lent takes them from the first one.`;
  try {
    const missing = whole ? capitalMissingFromHistory(whole, currencies) : null;
    if (missing === null || missing === 0) {
      const opening = openingBalanceOfReading(whole && missing === 0 ? whole : recentCuotas(newest), currencies);
      return opening ? ` By the lender's figures the loan owed ${opening.balance_uf} ${unit} before cuota ${opening.cuota}, paid on ${opening.paid_on}: ${takes}${first}` : first;
    }
    const opening = openingBalanceOfReading(recentCuotas(newest), currencies);
    return (
      ` The lender lent ${whole?.credit.original_debt_uf} ${unit}, and its cuotas leave ${missing} ${unit} of what was paid back unexplained: ` +
      `prepayments, which its portal does not list.${first}` +
      (opening ? ` If none came after ${opening.paid_on}, the loan owed ${opening.balance_uf} ${unit} before cuota ${opening.cuota}, paid that day: ${takes}` : "")
    );
  } catch (e) {
    if (e instanceof MissingLenderRateError) return first;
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

/** The only loan that opened with the amount this credit lent, near the day it was granted, when no other waiting credit lent the same. */
function loanOfAmountLent(lender: string, creditNumber: string, readings: readonly WaitingLenderReading[]): number | null {
  const lent = lentBy(readings);
  const [reading] = readings;
  if (lent == null || !reading) return null;
  const others = waitingCreditKeys().filter((c) => c.lender !== lender || c.credit_number !== creditNumber);
  if (others.some((c) => loanOfLenderCredit(c.lender, c.credit_number) == null && lentBy(waitingLenderReadings(c.lender, c.credit_number)) === lent)) return null;
  const granted = readings.flatMap((r) => r.payload.credit.granted_on ?? []).at(-1);
  const [only, ...more] = unnamedLoans(reading.currencies, { lender, credit_number: creditNumber }).filter((id) => {
    const [opening] = deptoLedgerForLoan(id);
    return opening?.credito_restante_uf === lent && (granted == null || Math.abs(daysBetweenIso(granted, opening.occurred_on)) <= LONGEST_CUOTA_GAP);
  });
  return only != null && more.length === 0 ? only : null;
}

const lentBy = (readings: readonly WaitingLenderReading[]): number | null => readings.flatMap((r) => r.payload.credit.original_debt_uf ?? []).at(-1) ?? null;

const waitingCreditKeys = (): LenderCredit[] => db.prepare(`SELECT DISTINCT lender, credit_number FROM mortgage_lender_readings WHERE applied_at IS NULL ORDER BY lender, credit_number`).all() as LenderCredit[];

function takeReadings({ lender, credit_number }: LenderCredit): void {
  db.prepare(`UPDATE mortgage_lender_readings SET applied_at = datetime('now') WHERE lender = ? AND credit_number = ? AND applied_at IS NULL`).run(lender, credit_number);
}

function sayWhy({ lender, credit_number }: LenderCredit, reason: string): Attempt {
  db.prepare(`UPDATE mortgage_lender_readings SET waiting_reason = ? WHERE lender = ? AND credit_number = ? AND applied_at IS NULL AND waiting_reason <> ?`).run(reason, lender, credit_number, reason);
  return { reason };
}

function recordFields(loanId: number, lender: string, readings: readonly LenderReading[]): void {
  for (const r of readings) recordLenderFields(loanId, lender, r.facts, r.balanceOn);
}

/** A prepayment written before the cuotas that precede it came: it takes its place among them when all then closes, else it stays where it is and the fill says so. */
function placeLastPrepayments(loanId: number, readings: readonly WaitingLenderReading[]): void {
  const ledger = deptoLedgerForLoan(loanId);
  const opened = ledger[0]?.occurred_on ?? "";
  const [earliest] = readings
    .flatMap((r) => r.payload.history)
    .flatMap((h) => (h.status === "paid" && h.total_pesos !== 0 && h.paid_on != null && h.paid_on > opened && !storedCuotaOf(ledger, h) ? [h.paid_on] : []))
    .sort();
  if (earliest == null || !ledger.some((r) => isDeptoPrepagoCuota(r.cuota) && r.occurred_on > earliest)) return;
  inSavepoint(() => {
    letLastPrepaymentsWait(loanId, earliest);
    const { stop } = planLoanFill(loanId, readings);
    if (stop) throw new LoanFillRefused(loanFillStopText(stop));
  });
}

/** Fills the ledger of the loan these readings are of; once it has all their cuotas, the newest reading is applied to it and they go. */
function settleKnownLoan(loanId: number, credit: LenderCredit): Attempt {
  const readings = waitingLenderReadings(credit.lender, credit.credit_number);
  recordFields(loanId, credit.lender, readings);
  const newest = readings.at(-1);
  if (!newest) throw new Error(`loan ${loanId}: no reading of its credit waits`);
  const filled = inSavepoint(() => {
    placeLastPrepayments(loanId, readings);
    const plan = planLoanFill(loanId, readings);
    writeLoanFill(loanId, plan);
    if (!plan.stop) takeLendersFigures(loanId, readings);
    return plan;
  });
  if ("reason" in filled) return sayWhy(credit, filled.reason);
  if (filled.value.stop) return sayWhy(credit, loanFillStopText(filled.value.stop));
  const applied = inSavepoint(() => applyLenderStatementToLoan(newest.payload, loanId, newest.currencies));
  if ("reason" in applied) return sayWhy(credit, applied.reason);
  takeReadings(credit);
  return { details: applied.value };
}

/** Runs a write that the lender's figures can refuse: refused, all of it goes back and the reason is returned. */
function inSavepoint<T>(write: () => T): { value: T } | { reason: string } {
  try {
    return { value: db.transaction(write)() };
  } catch (e) {
    const reason = whyItWaits(e);
    forgetRolledBackSavepoint();
    return { reason };
  }
}

/** Applies the waiting readings of one credit if a loan proves to be it; else says on them why they wait. */
function settleCredit(credit: LenderCredit): Attempt {
  const { lender, credit_number } = credit;
  const known = loanOfLenderCredit(lender, credit_number);
  if (known != null) return settleKnownLoan(known, credit);
  const readings = waitingLenderReadings(lender, credit_number);
  const [first] = readings;
  if (!first) throw new Error(`no reading of ${lender} ${credit_number} waits`);
  const attempts = unnamedLoans(first.currencies, credit).map((loanId) => {
    if (waitingPrepayments(loanId).length > 0) {
      const { closes, stop } = planLoanFill(loanId, readings);
      return { loanId, attempt: closes ? "walk" as const : { reason: stop ? loanFillStopText(stop) : "its payments do not reach the lender's last reading" } };
    }
    const attempt = rolledBack(() => applyAll(loanId, readings));
    forgetRolledBackSavepoint();
    return { loanId, attempt };
  });
  const fitting = attempts.filter((a) => a.attempt === "walk" || "details" in a.attempt);
  const [only] = fitting;
  if (only?.attempt === "walk" && fitting.length === 1) {
    recordLoanLenderCredit(only.loanId, lender, credit_number);
    return settleKnownLoan(only.loanId, credit);
  }
  if (only && fitting.length === 1) {
    const applied = applyAll(only.loanId, readings);
    if (!("details" in applied)) throw new Error(`loan ${only.loanId} took the lender's readings once and not again: ${applied.reason}`);
    recordLoanLenderCredit(only.loanId, lender, credit_number);
    recordFields(only.loanId, lender, readings);
    takeReadings(credit);
    return applied;
  }
  const byAmount = fitting.length === 0 ? loanOfAmountLent(lender, credit_number, readings) : null;
  if (byAmount != null) {
    recordLoanLenderCredit(byAmount, lender, credit_number);
    return settleKnownLoan(byAmount, credit);
  }
  const tried = attempts.flatMap((a) => (a.attempt !== "walk" && "reason" in a.attempt ? [{ loanId: a.loanId, reason: a.attempt.reason }] : []));
  return sayWhy(credit, waitingReason(readings, tried, fitting.length > 1));
}

/** The loans with typed prepayments and no reading that waits: the walk takes those by themselves. */
function fillTypedPrepayments(): void {
  const loans = db.prepare(`SELECT DISTINCT loan_account_id AS id FROM loan_stated_prepayments ORDER BY loan_account_id`).all() as { id: number }[];
  const waiting = new Set(waitingCreditKeys().map((c) => loanOfLenderCredit(c.lender, c.credit_number)));
  for (const { id } of loans) if (!waiting.has(id)) inSavepoint(() => writeLoanFill(id, planLoanFill(id, [])));
}

/** Tries every waiting reading again: a loan was created, its ledger grew by hand, or a prepayment was confirmed, typed or taken back. */
export function applyWaitingLenderReadings(): void {
  withExpenseLinkSyncDeferred(() =>
    db.transaction(() => {
      const credits = waitingCreditKeys();
      const typed = db.prepare(`SELECT 1 FROM loan_stated_prepayments LIMIT 1`).get() !== undefined;
      if (credits.length === 0 && !typed) return;
      for (const c of credits) settleCredit(c);
      if (typed) fillTypedPrepayments();
      requestExpenseLinkSync();
    })()
  );
}

/** The credits of which a reading on file, waiting or applied, is this loan's. */
export function creditKeysOfLoan(loanId: number): LenderCredit[] {
  const all = db.prepare(`SELECT DISTINCT lender, credit_number FROM mortgage_lender_readings ORDER BY lender, credit_number`).all() as LenderCredit[];
  return all.filter((c) => loanOfLenderCredit(c.lender, c.credit_number) === loanId);
}

/** Whether readings of this loan's lender wait for its ledger. */
export function loanWaitsForItsReadings(loanId: number): boolean {
  return waitingCreditKeys().some((c) => loanOfLenderCredit(c.lender, c.credit_number) === loanId);
}

/** Where the lender's cuotas stop on each loan whose readings wait. */
export function loanFillStop(loanId: number): LoanFillStopDto | null {
  const readings = waitingCreditKeys()
    .filter((c) => loanOfLenderCredit(c.lender, c.credit_number) === loanId)
    .flatMap((c) => waitingLenderReadings(c.lender, c.credit_number));
  return readings.length === 0 ? null : planLoanFill(loanId, readings).stop;
}

/** What a reading can change of the payments on file: their balances and whose they are, and the split of their capital. */
const ledgerFigures = (loanId: number): string =>
  JSON.stringify(db.prepare(`SELECT movement_id, balance_after_minor, balance_derived, balance_stated_by, principal_minor, extra_principal_minor FROM loan_payments WHERE loan_account_id = ? ORDER BY movement_id`).all(loanId));

/** Whether a prepayment a person typed or confirmed came after the last balance the lender stated. */
function typedSinceLendersBalance(loanId: number): boolean {
  for (const row of [...deptoLedgerForLoan(loanId)].reverse()) {
    const source = balanceSourceOf(loanId, row);
    if (source !== "derived" && source !== "person") return false;
    if (isDeptoPrepagoCuota(row.cuota)) return true;
  }
  return false;
}

/** Stores a reading as one that waits. */
function keepReading(kind: ReadingKind, payload: MortgageLenderStatementPayload | MortgageLoanFactsPayload): void {
  db.prepare(
    `INSERT INTO mortgage_lender_readings (lender, credit_number, read_at, kind, payload_json, waiting_reason) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (lender, credit_number, read_at) DO UPDATE SET payload_json = excluded.payload_json, kind = excluded.kind, applied_at = NULL`
  ).run(payload.lender, payload.credit_number, payload.read_at, kind, JSON.stringify(payload), NO_LOAN_ON_FILE);
}

function applyReading(kind: ReadingKind, payload: MortgageLenderStatementPayload | MortgageLoanFactsPayload, reading: LenderReading): MortgageLenderStatementApplyDetails {
  const { lender, credit_number } = reading.payload;
  const credit = { lender, credit_number };
  return db.transaction((): MortgageLenderStatementApplyDetails => {
    const loanId = loanOfLenderCredit(lender, credit_number);
    let direct: MortgageLenderStatementApplyDetails | null = null;
    // A prepayment that waits is placed by the walk, which asks a person where no document proves its capital.
    // One typed since the lender's last balance may be wrong: the walk keeps the reading that says so.
    const pending = loanId != null && (waitingPrepayments(loanId).length > 0 || statedPrepayments(loanId).length > 0 || typedSinceLendersBalance(loanId));
    if (loanId != null && !pending && waitingLenderReadings(lender, credit_number).length === 0) {
      // What it states against the ledger is a conflict, as it always was: nothing waits to explain it.
      const before = ledgerFigures(loanId);
      direct = applyLenderStatementToLoan(reading.payload, loanId, reading.currencies);
      recordFields(loanId, lender, [reading]);
      const listed = reading.facts.prepayments ?? [];
      if (!direct.paid.some((p) => p.outcome === "waiting") && listed.length === 0) {
        // Kept when the ledger took something from it, so that can be taken back (`loanLedgerRework.ts`).
        if (ledgerFigures(loanId) !== before) {
          keepReading(kind, payload);
          takeReadings(credit);
        }
        return direct;
      }
    }
    keepReading(kind, payload);
    const settled = settleCredit(credit);
    requestExpenseLinkSync();
    if ("details" in settled) return settled.details;
    const none = direct ?? { quote: null, paid: [] };
    return loanOfLenderCredit(lender, credit_number) != null ? { ...none, fill_stopped: settled.reason } : { ...none, waiting_for_loan: settled.reason };
  })();
}

export const applyMortgageLenderStatement = (payload: MortgageLenderStatementPayload): MortgageLenderStatementApplyDetails =>
  applyReading("mortgage.lender_statement", payload, readingOfStatement(payload));

export function applyMortgageLoanFacts(payload: MortgageLoanFactsPayload): MortgageLenderStatementApplyDetails {
  const reading = readingOfLoanFacts(payload);
  for (const code of Object.values(reading.currencies)) requireLoadedCurrency(code, "mortgage.loan_facts");
  return applyReading("mortgage.loan_facts", payload, reading);
}

/**
 * Up to when a lender's cuotas are on file (`mortgage_history_on_file`): the last one in the ledger of
 * the loan that is known to be its, or the last one of the readings that wait, once one of
 * them lists the credit from its first cuota. Null: the whole history is still to be taken.
 */
export function mortgageHistoryOnFile({ lender }: MortgageHistoryOnFileRequest): MortgageHistoryOnFileResult {
  const loanId = loanAccountIdForLenderOptional(lender);
  const ledger = loanId == null ? [] : deptoLedgerForLoan(loanId).filter((r) => numericCuota(r.cuota) != null).map((r) => r.occurred_on);
  const paidOn = [...ledger, ...waitingPaidDays(lender)];
  return { paid_through: paidOn.sort().at(-1) ?? null };
}

function waitingPaidDays(lender: string): string[] {
  const readings = waitingLenderReadings(lender);
  if (!readings.some((r) => listsWholeHistory(r.payload))) return [];
  return readings.flatMap((r) => r.payload.history.flatMap((h) => h.paid_on ?? []));
}
