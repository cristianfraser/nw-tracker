import type { IngestRunRequest, LiderFetchOutcome, SantanderFetchOutcome } from "nw-tracker-contracts";
import { ATOMS as A, runAtom } from "./atoms.js";
import { runLiderFetchAndImport } from "./liderState.js";
import { applyOrReport, runMetlifeRead, settleStep } from "./molecules.js";
import type { StepRunner } from "./steps.js";

/**
 * The daily poll (22:00: the bank sessions and every import). The server decided that it runs now
 * (22:00, or the first moment after a wake); nothing here second-guesses that. Gates read the
 * steps' results (`StepResult`): the AFC cartola mails staged, the broker mail naming Racional.
 * The steps themselves are the atoms of `atoms.ts`; this file owns their order and gates.
 */

export type DailyPollOptions = {
  dryRun: boolean;
  /** NW_TRACKER_STATEMENT_JSON_APPLY=1: write the facturaciones no PDF owns. */
  statementJsonApply: boolean;
  /** NW_TRACKER_FINTUAL_APPLY=1: Fintual mail movements and Acciones breakdowns write. */
  fintualApply: boolean;
  /** NW_TRACKER_RACIONAL_APPLY=1: Racional mail movements and the crawl import write. */
  racionalApply: boolean;
  /** The server's request to read AFP UNO's certificates tonight, and why; null = not tonight. */
  afpUnoFetch: { reason: string } | null;
  /** NW_TRACKER_AFP_UNO_APPLY=1: the certificates' missing rows are written. */
  afpUnoApply: boolean;
  /**
   * The server's request to read the AFC (balance + certificate) tonight, and why; null = not
   * tonight — unless a cartola mail was staged this run, which is read whatever the server said.
   * `expected_period`: the payroll month whose contribution the read looks for; `overdue` fails
   * the step when the certificate still lacks it.
   */
  afcFetch: { reason: string; expected_period?: string | null; overdue?: boolean } | null;
  /** NW_TRACKER_AFC_APPLY=1: the certificate's missing contributions and the cartolas' true-ups are written. */
  afcApply: boolean;
  /** The server's request to import the payslips tonight (reading the payroll portal first when
   *  `fetch`, for `period`), and why; null = not tonight — unless a payslip mail was staged this
   *  run, which is imported whatever the server said. */
  payslips: { fetch: boolean; reason: string; period: string | null } | null;
  /** The server's request to read MetLife's portal tonight (`quote` | `posted`), or null. */
  metlifeRead: IngestRunRequest["metlife_read"];
  /** Keep a Lider read the moment it was tried (`recordLiderFetch`). */
  recordLiderFetch: (outcome: LiderFetchOutcome) => void;
};

export type DailyPollResult = { santander: SantanderFetchOutcome | null; lider: LiderFetchOutcome | null };

export async function runDailyPoll(x: StepRunner, o: DailyPollOptions): Promise<DailyPollResult> {
  let santander: SantanderFetchOutcome | null = null;
  let afcCartolasSaved = 0;
  let payslipMailsSaved = 0;

  // 1. Santander web session — daily movements (card + checking) plus the facturación JSON.
  if (o.dryRun) {
    x.note("=== (dry run) skipping fetch:santander");
  } else {
    const fetched = await runAtom(x, A.santanderSession, "full");
    santander = { mode: "nightly", outcome: fetched.ok ? "ok" : "failed", note: null };
  }

  // 1b–1e. Documents out of Gmail: Santander's monthly PDFs, Lider boletas, the BCI Lider
  // statement, Fintual's Acciones documents, Apple's receipts and subscription notices, the AFC's
  // cartolas, the employer's payslips. Ledger-keyed, so a no-op except when mail landed.
  for (const atom of [A.santanderDocs, A.liderBoletas, A.liderStatements, A.fintualDocs, A.appleMailFetch, A.afcCartolas, A.bukPayslipMails]) {
    const r = await runAtom(x, atom, o.dryRun ? "dry" : "run");
    if (o.dryRun) continue;
    if (atom === A.afcCartolas) afcCartolasSaved = r.result.staged ?? 0;
    if (atom === A.bukPayslipMails) payslipMailsSaved = r.result.staged ?? 0;
  }

  // 2. Inbox pipeline.
  await runAtom(x, A.inbox, o.dryRun ? "dry" : "run");

  // 2b. After a parser change: what the current parser would read differently in the statements
  // accepted under an earlier one. Fails (once per parser version) naming each statement; nothing
  // is imported from it — `audit:cc-parse -- --adopt` takes the new readings.
  if (!o.dryRun) await runAtom(x, A.parserAudit, "run");

  // 3. The card movements step 1 staged; 3a Lider BCI's card listing (its own session, fetched and
  // imported here); 3b the second payment-mirror pass (a same-day payment's card evidence only
  // lands with the feeds); 3c the banks' own cupos against the app's.
  let lider: LiderFetchOutcome | null = null;
  if (o.dryRun) {
    await runAtom(x, A.santanderMovements, "dry");
    await runAtom(x, A.checkingUsdMovements, "dry");
    await runLiderFetchAndImport(x, "nightly", { dryRun: true, record: o.recordLiderFetch });
    await runAtom(x, A.ccPaymentMirrors, "dry");
    await runAtom(x, A.contribucionesBills, "dry");
  } else {
    await runAtom(x, A.santanderMovements, "run");
    // The dollar account's capture from the same session: confirms its ledger rows, inserts nothing.
    await runAtom(x, A.checkingUsdMovements, "run");
    lider = (await runLiderFetchAndImport(x, "nightly", { dryRun: false, record: o.recordLiderFetch })).outcome;
    await runAtom(x, A.ccPaymentMirrors, "run");
    // A Tesorería payment the feed just listed in a due month is the property's contribuciones cuota.
    await runAtom(x, A.contribucionesBills, "run");
    await runAtom(x, A.ccBankCupoCheck, "run");
    // The mortgage cuota in the ledger against the card line that paid it (the feed just
    // imported): either side waiting past its deadline fails.
    await runAtom(x, A.mortgageCardMatch, "run");
  }

  // 3c'. Santander's transfer mails (new since the last run, plus pending): who each checking transfer went to or came
  // from (the checking rows of the day are in by now; a later row pairs on a later night).
  await runAtom(x, A.transferMails, o.dryRun ? "dry" : "run");
  // The same pairing over what is stored, whether or not a mail was sent: every notice against the
  // bank rows now in (card feed, checking listing and cartolas above), mail-written movements no feed
  // confirmed, re-dates; then the dollar wires a stored notice pays, and requests past their pay day.
  await settleStep(x, o.dryRun, A.transferNoticesSettle);
  await settleStep(x, o.dryRun, A.incomingWiresSettle);

  // 3c''. Payment processors' receipts (Flow, Pago Fácil): who a «PAGOS.FLOW.CL» / «PAGO FACIL»
  // charge actually paid. The card lines they pair with are in by now.
  await runAtom(x, A.paymentReceiptMails, o.dryRun ? "dry" : "run");

  // 3c''. Goods on their way: store and courier mails (new and pending), then the carriers.
  await runAtom(x, A.shipmentMails, o.dryRun ? "dry" : "run");
  await runAtom(x, A.trackShipments, o.dryRun ? "dry" : "run");

  // 3c'''. Utility bills (ENEL, Metrogas): each becomes its place's bill row once the card or
  // checking charge that paid it is in (imported above), with the consumption it states.
  await runAtom(x, A.utilityBills, o.dryRun ? "dry" : "run");
  // Every stored bill followed to its charge, whether or not a mail was sent; overdue bills fail (here, not hourly).
  await runAtom(x, A.utilityBillsSettle, o.dryRun ? "dailyDry" : "daily");

  // 3c''''. MetLife's receipts for cuotas paid online: the cuota's charge on the card that paid it.
  await runAtom(x, A.metlifeReceipts, o.dryRun ? "dry" : "run");
  // When the server asks: MetLife's portal (the cuota quoted, or the cuota a receipt says was paid).
  await runMetlifeRead(x, o.metlifeRead, o.dryRun);

  // 3d. Apple's mails, once the card lines they explain are in: which app each charge paid for.
  await runAtom(x, A.appleMailImport, o.dryRun ? "dry" : "run");

  // 4. Broker e-mail: the change detector, and the Fintual / Racional mail imports.
  let racionalNeeded = false;
  if (o.dryRun) {
    await runAtom(x, A.brokerCheck, "dry");
    await runAtom(x, A.fintualEmails, "dry");
    await runAtom(x, A.racionalEmails, "dry");
  } else {
    await runAtom(x, A.brokerFetch, "run");
    await runAtom(x, A.brokerCheck, "run");
    await applyOrReport(x, A.fintualEmails, o.fintualApply);
    await applyOrReport(x, A.fintualAcciones, o.fintualApply);
    await applyOrReport(x, A.fintualWallet, o.fintualApply);
    const racionalMail = await applyOrReport(x, A.racionalEmails, o.racionalApply);
    racionalNeeded = racionalMail.result.read_brokers?.includes("racional") ?? false;
  }

  // 5. Racional, only when the broker mail asked for it.
  if (o.dryRun) {
    await runAtom(x, A.racionalMovements, "dry");
  } else if (racionalNeeded) {
    x.note("e-mail reported new Racional activity — fetching");
    await runAtom(x, A.racionalFetch, "run");
    await applyOrReport(x, A.racionalMovements, o.racionalApply);
  } else {
    x.note("=== Racional (skipped — no e-mail said anything moved)");
  }

  // 5b. AFP UNO, every night: the balance, and the certificates when its cuotas moved.
  if (o.afpUnoFetch == null) {
    x.note("=== AFP UNO (not tonight)");
  } else if (o.dryRun) {
    x.note(`=== (dry run) skipping fetch:afp-uno (${o.afpUnoFetch.reason})`);
  } else {
    x.note(`AFP UNO: ${o.afpUnoFetch.reason}`);
    await applyOrReport(x, A.afpUno, o.afpUnoApply);
  }

  // 5b′. The AFC, when the server expects a contribution (from the 14th after a payroll month
  // until it is in the ledger) or a cartola mail was staged tonight: the stated balance (report
  // only) and the certificate of paid contributions, sent with the staged cartolas; a new
  // contribution is written at its pay date, a cartola's true-up at its saldo day.
  const afcFetch = o.afcFetch ?? (afcCartolasSaved > 0 ? { reason: `${afcCartolasSaved} cartola mail(s) staged tonight` } : null);
  if (afcFetch == null) {
    x.note("=== AFC (not tonight)");
  } else if (o.dryRun) {
    x.note(`=== (dry run) skipping fetch:afc (${afcFetch.reason})`);
  } else {
    x.note(`AFC: ${afcFetch.reason}`);
    const args: string[] = [];
    if (afcFetch.expected_period) args.push(`--expect=${afcFetch.expected_period}`);
    if (afcFetch.overdue) args.push("--overdue");
    await runAtom(x, A.afc, o.afcApply ? "apply" : "report", ...args);
  }

  // 5c. Payslips, when the server asks — the portal from the 1st through the 15th for last month's
  // copy (skipped by the fetcher once on file), the import alone while the newest one waits for
  // its deposit (the cartola pairs it) — or when a payslip mail was staged tonight.
  const payslips =
    o.payslips ?? (payslipMailsSaved > 0 ? { fetch: false, reason: `${payslipMailsSaved} payslip mail(s) staged tonight`, period: null } : null);
  if (payslips == null) {
    x.note("=== payslips (not tonight)");
  } else if (o.dryRun) {
    x.note(`=== (dry run) skipping payslips (${payslips.reason})`);
  } else {
    x.note(`payslips: ${payslips.reason}${o.payslips && payslipMailsSaved > 0 ? `; ${payslipMailsSaved} payslip mail(s) staged tonight` : ""}`);
    if (payslips.fetch) {
      if (!payslips.period) throw new Error("payslips: a portal fetch without its period");
      await runAtom(x, A.bukPayslips, "run", `--unless-read=${payslips.period}`);
    }
    await runAtom(x, A.parsePayslips, "run");
    // The months' legal parameters the payslip checks read (Previred; only new months are fetched).
    await runAtom(x, A.previredIndicators, "run");
    // Not strict: an unpaired payslip is the normal state until the month's cartola arrives.
    await runAtom(x, A.importPayslips, "run");
  }

  // 6. Statement JSON: cross-check, and (when enabled) write the facturaciones no PDF owns.
  await applyOrReport(x, A.santanderStatements, !o.dryRun && o.statementJsonApply);

  return { santander, lider };
}
