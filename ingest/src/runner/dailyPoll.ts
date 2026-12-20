import { DAILY_POLL_UNITS, type IngestRunPlannedUnit, type IngestRunRequest, type IngestRunUnit, type LiderFetchOutcome, type SantanderFetchOutcome } from "nw-tracker-contracts";
import { ATOMS as A, runAtom, skipAtom } from "./atoms.js";
import { LanePlan, type LaneOptions, type Unit, type RunShape } from "./lanes.js";
import { runLiderFetch, runLiderImport } from "./liderState.js";
import { manualGapArgs, runMetlifeRead, runShipments, settleStep } from "./molecules.js";
import type { StepRunner } from "./steps.js";

/**
 * The daily poll (the 22:30 slot of the hourly grid: the bank sessions and every import, the mail
 * commands too). The server decided that it runs now
 * (22:30, or the first moment after a wake); nothing here second-guesses that. Gates read the
 * steps' results (`StepResult`): the AFC cartola mails staged, the broker mail naming Racional.
 * The steps themselves are the atoms of `atoms.ts`; this file owns their order and gates.
 *
 * The units (`lanes.ts`), in declared order — the order the steps run with lanes off (the
 * sequence of the poll before lanes) and the order the report lists them. The card feeds are
 * imported after the inbox pipeline, as they always were (the statements and payment receipts it
 * imports come first); only the sessions and the mail start with the run:
 *
 * ```
 * start ┬─ Santander session ─────────────┐
 *       ├─ mail fetchers ─────────────────┤  (broker mail, shipment mails → carriers,
 *       │                                 │   AFP UNO and the Lider session start with
 *       │                                 │   the run too, but one browser window at
 *       │                                 │   a time unless parallel bank sessions:
 *       │                                 │   Santander, then Lider, then AFP UNO)
 *       │                                 ▼ barrier 1: bank lines and mail staged
 *       │   inbox pipeline → Santander imports → Lider import
 *       │                                 → mirrors, contribuciones, cupo, mortgage match
 *       │                                 ▼ barrier 2
 *       │   transfers → utility bills;  payment receipts;  MetLife receipts → read → Apple
 *       │                                 ▼
 *       └─ broker mail ─→ broker imports (after the transfers) → Racional → AFC → payslips
 *                                         ▼ barrier 3: every unit settled
 *                                 statement JSON
 * ```
 */

export type DailyPollOptions = {
  dryRun: boolean;
  /** The server's request to read AFP UNO's certificates tonight, and why; null = not tonight. */
  afpUnoFetch: { reason: string } | null;
  /**
   * The server's request to read the AFC (balance + certificate) tonight, and why; null = not
   * tonight — unless a cartola mail was staged this run, which is read whatever the server said.
   * `expected_period`: the payroll month whose contribution the read looks for; `overdue` fails
   * the step when the certificate still lacks it.
   */
  afcFetch: { reason: string; expected_period?: string | null; overdue?: boolean } | null;
  /** The server's request to import the payslips tonight (reading the payroll portal first when
   *  `fetch`, for `period`), and why; null = not tonight — unless a payslip mail was staged this
   *  run, which is imported whatever the server said. */
  payslips: { fetch: boolean; reason: string; period: string | null } | null;
  /** The server's request to read MetLife's portal tonight (`quote` | `posted`), or null. */
  metlifeRead: IngestRunRequest["metlife_read"];
  /**
   * A run started by hand: the portals skip their preventive gap (`--min-interval=0` to AFP UNO,
   * the AFC, Racional, Buk and MetLife). The Santander session never waits on the nightly, and
   * the nightly's Lider fetch always passes `--retry-turnstile`.
   */
  manual?: boolean;
  /** Keep a Lider read the moment it was tried (`recordLiderFetch`). */
  recordLiderFetch: (outcome: LiderFetchOutcome) => void;
  /** How the units overlap (`NW_TRACKER_PARALLEL_LANES`, `NW_TRACKER_PARALLEL_BANK_SESSIONS`). */
  lanes: LaneOptions;
  /** Where the run's units are recorded (the run report's `units`); null records none. */
  units?: IngestRunUnit[] | null;
  /** Gets the run's planned shape once every unit is declared (with `units` only). */
  onShapeDeclared?: (units: IngestRunPlannedUnit[]) => void;
  /** Gets the run's whole state each time it changes (with `units` only). */
  onProgress?: RunShape["onProgress"];
  /** Run only this unit (`RunShape.solo`): its waits did not run, and its gates read what an idle unit left. */
  solo?: string;
};

export type DailyPollResult = { santander: SantanderFetchOutcome | null; lider: LiderFetchOutcome | null };

export async function runDailyPoll(x: StepRunner, o: DailyPollOptions): Promise<DailyPollResult> {
  const plan = new LanePlan(x, o.lanes, { sink: o.units ?? null, describe: DAILY_POLL_UNITS, onDeclared: o.onShapeDeclared, onProgress: o.onProgress, solo: o.solo });
  const manual = o.manual === true;
  /** What a portal step adds on a manual run: no preventive gap. */
  const gap = manualGapArgs(manual);
  const all: Unit<unknown>[] = [];
  const unit = <T>(
    id: string,
    after: readonly Unit<unknown>[],
    run: (y: StepRunner) => Promise<T>,
    ...idle: undefined extends T ? [idle?: T] : [T] extends [never] ? [idle?: T] : [idle: T]
  ): Unit<T> => {
    const u = plan.unit(id, after, run, ...idle);
    all.push(u);
    return u;
  };

  // 1. Santander web session — daily movements (card + checking) plus the facturación JSON.
  const santanderSession = unit("santander-session", [], async (y): Promise<SantanderFetchOutcome | null> => {
    if (o.dryRun) {
      skipAtom(y, A.santanderSession, "full", "dry run");
      return null;
    }
    const fetched = await runAtom(y, A.santanderSession, "full");
    return { mode: "nightly", outcome: fetched.ok ? "ok" : "failed", note: null };
  }, null);

  // 1b–1e. Documents out of Gmail: Santander's monthly PDFs, Lider boletas, the BCI Lider
  // statement, Fintual's Acciones documents, Apple's receipts and subscription notices, the AFC's
  // cartolas, the employer's payslips. Ledger-keyed, so a no-op except when mail landed.
  const mail = unit("mail", [], async (y) => {
    let afcCartolasSaved = 0;
    let payslipMailsSaved = 0;
    for (const atom of [A.santanderDocs, A.liderBoletas, A.liderStatements, A.fintualDocs, A.appleMailFetch, A.afcCartolas, A.bukPayslipMails]) {
      const r = await runAtom(y, atom, o.dryRun ? "dry" : "run");
      if (o.dryRun) continue;
      if (atom === A.afcCartolas) afcCartolasSaved = r.result.staged ?? 0;
      if (atom === A.bukPayslipMails) payslipMailsSaved = r.result.staged ?? 0;
    }
    return { afcCartolasSaved, payslipMailsSaved };
  }, { afcCartolasSaved: 0, payslipMailsSaved: 0 });

  // 2. Inbox pipeline, once nothing writes the inbox any more.
  const inbox = unit("inbox", [santanderSession, mail], async (y) => {
    await runAtom(y, A.inbox, o.dryRun ? "dry" : "run");
  });

  // 3. The card movements step 1 staged (and the dollar account's capture from the same session:
  // confirms its ledger rows, inserts nothing).
  const santanderImports = unit("santander-imports", [inbox], async (y) => {
    await runAtom(y, A.santanderMovements, o.dryRun ? "dry" : "run");
    await runAtom(y, A.checkingUsdMovements, o.dryRun ? "dry" : "run");
  });

  // 3a. Lider BCI's card listing: its own session (with the run, after Santander's unless the bank
  // sessions may overlap), imported after Santander's feeds, as it always was.
  const liderFetch = unit("lider-fetch", [], (y) => runLiderFetch(y, "nightly", { dryRun: o.dryRun, record: o.recordLiderFetch }), null);
  const liderImport = unit("lider-import", [liderFetch, santanderImports], (y) => runLiderImport(y, "nightly", o.dryRun), 0);

  // 3b. The second payment-mirror pass (a same-day payment's card evidence only lands with the
  // feeds); a Tesorería payment the feed just listed in a due month is the property's contribuciones
  // cuota; 3c the banks' own cupos against the app's; the mortgage cuota in the ledger against the
  // card line that paid it (either side waiting past its deadline fails).
  const cardChecks = unit("card-checks", [liderImport], async (y) => {
    if (o.dryRun) {
      await runAtom(y, A.ccPaymentMirrors, "dry");
      await runAtom(y, A.contribucionesBills, "dry");
      return;
    }
    await runAtom(y, A.ccPaymentMirrors, "run");
    await runAtom(y, A.contribucionesBills, "run");
    await runAtom(y, A.ccBankCupoCheck, "run");
    await runAtom(y, A.mortgageCardMatch, "run");
  });

  // 3c'. Santander's transfer mails (new since the last run, plus pending): who each checking transfer went to or came
  // from (the checking rows of the day are in by now; a later row pairs on a later night). The same
  // pairing over what is stored, whether or not a mail was sent: every notice against the bank rows
  // now in, mail-written movements no feed confirmed, re-dates; then the dollar wires a stored
  // notice pays, and requests past their pay day.
  const transfers = unit("transfers", [cardChecks], async (y) => {
    await runAtom(y, A.transferMails, o.dryRun ? "dry" : "run");
    await settleStep(y, o.dryRun, A.transferNoticesSettle);
    await settleStep(y, o.dryRun, A.incomingWiresSettle);
  });

  // 3c''. Payment processors' receipts (Flow, Pago Fácil): who a «PAGOS.FLOW.CL» / «PAGO FACIL»
  // charge actually paid. The card lines they pair with are in by now.
  unit("payment-receipts", [cardChecks], async (y) => {
    await runAtom(y, A.paymentReceiptMails, o.dryRun ? "dry" : "run");
  });

  // 3c''. Goods on their way: store and courier mails (new and pending), then the carriers. They
  // read nothing another step brings in, so they start with the run.
  unit("shipments", [], (y) => runShipments(y, o.dryRun), { mails: 0, readings: 0 });

  // 3c'''. Utility bills (ENEL, Metrogas): each becomes its place's bill row once the card or
  // checking charge that paid it is in (imported above; a transfer's notice paired), with the
  // consumption it states. Every stored bill followed to its charge, whether or not a mail was
  // sent; overdue bills fail (here, not hourly).
  unit("utility-bills", [transfers], async (y) => {
    await runAtom(y, A.utilityBills, o.dryRun ? "dry" : "run");
    await runAtom(y, A.utilityBillsSettle, o.dryRun ? "dailyDry" : "daily");
  });

  // 3c''''. MetLife's receipts for cuotas paid online: the cuota's charge on the card that paid it.
  // When the server asks, or the receipts step just stored a new receipt: MetLife's portal (the
  // cuota quoted, or the cuota a receipt says was paid).
  const metlife = unit("metlife", [cardChecks], async (y) => {
    const receipts = await runAtom(y, A.metlifeReceipts, o.dryRun ? "dry" : "run");
    await runMetlifeRead(y, o.metlifeRead, receipts.result.staged ?? 0, o.dryRun, manual);
  });

  // 3d. Apple's mails, once the card lines they explain are in (a MetLife receipt plants one): which
  // app each charge paid for.
  unit("apple", [metlife], async (y) => {
    await runAtom(y, A.appleMailImport, o.dryRun ? "dry" : "run");
  });

  // 4. Broker e-mail: the change detector (its mail read with the run), and the Fintual / Racional
  // mail imports — after the transfers, since a deposit mail and a transfer notice may name one
  // checking debit.
  const brokerFetch = unit("broker-fetch", [], async (y) => {
    if (!o.dryRun) await runAtom(y, A.brokerFetch, "run");
  });
  const brokerImports = unit("broker-imports", [brokerFetch, transfers], async (y) => {
    if (o.dryRun) {
      await runAtom(y, A.brokerCheck, "dry");
      await runAtom(y, A.fintualEmails, "dry");
      await runAtom(y, A.racionalEmails, "dry");
      return false;
    }
    await runAtom(y, A.brokerCheck, "run");
    await runAtom(y, A.fintualEmails, "apply");
    await runAtom(y, A.fintualAcciones, "apply");
    await runAtom(y, A.fintualWallet, "apply");
    const racionalMail = await runAtom(y, A.racionalEmails, "apply");
    return racionalMail.result.read_brokers?.includes("racional") ?? false;
  }, false);

  // 5. Racional, only when the broker mail asked for it.
  const racional = unit("racional", [brokerImports], async (y) => {
    if (o.dryRun) {
      await runAtom(y, A.racionalMovements, "dry");
    } else if (o.solo === "racional" || (await brokerImports.done)) {
      y.note(o.solo === "racional" ? "run by hand — fetching" : "e-mail reported new Racional activity — fetching");
      await runAtom(y, A.racionalFetch, "run", ...gap);
      await runAtom(y, A.racionalMovements, "apply");
    } else {
      skipAtom(y, A.racionalFetch, "run", "no e-mail said anything moved");
    }
  });

  // 5b. AFP UNO, every night: the balance, and the certificates when its cuotas moved. The one
  // portal nothing else feeds: it starts with the run.
  unit("afp-uno", [], async (y) => {
    if (o.afpUnoFetch == null) {
      skipAtom(y, A.afpUno, "apply", "the server did not ask for it tonight");
    } else if (o.dryRun) {
      skipAtom(y, A.afpUno, "apply", `dry run (asked: ${o.afpUnoFetch.reason})`);
    } else {
      y.note(`AFP UNO: ${o.afpUnoFetch.reason}`);
      await runAtom(y, A.afpUno, "apply", ...gap);
    }
  });

  // 5b′. The AFC, when the server expects a contribution (from the 14th after a payroll month
  // until it is in the ledger) or a cartola mail was staged tonight: the stated balance (report
  // only) and the certificate of paid contributions, sent with the staged cartolas; a new
  // contribution is written at its pay date, a cartola's true-up at its saldo day. After Racional:
  // the portals after the inbox run one after another.
  const afc = unit("afc", [mail, racional], async (y) => {
    const { afcCartolasSaved } = await mail.done;
    const afcFetch = o.afcFetch ?? (afcCartolasSaved > 0 ? { reason: `${afcCartolasSaved} cartola mail(s) staged tonight` } : null);
    if (afcFetch == null) {
      skipAtom(y, A.afc, "apply", "no contribution expected and no cartola mail tonight");
    } else if (o.dryRun) {
      skipAtom(y, A.afc, "apply", `dry run (asked: ${afcFetch.reason})`);
    } else {
      y.note(`AFC: ${afcFetch.reason}`);
      const args: string[] = [...gap];
      if (afcFetch.expected_period) args.push(`--expect=${afcFetch.expected_period}`);
      if (afcFetch.overdue) args.push("--overdue");
      await runAtom(y, A.afc, "apply", ...args);
    }
  });

  // 5c. Payslips, when the server asks — the portal from the 1st through the 15th for last month's
  // copy (skipped by the fetcher once on file), the import alone while the newest one waits for
  // its deposit (the cartola pairs it) — or when a payslip mail was staged tonight.
  unit("payslips", [mail, afc], async (y) => {
    const { payslipMailsSaved } = await mail.done;
    const payslips =
      o.payslips ?? (payslipMailsSaved > 0 ? { fetch: false, reason: `${payslipMailsSaved} payslip mail(s) staged tonight`, period: null } : null);
    if (payslips == null) {
      skipAtom(y, A.importPayslips, "run", "the server did not ask and no payslip mail came tonight");
    } else if (o.dryRun) {
      skipAtom(y, A.importPayslips, "run", `dry run (asked: ${payslips.reason})`);
    } else {
      y.note(`payslips: ${payslips.reason}${o.payslips && payslipMailsSaved > 0 ? `; ${payslipMailsSaved} payslip mail(s) staged tonight` : ""}`);
      if (payslips.fetch) {
        if (!payslips.period) throw new Error("payslips: a portal fetch without its period");
        await runAtom(y, A.bukPayslips, "run", `--unless-read=${payslips.period}`, ...gap);
      }
      await runAtom(y, A.parsePayslips, "run");
      // The months' legal parameters the payslip checks read (Previred; only new months are fetched).
      await runAtom(y, A.previredIndicators, "run");
      // Not strict: an unpaired payslip is the normal state until the month's cartola arrives.
      await runAtom(y, A.importPayslips, "run");
    }
  });

  // 5d. The holiday calendars (library read at most once a week, the reference check once a month):
  // no browser, no dependency; its own failure is badged like any step.
  unit("holiday-calendars", [], async (y) => {
    await runAtom(y, A.holidayCalendars, o.dryRun ? "dry" : "run");
  });

  // 5e. The database copy that leaves the machine: the newest snapshot, encrypted, into a Gmail label
  // (no dependency: it reads the server's snapshot folder).
  unit("db-backup-mail", [], async (y) => {
    await runAtom(y, A.dbBackupMail, o.dryRun ? "dry" : "run");
  });

  // 6. Closing, once everything else settled: the statement JSON cross-check, and the
  // facturaciones no PDF owns.
  const statementJson = unit("statement-json", [...all], async (y) => {
    await runAtom(y, A.santanderStatements, o.dryRun ? "report" : "apply");
  });

  // 6b. The ledger's invariants (units never below zero, the checking anchor the cartolas derive,
  // links that resolve) over everything the run wrote: findings are keyed notifications, the step passes.
  unit("ledger-integrity", [statementJson], async (y) => {
    await runAtom(y, A.ledgerIntegrity, o.dryRun ? "dry" : "run");
  });

  // 7. The off-machine copy of cfraser/ into Google Drive, last: once every other unit settled
  // nothing else writes under cfraser/ (lock files, renames, inbox moves), so the file list holds.
  unit("cfraser-backup", [statementJson], async (y) => {
    await runAtom(y, A.cfraserBackup, o.dryRun ? "dry" : "run");
  });

  await plan.finish();
  return { santander: await santanderSession.done, lider: await liderFetch.done };
}
