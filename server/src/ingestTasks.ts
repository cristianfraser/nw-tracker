/**
 * The server tasks a feeder run asks for (`POST /api/ingest/tasks/<task>`, `contracts/tasks.ts`),
 * run inside the server — the one process that writes the database. Each answers with whether
 * the run's step passes and its report.
 */
import type { IngestTaskName, IngestTaskResult } from "nw-tracker-contracts";
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { formatBankBalanceReport, judgeLatestBankAccountBalances } from "./bankAccountBalances.js";
import {
  bankCupoCaptureIssuers,
  formatBankCupoReport,
  judgeLatestBankCupoCapture,
  previousBankCupoVerdict,
} from "./ccBankCupoCheck.js";
import { ccIssuerBySlug } from "./ccIssuers.js";
import { convertCcPaymentMirrors, listCcPaymentMirrorCandidates } from "./ccPaymentMirrors.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { listOverdueUnconfirmedSyntheticCcPayments } from "./santanderSyntheticCcPayments.js";
import { listOverdueUnconfirmedManualCardPayments } from "./ccManualPayments.js";
import { checkMortgageCardMatches } from "./mortgagePaymentCardMatch.js";
import { createContribucionesBillsFromPayments } from "./contribucionesAutoBills.js";

type TaskOptions = { dry_run: boolean; recheck: boolean };
type TaskOutcome = Omit<IngestTaskResult, "task">;

/**
 * Checking↔card payment mirrors (`ccPaymentMirrors.ts`): convert every unblocked pair. The matcher
 * is fail-closed (exact amount, ±4-day nearest date, ambiguity blocks both sides); the transfer
 * takes the card's credit date and the debit keeps its bank posting.
 */
function ccPaymentMirrors(o: TaskOptions): TaskOutcome {
  const candidates = listCcPaymentMirrorCandidates();
  if (candidates.length === 0) return { ok: true, report: ["No CC payment mirror candidates."] };
  const report: string[] = [];
  const auto = candidates.filter((c) => !c.blocked);
  for (const c of candidates) {
    const state = c.blocked ? `[blocked: ${c.blocked_reason}]` : o.dry_run ? "[would convert]" : "[converting]";
    report.push(
      `  cargo ${c.out.occurred_on} ${String(c.out.amount_clp).padStart(12)} (${c.out.account_name})` +
        ` ↔ abono ${c.evidence.pago_iso} (${c.evidence.cc_account_name}, ${c.evidence.label})` +
        ` skew ${c.skew_days}d ${state}`
    );
  }
  if (o.dry_run || auto.length === 0) {
    report.push(`\n${auto.length} convertible candidate(s).${o.dry_run ? " Re-run without --dry-run to convert." : ""}`);
    return { ok: true, report };
  }
  const { converted } = convertCcPaymentMirrors(
    auto.map((c) => ({
      out_movement_id: c.out.movement_id,
      statement_line_id: c.evidence.statement_line_id,
      statement_id: c.evidence.statement_id,
    }))
  );
  report.push(`\nConverted ${converted.length} pago_tarjeta transfer(s).`);
  return { ok: true, report };
}

/**
 * Card payments synthesized from a receipt whose checking debit no bank feed listed by the
 * deadline, and card payments entered by hand whose card line no bank listing confirmed.
 */
function syntheticCcPaymentsCheck(): TaskOutcome {
  const today = chileCalendarTodayYmd();
  const overdue = listOverdueUnconfirmedSyntheticCcPayments(today);
  const manual = listOverdueUnconfirmedManualCardPayments(today);
  if (overdue.length === 0 && manual.length === 0) {
    return { ok: true, report: ["No synthesized or hand-entered card payment is overdue."] };
  }
  return {
    ok: false,
    report: [
      ...overdue.map(
        (o) =>
          `⚠ synthesized card payment movement ${o.movement_id} (paid ${o.paid_on}, $${o.amount_clp}) has no bank ` +
          `listing by ${o.deadline ?? o.paid_on} — the debit its receipt describes never appeared in any bank ` +
          `feed; verify the checking account and delete the transfer if the money never left`
      ),
      ...manual.map(
        (m) =>
          `⚠ hand-entered card payment ${m.manual_payment_id} (movement ${m.transfer_movement_id}, card ` +
          `${m.card_account_id}, ${m.amount} ${m.currency} paid ${m.paid_on}) has no bank listing by ` +
          `${m.deadline ?? m.paid_on} — no card line confirmed it; check the card's movements`
      ),
    ],
  };
}

const CUPO_TITLE = "Credit card bank cupo";
/** The notification a balance that stays off after its movements were read raises. */
export const DIFFERS_TITLE = "Bank balance differs from the app";

/** The condition a card's cupo in one currency differing from the app reports; an agreeing check resolves it. */
export function bankCupoConditionKey(accountId: number, currency: string): string {
  return `bank-cupo:${accountId}:${currency}`;
}

/** The condition a deposit account's balance in one currency differing from the app reports. */
export function bankBalanceConditionKey(accountId: number, currency: string): string {
  return `bank-balance:${accountId}:${currency}`;
}

/**
 * A fresh mismatch is a new one when the latest earlier observation of the same product agreed, or
 * disagreed by another amount: one notification per difference, not one per hour it lasts.
 */
function isNewMismatch(diff: number | null, previous: { status: string; diff: number | null } | null): boolean {
  return previous == null || previous.status !== "mismatch" || previous.diff !== diff;
}

/**
 * The bank's own cupo utilizado per card and currency (the latest product summary) against what
 * the app says each card owes. Runs after the movements were read (nightly, and an hourly balance
 * poll that found a difference), so a mismatch here is one the bank's listing did not explain: it
 * raises a notification per card and currency — once per difference — under
 * {@link bankCupoConditionKey}, open until a check finds that card and currency agreeing again; the
 * report goes to the log (import sync). The step fails only when the latest feed carried no summary.
 * A capture an earlier run already judged is reported again but raises nothing.
 */
function ccBankCupoCheck(o: TaskOptions): TaskOutcome {
  const issuers = bankCupoCaptureIssuers();
  if (issuers.length === 0) return { ok: true, report: ["No bank cupo captured yet — the fetcher records it from 2026-09-27 on."] };
  // Each issuer's latest capture on its own (two banks posting hourly must not hide each other).
  const outcomes = issuers.map((issuer) => ccBankCupoCheckForIssuer(issuer, o));
  return { ok: outcomes.every((x) => x.ok), report: outcomes.flatMap((x, i) => (i === 0 ? x.report : ["", ...x.report])) };
}

function ccBankCupoCheckForIssuer(issuer: string, o: TaskOptions): TaskOutcome {
  const accountName = (accountId: number): string =>
    (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string } | undefined)?.name ??
    `account ${accountId}`;
  const brand = ccIssuerBySlug(issuer)?.display_brand ?? issuer;
  const run = judgeLatestBankCupoCapture({ issuer, recheck: o.recheck });
  if (!run.capture) return { ok: true, report: [`No ${brand} bank cupo captured yet.`] };
  if (run.capture_error != null) {
    const body = `The latest ${brand} feed (${run.capture.source_file}) carried no cupo summary: ${run.capture_error}`;
    if (run.capture.already_checked) return { ok: true, report: [body, "(already reported — nothing new)"] };
    insertAppMessage("log", CUPO_TITLE, body);
    return { ok: false, report: [body] };
  }
  const report = formatBankCupoReport(run.verdicts, accountName);
  const fresh = run.verdicts.some((v) => v.fresh);
  if (fresh) insertAppMessage("log", CUPO_TITLE, report);
  const newMismatches = run.verdicts.filter(
    (v) => v.fresh && v.status === "mismatch" && isNewMismatch(v.diff, previousBankCupoVerdict(v.snapshot))
  );
  for (const v of newMismatches) {
    insertAppMessage(
      "notification",
      DIFFERS_TITLE,
      formatBankCupoReport([v], accountName),
      { conditionKey: bankCupoConditionKey(v.snapshot.account_id, v.snapshot.currency) }
    );
  }
  for (const v of run.verdicts) {
    if (v.status === "ok") resolveAppMessages(bankCupoConditionKey(v.snapshot.account_id, v.snapshot.currency));
  }
  return {
    ok: true,
    report: [report, ...(fresh ? [] : [`\n(${run.capture.source_file} was already judged — nothing new to report)`])],
  };
}

const BALANCE_TITLE = "Bank account balance";

/**
 * The balance the bank states for each declared deposit account (`bankAccountBalances.ts`) against
 * its ledger. Runs inside the cupo check step: both read the same product summary of the same
 * session. A mismatch notifies once per difference per account and currency, like the cupo check,
 * under {@link bankBalanceConditionKey}, resolved by a check that finds it agreeing; the report is a log.
 */
function bankAccountBalanceCheck(o: TaskOptions): TaskOutcome {
  const verdicts = judgeLatestBankAccountBalances({ recheck: o.recheck });
  const report = formatBankBalanceReport(verdicts);
  const fresh = verdicts.some((v) => v.fresh);
  if (fresh) insertAppMessage("log", BALANCE_TITLE, report);
  const newMismatches = verdicts.filter((v) => v.fresh && v.status === "mismatch" && isNewMismatch(v.diff, v.previous));
  for (const v of newMismatches) {
    insertAppMessage("notification", DIFFERS_TITLE, formatBankBalanceReport([v]), {
      conditionKey: bankBalanceConditionKey(v.account_id, v.currency),
    });
  }
  for (const v of verdicts) {
    if (v.status === "ok") resolveAppMessages(bankBalanceConditionKey(v.account_id, v.currency));
  }
  return { ok: true, report: [report, ...(fresh || verdicts.length === 0 ? [] : ["(already judged — nothing new)"])] };
}

/**
 * Contribuciones bills from the Tesorería payments (`contribucionesAutoBills.ts`). A payment left
 * for a person is a notice (the run message lists it), never a failed step; the rest is the log.
 */
function contribucionesBills(o: TaskOptions): TaskOutcome {
  const results = createContribucionesBillsFromPayments({ todayYmd: chileCalendarTodayYmd(), dryRun: o.dry_run });
  if (results.length === 0) return { ok: true, report: ["No new Tesorería payment."] };
  const describe = (r: (typeof results)[number]) => `${r.purchase_on ?? r.bill_month} ${r.merchant ?? r.purchase_key} $${r.amount_clp}`;
  const report = results.map((r) => {
    if (r.skipped != null) return `  ${describe(r)} [not filed: ${r.skipped}]`;
    const what = `  ${describe(r)} → ${r.place_slug} cuota ${r.bill_month}`;
    return o.dry_run ? `${what} [would write the bill]` : `${what} [bill #${r.expense_entry_id} written]`;
  });
  const notices = results.filter((r) => r.notice).map((r) => `Contribuciones: ${describe(r)} not filed — ${r.skipped}`);
  return { ok: true, report, ...(notices.length > 0 ? { notices } : {}) };
}

/** The card cupo check and the deposit-account balance check: one product summary, one step. */
function bankSummaryChecks(o: TaskOptions): TaskOutcome {
  const cupo = ccBankCupoCheck(o);
  const balances = bankAccountBalanceCheck(o);
  return { ok: cupo.ok && balances.ok, report: [...cupo.report, "", ...balances.report] };
}

export const INGEST_TASKS: Readonly<Record<IngestTaskName, (o: TaskOptions) => TaskOutcome>> = {
  cc_payment_mirrors: ccPaymentMirrors,
  synthetic_cc_payments_check: syntheticCcPaymentsCheck,
  cc_bank_cupo_check: bankSummaryChecks,
  mortgage_card_match_check: () => checkMortgageCardMatches(),
  contribuciones_bills: contribucionesBills,
};

export function runIngestTask(task: IngestTaskName, o: TaskOptions): IngestTaskResult {
  return { task, ...INGEST_TASKS[task](o) };
}
