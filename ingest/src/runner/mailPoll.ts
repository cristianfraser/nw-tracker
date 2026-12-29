import { MAIL_POLL_UNITS, type IngestRunPlannedUnit, type IngestRunUnit } from "nw-tracker-contracts";
import type { MailBroker } from "../brokers/mailsWaiting.js";
import { mailAtomLeftOut } from "../mailPoll/dueState.js";
import type { MailPollAtomId } from "../mailPoll/routes.js";
import { ATOMS as A, runAtom, skipAtom, type Atom, type AtomForm } from "./atoms.js";
import { LanePlan, type LaneOptions, type RunShape } from "./lanes.js";
import { manualGapArgs, runFintualWallet, runMetlifeRead, settleStep } from "./molecules.js";
import type { StepOutcome, StepRunner } from "./steps.js";

/**
 * The mail poll (docs/history/ingest-schedule-plan.md, wave 1): the mail commands, run minutes after their
 * mail arrives. The server queues it when the ingest service's probe of Gmail finds a command due
 * (new mail from its senders, or an hour since its last good run); each command runs only when it
 * is due (`due`), and what its mail brings in is imported in the same run. A run started by hand,
 * and a unit run alone, run every command. The daily poll runs every one of them every night too.
 *
 * ```
 * start ┬─ mail:      the document fetchers, broker mail ─┐
 *       │                                                  ▼
 *       │   imports: inbox pipeline (a document staged) → broker imports → Acciones → Apple
 *       │                                                  ▼
 *       │   transfers, term deposits → utility bills;  prepayment simulations, MetLife receipts → MetLife read (a receipt stored);
 *       │   payment receipts;  Racional crawl (when the Racional mail import asked for one);
 *       │   Fintual wallet (when Fintual mail was imported)
 *       └─ shipments: the store and courier mails
 * ```
 */

export type MailPollOptions = {
  dryRun: boolean;
  /** A run started by hand: every command runs, and the fetchers skip their preventive gaps. */
  manual?: boolean;
  /** The commands due (the probe's state, read at the start of the run); ignored by a manual or unit run. */
  due: ReadonlyMap<MailPollAtomId, string>;
  /** Why nothing the lender mails (receipts, prepayment simulations) is read this run; unset: read them. */
  lenderMailsSkip?: string;
  /** The brokers whose staged mails wait for something the installation may have got since (`brokers/mailsWaiting.ts`). */
  brokersWithMailsWaiting: () => ReadonlySet<MailBroker>;
  /** Keep each command's outcome (a good run clears it from the probe's due list); not called on a dry run. */
  recordOutcomes: (outcomes: { atom: MailPollAtomId; ok: boolean; unfinished?: true }[]) => void;
  lanes: LaneOptions;
  units?: IngestRunUnit[] | null;
  onShapeDeclared?: (units: IngestRunPlannedUnit[]) => void;
  onProgress?: RunShape["onProgress"];
  solo?: string;
};

export type MailPollResult = { santander: null; lider: null; activity: boolean };

const NOT_DUE = "no new mail from its senders";
const NO_BANK_LINES = "no bank lines landed this run";

export async function runMailPoll(x: StepRunner, o: MailPollOptions): Promise<MailPollResult> {
  const plan = new LanePlan(x, o.lanes, { sink: o.units ?? null, describe: MAIL_POLL_UNITS, onDeclared: o.onShapeDeclared, onProgress: o.onProgress, solo: o.solo });
  const everything = o.manual === true || o.solo !== undefined;
  const outcomes: { atom: MailPollAtomId; ok: boolean; unfinished?: true }[] = [];
  const isDue = (atom: MailPollAtomId) => everything || o.due.has(atom);

  /** Run a mail command when it is due (its outcome kept for the probe), else record why not; null when it did not run. */
  async function mailCommand<F extends Record<string, AtomForm>, K extends keyof F & string>(
    y: StepRunner,
    id: MailPollAtomId,
    atom: Atom<F>,
    form: K,
    ...extra: string[]
  ): Promise<StepOutcome | null> {
    const leftOut = mailAtomLeftOut(id, o.lenderMailsSkip ?? null);
    if (leftOut !== null) {
      skipAtom(y, atom, form, leftOut);
      return null;
    }
    if (!isDue(id)) {
      skipAtom(y, atom, form, NOT_DUE);
      return null;
    }
    const reason = o.due.get(id);
    if (reason && !everything) y.note(`${atom.forms[form]?.label ?? id}: ${reason}`);
    const r = await runAtom(y, atom, form, ...extra);
    // A command its source's switch left out has nothing waiting: it is cleared from the due list like a good run.
    const history = r.result.first_read;
    // A first read this run had no time to end stays due: the next poll goes on with it.
    outcomes.push({ atom: id, ok: r.ok, ...(history && history.done < history.total ? { unfinished: true as const } : {}) });
    return r;
  }
  const staged = (r: StepOutcome | null) => r?.result.staged ?? 0;

  const mail = plan.unit("mail", [], async (y) => {
    const run = o.dryRun ? "dry" : "run";
    const sd = staged(await mailCommand(y, "santander-docs", A.santanderDocs, run));
    const ls = staged(await mailCommand(y, "lider-statements", A.liderStatements, run));
    const lb = staged(await mailCommand(y, "lider-boletas", A.liderBoletas, run));
    const fd = staged(await mailCommand(y, "fintual-docs", A.fintualDocs, run));
    const fc = staged(await mailCommand(y, "fintual-certificado", A.fintualCertificadoMail, run));
    const am = staged(await mailCommand(y, "apple-mail-fetch", A.appleMailFetch, run));
    // fetch:emails has no dry mode; --no-mark leaves the watermark alone (a safe re-read).
    const brokerMail = await mailCommand(y, "broker-fetch", A.brokerFetch, o.dryRun ? "hourlyDry" : "run");
    const be = staged(brokerMail);
    const fintualMail = brokerMail?.result.mail_brokers?.includes("fintual") ?? false;
    return { sdSaved: sd, lsSaved: ls, lbSaved: lb, fdSaved: fd, fcSaved: fc, amSaved: am, beMsgs: be, fintualMail };
  }, { sdSaved: 0, lsSaved: 0, lbSaved: 0, fdSaved: 0, fcSaved: 0, amSaved: 0, beMsgs: 0, fintualMail: false });

  // What the fetchers staged this run, imported now (a solo run imports whatever is staged).
  const imports = plan.unit("imports", [mail], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.inbox, "run", "dry run");
      return { inboxRan: false, racionalRead: false, racionalMailsWait: false, fintualMailImported: false };
    }
    const m = await mail.done;
    const solo = o.solo === "imports";
    let inboxRan = false;
    if (solo || m.sdSaved > 0 || m.lsSaved > 0 || m.lbSaved > 0) {
      await runAtom(y, A.inbox, "run");
      inboxRan = true;
    } else {
      skipAtom(y, A.inbox, "run", "nothing new staged");
    }
    let racionalRead = false;
    let racionalMailsWait = false;
    let fintualMailImported = false;
    if (solo || m.beMsgs > 0) {
      fintualMailImported = m.fintualMail;
      await runAtom(y, A.fintualPositions, "apply");
      await runAtom(y, A.fintualEmails, "apply");
      const racionalMail = await runAtom(y, A.racionalEmails, "apply");
      racionalRead = racionalMail.result.read_brokers?.includes("racional") ?? false;
      racionalMailsWait = (racionalMail.result.mails_waiting ?? 0) > 0;
    } else {
      // Mails that waited are sent again: what they lacked may be on file by now. Nothing else of a new
      // mail's follows: no read of the broker, no crawl, no wallet check (its two-read rule).
      const waiting = o.brokersWithMailsWaiting();
      skipAtom(y, A.fintualPositions, "apply", "no new broker mail");
      if (waiting.has("fintual")) await runAtom(y, A.fintualEmails, "apply");
      else skipAtom(y, A.fintualEmails, "apply", "no new broker mail");
      if (waiting.has("racional")) await runAtom(y, A.racionalEmails, "apply");
      else skipAtom(y, A.racionalEmails, "apply", "no new broker mail");
    }
    // A mail of a goal the certificado already covers takes the place of its row, which the certificado then completes.
    if (solo || m.fcSaved > 0 || fintualMailImported) await runAtom(y, A.fintualCertificado, "apply");
    else skipAtom(y, A.fintualCertificado, "apply", "no new certificado");
    if (solo || m.fdSaved > 0) await runAtom(y, A.fintualAcciones, "apply");
    else skipAtom(y, A.fintualAcciones, "apply", "no new document");
    if (solo || m.amSaved > 0) await runAtom(y, A.appleMailImport, "run");
    else skipAtom(y, A.appleMailImport, "run", "no new mail");
    return { inboxRan, racionalRead, racionalMailsWait, fintualMailImported };
  }, { inboxRan: false, racionalRead: false, racionalMailsWait: false, fintualMailImported: false });

  // A transfer to or from the checking account is mailed the moment it is made; its movement is
  // written from the mail (the settles) until the bank's feed lists it.
  const transfers = plan.unit("transfers", [imports], async (y) => {
    // A receipt books its own deposit. The ones on file are settled when bank lines may have landed: a
    // cartola's credit ends a deposit nobody mails about, which would count beside it until then.
    let deposits = (await mailCommand(y, "term-deposit-mails", A.termDepositMails, o.dryRun ? "dry" : "run"))?.result.inserted ?? 0;
    if (o.dryRun || o.solo === "transfers" || (await imports.done).inboxRan) {
      deposits += (await settleStep(y, o.dryRun, A.termDepositsSettle)).result.inserted ?? 0;
    } else {
      skipAtom(y, A.termDepositsSettle, "run", NO_BANK_LINES);
    }
    const sent = await mailCommand(y, "transfer-mails", A.transferMails, o.dryRun ? "dry" : "run");
    if (sent == null && o.solo !== "transfers") {
      skipAtom(y, A.transferNoticesSettle, o.dryRun ? "dry" : "run", NOT_DUE);
      skipAtom(y, A.incomingWiresSettle, o.dryRun ? "dry" : "run", NOT_DUE);
      return deposits;
    }
    const settledTransfers = await settleStep(y, o.dryRun, A.transferNoticesSettle);
    const settledWires = await settleStep(y, o.dryRun, A.incomingWiresSettle);
    return deposits + (sent?.result.inserted ?? 0) + (settledTransfers.result.inserted ?? 0) + (settledWires.result.inserted ?? 0);
  }, 0);

  // A utility bill is stored the minutes it is mailed; the stored bills are followed again when
  // the inbox pipeline ran (charges may have landed). After the transfers: a bill paid by transfer
  // is matched against the transfer's notice.
  const bills = plan.unit("utility-bills", [transfers], async (y) => {
    const sent = await mailCommand(y, "utility-bills", A.utilityBills, o.dryRun ? "dry" : "run");
    let filed = 0;
    if (o.dryRun || o.solo === "utility-bills" || (await imports.done).inboxRan) {
      const settled = await runAtom(y, A.utilityBillsSettle, o.dryRun ? "hourlyDry" : "hourly");
      filed = settled.result.inserted ?? 0;
    } else {
      skipAtom(y, A.utilityBillsSettle, "hourly", NO_BANK_LINES);
    }
    return { mails: staged(sent), filed };
  }, { mails: 0, filed: 0 });

  // MetLife's receipt for a cuota paid online and its prepayment simulations, then the portal's
  // posted read of the cuota a new receipt names.
  const metlife = plan.unit("metlife-receipts", [imports], async (y) => {
    const form = o.dryRun ? "dry" : "run";
    const simulations = staged(await mailCommand(y, "mortgage-simulations", A.mortgageSimulations, form));
    return { receipts: staged(await mailCommand(y, "metlife-receipts", A.metlifeReceipts, form)), simulations };
  }, { receipts: 0, simulations: 0 });
  const metlifeRead = plan.unit("metlife-read", [metlife], async (y) => runMetlifeRead(y, null, (await metlife.done).receipts, o.dryRun, o.manual === true), 0);

  // A processor's receipt for a card purchase (the merchant the card line does not name).
  const payments = plan.unit("payment-receipts", [metlife], async (y) => staged(await mailCommand(y, "payment-receipt-mails", A.paymentReceiptMails, o.dryRun ? "dry" : "run")), 0);

  // Store and courier mails about goods on their way: a «despachado … hoy» lands on the calendar
  // the minutes it is mailed. The carriers are the hourly poll's.
  const shipments = plan.unit("shipments", [], async (y) => staged(await mailCommand(y, "shipment-mails", A.shipmentMails, o.dryRun ? "dry" : "run")), 0);

  // When this run's Racional mail import asked for it: the crawl and its import, the minutes the
  // mail arrives. A crawl that fails is tried again by the daily poll.
  const racional = plan.unit("racional", [imports], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.racionalFetch, "run", "dry run");
      return 0;
    }
    if (o.solo !== "racional" && !(await imports.done).racionalRead) {
      skipAtom(y, A.racionalFetch, "run", "no e-mail said anything moved");
      return 0;
    }
    y.note(o.solo === "racional" ? "run by hand — fetching" : "e-mail reported new Racional activity — fetching");
    await runAtom(y, A.racionalFetch, "run", ...manualGapArgs(o.manual === true));
    const r = await runAtom(y, A.racionalMovements, "apply");
    // A mail that waited may have what it lacked in the list just read (a portfolio's liquidation).
    if ((await imports.done).racionalMailsWait) await runAtom(y, A.racionalEmails, "apply");
    return r.result.inserted ?? 0;
  }, 0);

  // After a Fintual mail's import: Fintual's cash and shares held to the ledger (and the wallet list
  // read when they differ), so a movement the mail did not book shows within minutes, not at the
  // next sources poll. Only on Fintual's own mail: a read with no mail of its movement in yet would
  // count toward the two-read rule a difference waiting for its mail must not meet.
  const wallet = plan.unit("fintual-wallet", [imports], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.fintualWallet, "apply", "dry run");
      return 0;
    }
    if (o.solo !== "fintual-wallet" && !(await imports.done).fintualMailImported) {
      skipAtom(y, A.fintualWallet, "apply", "no Fintual mail imported");
      return 0;
    }
    const r = await runFintualWallet(y);
    return r.result.inserted ?? 0;
  }, 0);

  await plan.finish();
  if (!o.dryRun) o.recordOutcomes(outcomes);

  const m = await mail.done;
  const counts = {
    "santander-docs saved": m.sdSaved,
    "lider statement saved": m.lsSaved,
    "boletas saved": m.lbSaved,
    "fintual docs saved": m.fdSaved,
    "apple mail saved": m.amSaved,
    "broker mail": m.beMsgs,
    "movements from transfer mails": await transfers.done,
    "new bill mails": (await bills.done).mails,
    "bills filed": (await bills.done).filed,
    "metlife receipts": (await metlife.done).receipts,
    "prepayment simulations": (await metlife.done).simulations,
    "metlife portal writes": await metlifeRead.done,
    "payment receipts": await payments.done,
    "shipment mails": await shipments.done,
    "racional rows": await racional.done,
    "fintual wallet rows": await wallet.done,
  };
  const activity = Object.values(counts).some((n) => n > 0);
  if (activity) x.note(`activity this run: ${Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(", ")}`);
  return { santander: null, lider: null, activity };
}
