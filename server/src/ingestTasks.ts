/**
 * The server tasks a feeder run asks for (`POST /api/ingest/tasks/<task>`, `contracts/tasks.ts`),
 * run inside the server — the one process that writes the database. Each answers with whether
 * the run's step passes and its report.
 */
import { recheckCardPaymentTies } from "./cards/cardPaymentTies.js";
import { describeForeignCardPayments, pairForeignCardPayments } from "./foreignCardPayments.js";
import { ingestNoticeConditionKey, utilityBillOutcomeAlarms, type IngestKeyedNotices, type IngestTaskName, type IngestTaskResult, type UtilityBillSettlement } from "nw-tracker-contracts";
import { describeAutomaticMirrorSettlement, settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { settleBankTransferNotices } from "./bankTransferNotices.js";
import { settleIncomingWires } from "./incomingWires.js";
import { rolledBack } from "./ingestReceiver.js";
import { settleUtilityBills } from "./utilityBillsApply.js";
import { insertAppMessage } from "./appMessages.js";
import { settleBankDifferences, type BankDifferenceReading } from "./bankDifferenceNotices.js";
import { formatBankBalanceReport, judgeLatestBankAccountBalances } from "./bankAccountBalances.js";
import {
  bankCupoCaptureIssuers,
  formatBankCupoReport,
  judgeLatestBankCupoCapture,
} from "./ccBankCupoCheck.js";
import { ccIssuerBySlug } from "./ccIssuers.js";
import { movementWrite } from "./movementWrites.js";
import { convertCcPaymentMirrors, listCcPaymentMirrorCandidates } from "./ccPaymentMirrors.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { describeParts, judgeOverdueRetiros, settleSplitRetiros } from "./fintualSplitRetiros.js";
import { listOverdueUnconfirmedSyntheticCcPayments } from "./santanderSyntheticCcPayments.js";
import { listOverdueUnconfirmedManualCardPayments } from "./ccManualPayments.js";
import { describeUnlistedRetiro, reportUnlistedDeposits, reportUnlistedRetiros } from "./retiroUnlistedCondition.js";
import { checkMortgageCardMatches } from "./mortgagePaymentCardMatch.js";
import { settleDepositTieConditions } from "./depositLineTies.js";
import { settleHistoryGaps } from "./historyGapsSettle.js";
import { runLedgerIntegrityCheck } from "./ledgerIntegrity.js";
import { settleWithdrawalAnswerConditions } from "./withdrawalAnswers.js";
import { settleTermDeposits } from "./termDeposits.js";
import { createContribucionesBillsFromPayments } from "./contribucionesAutoBills.js";

/** `alarms`: `utility_bills_settle` only (absent = true). `recheck_issuer`: `cc_bank_cupo_check` only. */
type TaskOptions = { dry_run: boolean; recheck: boolean; recheck_issuer?: string; alarms?: boolean };

/** Whether the bank check judges `issuer`'s latest reading again (`recheck`: every bank's; `recheck_issuer`: that one's). */
function rechecksIssuer(o: TaskOptions, issuer: string): boolean {
  return o.recheck || o.recheck_issuer === issuer;
}
type TaskOutcome = Omit<IngestTaskResult, "task">;

/**
 * Checking↔card payment mirrors (`ccPaymentMirrors.ts`): convert every unblocked pair. The matcher
 * is fail-closed (exact amount, ±4-day nearest date, ambiguity blocks both sides); the transfer
 * takes the card's credit date and the debit keeps its bank posting.
 */
function ccPaymentMirrors(o: TaskOptions): TaskOutcome {
  const report = describeForeignCardPayments(pairForeignCardPayments({ dryRun: o.dry_run }));
  const candidates = listCcPaymentMirrorCandidates();
  if (candidates.length === 0) return { ok: true, report: [...report, "No CC payment mirror candidates."] };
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
 * Card payments synthesized from a receipt whose debit is missing from the paying account's bank
 * documents although they cover its posting window, and card payments entered by hand whose card
 * line no bank listing confirmed.
 */
function syntheticCcPaymentsCheck(o: TaskOptions): TaskOutcome {
  const today = chileCalendarTodayYmd();
  const overdue = listOverdueUnconfirmedSyntheticCcPayments(today);
  const manual = listOverdueUnconfirmedManualCardPayments(today);
  if (!o.dry_run) recheckCardPaymentTies();
  if (overdue.length === 0 && manual.length === 0) {
    return { ok: true, report: ["No synthesized or hand-entered card payment is overdue."] };
  }
  return {
    ok: false,
    report: [
      ...overdue.map(
        (o) =>
          `⚠ synthesized card payment movement ${o.movement_id} (paid ${o.paid_on} from «${o.paid_from_account}», ` +
          `$${o.amount_clp}): the bank's documents of that account cover through ${o.deadline ?? o.paid_on} and none ` +
          `lists the debit its receipt describes; verify «${o.paid_from_account}» and delete the transfer if the money never left`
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

/**
 * Retiros written from their mail that no bank document lists although those cover their posting days.
 * One the bank received in parts takes those credits first: a ledger written before that rule holds both.
 * What is left is a condition each (`retiroUnlistedCondition.ts`), not a failed step.
 */
function syntheticRetirosCheck(o: TaskOptions): TaskOutcome {
  const split = o.dry_run ? judgeOverdueRetiros().split : settleSplitRetiros();
  const { unlisted } = judgeOverdueRetiros();
  const report = split.map((r) => `retiro of ${r.paid_on} (movement ${r.movement_id}) ${o.dry_run ? "would become" : "is now"} ${describeParts(r)}`);
  if (!o.dry_run) reportUnlistedRetiros(unlisted);
  const missing = [...unlisted.map(describeUnlistedRetiro), ...reportUnlistedDeposits(chileCalendarTodayYmd(), o.dry_run)];
  if (missing.length === 0) return { ok: true, report: [...report, "No transfer written from a broker's mail is missing from the bank's documents."] };
  return { ok: true, report: [...report, ...missing.map((m) => `⚠ ${m}`)] };
}

const CUPO_TITLE = "Credit card bank cupo";

/** A judged verdict states its difference. */
function requireDiff(diff: number | null, snapshotId: number): number {
  if (diff == null) throw new Error(`cc_bank_cupo_checks: the judged verdict of snapshot ${snapshotId} states no difference`);
  return diff;
}

/**
 * The bank's own cupo utilizado per card and currency (the latest product summary) against what
 * the app says each card owes. Runs after the movements were read (nightly, and an hourly balance
 * poll that found a difference), so a mismatch here is one the bank's listing did not explain: it
 * opens a condition per card and currency, notified as `bankDifferenceNotices.ts` rules; the report
 * goes to the log (import sync). The step fails only when the latest feed carried no summary.
 * A capture an earlier run already judged is reported again but raises nothing.
 */
function ccBankCupoCheck(o: TaskOptions): TaskOutcome {
  if (o.recheck_issuer !== undefined && ccIssuerBySlug(o.recheck_issuer) === null) {
    throw new Error(`cc_bank_cupo_check: unknown issuer to recheck: ${o.recheck_issuer}`);
  }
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
  const run = judgeLatestBankCupoCapture({ issuer, recheck: rechecksIssuer(o, issuer) });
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
  const readings = run.verdicts.flatMap((v): BankDifferenceReading[] =>
    v.status === "indeterminate"
      ? []
      : [
          {
            account_id: v.snapshot.account_id,
            currency: v.snapshot.currency,
            observed_at: v.snapshot.observed_at,
            status: v.status,
            diff: requireDiff(v.diff, v.snapshot.id),
            fresh: v.fresh,
          },
        ]
  );
  settleBankDifferences("cupo", readings, (accountId) =>
    formatBankCupoReport(run.verdicts.filter((v) => v.snapshot.account_id === accountId), accountName)
  );
  return {
    ok: true,
    report: [report, ...(fresh ? [] : [`\n(${run.capture.source_file} was already judged — nothing new to report)`])],
  };
}

const BALANCE_TITLE = "Bank account balance";

/**
 * The balance the bank states for each declared deposit account (`bankAccountBalances.ts`) against
 * its ledger. Runs inside the cupo check step: both read the same product summary of the same
 * session. A mismatch opens a condition per account and currency, notified like the cupo check's
 * (`bankDifferenceNotices.ts`); the report is a log.
 */
function bankAccountBalanceCheck(o: TaskOptions): TaskOutcome {
  const verdicts = judgeLatestBankAccountBalances({ recheck: (issuer) => rechecksIssuer(o, issuer) });
  const report = formatBankBalanceReport(verdicts);
  const fresh = verdicts.some((v) => v.fresh);
  if (fresh) insertAppMessage("log", BALANCE_TITLE, report);
  settleBankDifferences(
    "balance",
    verdicts.map((v) => ({
      account_id: v.account_id,
      currency: v.currency,
      observed_at: v.observed_at,
      status: v.status,
      diff: v.diff,
      fresh: v.fresh,
    })),
    (accountId) => formatBankBalanceReport(verdicts.filter((v) => v.account_id === accountId))
  );
  return { ok: true, report: [report, ...(fresh || verdicts.length === 0 ? [] : ["(already judged — nothing new)"])] };
}

/**
 * Contribuciones bills from the Tesorería payments (`contribucionesAutoBills.ts`). A payment left
 * for a person is a keyed notice, never a failed step; the rest is the log.
 */
function contribucionesBills(o: TaskOptions): TaskOutcome {
  const results = createContribucionesBillsFromPayments({ todayYmd: chileCalendarTodayYmd(), dryRun: o.dry_run });
  const describe = (r: (typeof results)[number]) => `${r.purchase_on ?? r.bill_month} ${r.merchant ?? r.purchase_key} $${r.amount_clp}`;
  // Each payment left for a person is a keyed notice for as long as it stays one (every run judges
  // them all), so it is one notification, resolved once the payment is linked, refused or out of reach.
  const keyed_notices: IngestKeyedNotices = {
    families: ["contribuciones-unfiled"],
    notices: results
      .filter((r) => r.needs_person)
      .map((r) => {
        if (r.flow_id == null) throw new Error(`contribuciones: the payment ${r.purchase_key} left for a person has no flow`);
        return { key: ingestNoticeConditionKey("contribuciones-unfiled", String(r.flow_id)), text: `Contribuciones: ${describe(r)} not filed — ${r.skipped}` };
      }),
  };
  const judged = o.dry_run ? {} : { keyed_notices };
  if (results.length === 0) return { ok: true, report: ["No new Tesorería payment."], ...judged };
  const report = results.map((r) => {
    if (r.skipped != null) return `  ${describe(r)} [not filed: ${r.skipped}]`;
    const what = `  ${describe(r)} → ${r.place_slug} cuota ${r.bill_month}`;
    return o.dry_run ? `${what} [would write the bill]` : `${what} [bill #${r.expense_entry_id} written]`;
  });
  return { ok: true, report, ...judged };
}

/**
 * A settle task runs in the transaction shape a send's handler gets from the receiver: one
 * IMMEDIATE transaction, rolled back on a dry run (process caches are bypassed inside it, so a
 * reload after a write sees the write, and nothing a dry run read outlives it). A settle that wrote
 * ends with the expense link sync, inside that transaction, as a document does.
 */
function inTaskTransaction<T>(o: TaskOptions, fn: () => T): T {
  const write = () => movementWrite(fn);
  return o.dry_run ? rolledBack(write) : db.transaction(write).immediate();
}

/** The task's outcome: failed exactly when `problems` has a line; `inserted` = what it wrote (left out on a dry run). */
function settleOutcome(report: string[], problems: string[], inserted: number, o: TaskOptions): TaskOutcome {
  const lines = o.dry_run ? ["(dry run: nothing was written)", ...report] : report;
  const written = o.dry_run ? {} : { inserted };
  return problems.length === 0 ? { ok: true, report: lines, ...written } : { ok: false, report: lines, problems, ...written };
}

/**
 * Transfer notices (`bankTransferNotices.ts`) over what is stored, without a send: every pairing
 * rebuilt against the bank rows now in, movements written for fresh notices no bank row lists yet,
 * paired rows re-dated to the mail's day; then the moves between own accounts are judged by them
 * (`automaticMirrorSettle.ts`). Fails on a mail-written movement no feed listed by its
 * deadline or a re-date another document disagrees with (the mail step only prints what its send's
 * settle found: this task, after it in every run, is where it fails). `inserted` = movements written.
 */
function transferNoticesSettle(o: TaskOptions): TaskOutcome {
  const { s, ownMoves } = inTaskTransaction(o, () => ({ s: settleBankTransferNotices(chileCalendarTodayYmd()), ownMoves: settleAutomaticMirrorPairs() }));
  const report = [`${s.paired} notice(s) paired with a bank row; unpaired ${JSON.stringify(s.unpaired)}`];
  for (const l of describeAutomaticMirrorSettlement(ownMoves)) report.push(`  ${l}`);
  for (const a of s.ambiguous.slice(0, 20)) report.push(`  ambiguous: ${a}`);
  for (const w of s.synthesized) report.push(`  movement written from the mail: ${w.movement_id}, ${w.date} $${w.amount} on account ${w.account_id}`);
  for (const r of s.redated) report.push(`  re-dated to the mail's day: movement ${r.movement_id}, ${r.from} → ${r.to} (bank day kept as posting)`);
  for (const k of s.redate_skipped) report.push(`  left on ${k.occurred_on} (mailed ${k.mail_day}): movement ${k.movement_id} — ${k.reason}`);
  const problems = [
    ...s.overdue.map(
      (d) => `movement ${d.movement_id} ($${d.amount}, mailed ${d.date}) written from its transfer mail: no bank feed has listed it by ${d.deadline}`
    ),
    ...s.redate_conflicts.map(
      (c) => `movement ${c.movement_id} is dated ${c.occurred_on} by another document, its transfer mail says ${c.mail_day}`
    ),
  ];
  return settleOutcome([...report, ...problems.map((p) => `⚠ ${p}`)], problems, s.synthesized.length, o);
}

/**
 * Dollar withdrawals booked from mail (`incomingWires.ts`) over what is stored: every request a
 * stored wire pays, then the requests' pending arrivals. Fails on a request 3 days past its pay day
 * with no wire (the mail step only prints it). `inserted` = transfers booked now.
 */
function incomingWiresSettle(o: TaskOptions): TaskOutcome {
  const { bookings: r, pending_arrivals: a } = inTaskTransaction(o, () => settleIncomingWires(chileCalendarTodayYmd()));
  const report: string[] = [];
  for (const b of r.booked) {
    const money = `${b.value_date} ${b.currency.toUpperCase()} ${b.net_amount}`;
    const what = b.already_in_ledger
      ? `already in the ledger as movement ${b.transfer_movement_id}`
      : o.dry_run
        ? `would write ${money} ${b.from_account_id} → ${b.to_account_id}`
        : `movement written from the mail: ${b.transfer_movement_id}, ${money} on account ${b.to_account_id}`;
    report.push(`  wire: ${what}; fee ${b.fee_amount}${b.fee_movement_id != null ? ` (movement ${b.fee_movement_id})` : ""}`);
  }
  for (const w of r.waiting) if (!w.overdue) report.push(`  waiting: withdrawal of ${w.net_amount} due ${w.due_on} — no wire mail yet`);
  for (const u of r.unmatched) {
    report.push(`  unmatched wire: ${u.value_date} ${u.amount} into account ${u.account_id ?? "?"} — no withdrawal request pays it`);
  }
  for (const x of r.ambiguous) report.push(`  ambiguous: ${x}`);
  for (const l of a.landed) report.push(`  pending arrival ${l.id} landed on movement ${l.movement_id ?? "?"}`);
  for (const l of a.late_notified) report.push(`  pending arrival ${l.id} expected ${l.expected_on}: late, notified`);
  const problems = r.waiting
    .filter((w) => w.overdue)
    .map((w) => `withdrawal request ${w.request_message_id} of ${w.net_amount} due ${w.due_on}: no wire mail 3 days past its pay day`);
  if (report.length === 0 && problems.length === 0) report.push("No withdrawal request waiting and no wire unpaired.");
  const booked = r.booked.filter((b) => !b.already_in_ledger).length;
  return settleOutcome([...report, ...problems.map((p) => `⚠ ${p}`)], problems, booked, o);
}

/**
 * Utility bills (`utilityBillsApply.ts`) over what is stored: every unsettled bill followed to the
 * charge that paid it, and gastos comunes payments no statement accounts for listed. Fails on a
 * conflict or an overdue bill issued in the last `UTILITY_BILL_OVERDUE_ALARM_DAYS` days
 * (`utilityBillOutcomeAlarms`); with `alarms: false` (the hourly poll) only on a conflict. The mail
 * step only prints what its send's settle found. `inserted` = bill rows created or filled.
 */
function utilityBillsSettle(o: TaskOptions): TaskOutcome {
  const today = chileCalendarTodayYmd();
  const s = inTaskTransaction(o, () => settleUtilityBills({ todayYmd: today }));
  const describe = (b: UtilityBillSettlement["bills"][number]) =>
    `${b.issued_on} ${b.provider} ${b.bill_number} $${b.amount}: ${b.outcome}` +
    `${b.place ? ` · ${b.place} ${b.bill_month}` : ""}${b.expense_entry_id != null ? ` · bill row ${b.expense_entry_id}` : ""}` +
    `${b.message ? ` — ${b.message}` : ""}`;
  const report = s.bills.map((b) => `  ${describe(b)}`);
  for (const u of s.unbilled_hoa_payments) {
    report.push(`  NO STATEMENT for a gastos comunes payment: ${u.day} $${u.amount} ${u.merchant ?? u.purchase_key} (${u.place})`);
  }
  if (report.length === 0) report.push("No utility bill waiting for its charge.");
  // Without alarms (the hourly poll) only a conflict fails; an overdue bill stays in the report.
  const fails = (b: UtilityBillSettlement["bills"][number]) => (o.alarms === false ? b.outcome === "conflict" : utilityBillOutcomeAlarms(b, today));
  const problems = s.bills.filter(fails).map(describe);
  const filed = s.bills.filter((b) => b.outcome === "created" || b.outcome === "filled").length;
  return settleOutcome(report, problems, filed, o);
}

/**
 * Term deposits (`termDeposits.ts`) over what is stored: marked through today, and closed when the
 * checking credit that paid one landed or a deposit that does not renew matured. `inserted` = rows
 * written, restated or removed.
 */
function termDepositsSettle(o: TaskOptions): TaskOutcome {
  const s = inTaskTransaction(o, () => settleTermDeposits(chileCalendarTodayYmd()));
  const report = [`${s.rows_changed} term-deposit row(s) changed`];
  if (s.covered.length > 0) report.push(`  not booked, the account already had rows from their day on: ${s.covered.join(", ")}`);
  for (const n of s.awaiting_payout) report.push(`  deposit ${n}: past its stated end, no payout seen — still counted at the last amount the bank stated`);
  for (const a of s.added_before.filter((x) => x.paid_on == null)) report.push(`  deposit ${a.deposit_number}: placed on ${a.from} with no checking debit on file — booked as an opening balance`);
  for (const d of s.open_differences) report.push(`  deposit ${d.deposit_number}: renewed on ${d.on} for ${d.principal}, not for the ${d.payout} it had reached, with no checking line of the difference on file`);
  return settleOutcome(report, [], s.rows_changed, o);
}

/**
 * The ledger's own invariants (`ledgerIntegrity.ts`): every finding is a keyed notification and a
 * notice; the step passes (the findings are history, plan §8 Q10). A section that throws fails it,
 * the other sections' findings still settled.
 */
function ledgerIntegrityCheck(o: TaskOptions): TaskOutcome {
  // The answers a write undid without settling them itself (one outside `movementWrite`), and the deposits that wait for one.
  const undone = inTaskTransaction(o, () => [...settleWithdrawalAnswerConditions(), ...settleDepositTieConditions()]);
  const accountsWithGaps = inTaskTransaction(o, settleHistoryGaps);
  const r = runLedgerIntegrityCheck({ dryRun: o.dry_run });
  const report = r.sections.map(
    (s) => `${s.section}: ${s.checked} checked, ${s.findings.length === 0 ? "clean" : `${s.findings.length} finding(s)`}`
  );
  const notices = r.sections.flatMap((s) => s.findings.map((f) => `${f.title} (${f.key}): ${f.body}`));
  report.push(`history gaps: ${accountsWithGaps} account(s) with missing history`);
  for (const n of notices) report.push(`  ${n}`);
  if (r.raised.length + undone.length > 0) report.push(`raised: ${[...undone, ...r.raised].join(", ")}`);
  if (r.resolved.length > 0) report.push(`resolved: ${r.resolved.join(", ")}`);
  const lines = o.dry_run ? ["(dry run: nothing was raised or resolved)", ...report] : report;
  const withNotices = notices.length > 0 ? { notices } : {};
  if (r.failed.length > 0) return { ok: false, report: lines, problems: r.failed.map((f) => `section could not run — ${f}`), ...withNotices };
  return { ok: true, report: lines, ...withNotices };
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
  synthetic_retiros_check: syntheticRetirosCheck,
  cc_bank_cupo_check: bankSummaryChecks,
  mortgage_card_match_check: () => checkMortgageCardMatches(),
  ledger_integrity_check: ledgerIntegrityCheck,
  contribuciones_bills: contribucionesBills,
  transfer_notices_settle: transferNoticesSettle,
  incoming_wires_settle: incomingWiresSettle,
  utility_bills_settle: utilityBillsSettle,
  term_deposits_settle: termDepositsSettle,
};

export function runIngestTask(task: IngestTaskName, o: TaskOptions): IngestTaskResult {
  return { task, ...INGEST_TASKS[task](o) };
}
