import { HOURLY_POLL_UNITS, type BankProductSummaryFetchStep, type IngestRunPlannedUnit, type IngestRunRequest, type IngestRunUnit, type LiderFetchOutcome, type SantanderFetchOutcome } from "nw-tracker-contracts";
import { ATOMS as A, runAtom, skipAtom } from "./atoms.js";
import { LanePlan, type LaneOptions, type RunShape } from "./lanes.js";
import { runLiderFetch, runLiderImport } from "./liderState.js";
import { manualGapArgs, runMetlifeRead, runShipments, settleStep } from "./molecules.js";
import type { StepRunner } from "./steps.js";

/**
 * The hourly poll (:30 past every hour) — the e-mail fetches and imports, plus the Santander balance poll when the
 * server asks for it: log in, send the product summary, read the movements of only
 * the products whose balance disagrees with the app, import them, and judge again (the check
 * notifies a difference the movements did not explain) — and Lider BCI's card listing when the
 * server asks. This poll only declines a bank session it
 * cannot safely open (the login is latched, or the bank was tried moments ago).
 *
 * The units (`lanes.ts`), in declared order — the order the steps run with lanes off and the
 * order the report lists them:
 *
 * ```
 * start ┬─ mail:      the document fetchers, broker mail ──────────┐
 *       ├─ santander: balance poll → its imports ──────────────────┤
 *       └─ lider:     fetch (after the Santander session unless    │
 *                     parallel bank sessions) → import (after the  │
 *                     Santander imports) ───────────────────────────┤
 *                                                                   ▼ barrier: bank lines and mail staged
 *            imports: inbox pipeline → cupo check → broker imports → Acciones → Apple
 *                                                                   ▼
 *            transfers ─→ utility bills;  MetLife receipts → MetLife read;  wallet;
 *            Racional crawl (when the Racional mail import asked for one)
 *       (shipment mails → carriers need nothing: they start with the run;
 *        the promotions page, when asked, after the Santander and Lider sessions)
 * ```
 */

export type HourlyPollOptions = {
  dryRun: boolean;
  /** A run started by hand: the bank sessions skip their preventive guards (`--min-interval=0`, `--retry-turnstile`). */
  manual?: boolean;
  santanderFetch: IngestRunRequest["santander_fetch"];
  /** Why the server left the balance poll out, when it did (recorded as the unit's skip). */
  santanderSkip?: string;
  /** A reason to decline the requested bank fetch, or null to go ahead (`santanderVeto`). */
  santanderVeto: () => string | null;
  /** Photos waiting in `cfraser/grocery-receipts/inbox` — the one input no fetch stages. */
  groceryInboxCount: () => number;
  /** The server's request to read MetLife's portal this hour (`quote` | `posted`), or null. */
  metlifeRead: IngestRunRequest["metlife_read"];
  /** The server's request to read Lider BCI's card site this hour, or null. */
  liderFetch: IngestRunRequest["lider_fetch"];
  /** Why the server left the Lider read out, when it did. */
  liderSkip?: string;
  /** The server's request to read the bank's promotions page this hour, or null (`decideSantanderPromosRead`). */
  santanderPromosFetch: IngestRunRequest["santander_promos_fetch"];
  /** Why the server left the promotions read out, when it did. */
  santanderPromosSkip?: string;
  /** A reason to decline the requested Lider read, or null to go ahead (`liderVeto`). */
  liderVeto: () => string | null;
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

export type HourlyPollResult = { santander: SantanderFetchOutcome | null; lider: LiderFetchOutcome | null; activity: boolean };

export async function runHourlyPoll(x: StepRunner, o: HourlyPollOptions): Promise<HourlyPollResult> {
  const plan = new LanePlan(x, o.lanes, { sink: o.units ?? null, describe: HOURLY_POLL_UNITS, onDeclared: o.onShapeDeclared, onProgress: o.onProgress, solo: o.solo });

  const mail = plan.unit("mail", [], async (y) => {
    const saved: number[] = [];
    for (const atom of [A.santanderDocs, A.liderStatements, A.liderBoletas, A.fintualDocs, A.appleMailFetch]) {
      const r = await runAtom(y, atom, o.dryRun ? "dry" : "run");
      saved.push(r.result.staged ?? 0);
    }
    const [sdSaved, lsSaved, lbSaved, fdSaved, amSaved] = saved as [number, number, number, number, number];
    // fetch:emails has no dry mode; --no-mark leaves the watermark alone (a safe re-read).
    const broker = await runAtom(y, A.brokerFetch, o.dryRun ? "hourlyDry" : "run");
    return { sdSaved, lsSaved, lbSaved, fdSaved, amSaved, beMsgs: broker.result.staged ?? 0 };
  }, { sdSaved: 0, lsSaved: 0, lbSaved: 0, fdSaved: 0, amSaved: 0, beMsgs: 0 });

  // The one bank session a poll may open — only when the server asked for it.
  const santander = plan.unit("santander", [], async (y) => {
    let outcome: SantanderFetchOutcome | null = null;
    let listings: BankProductSummaryFetchStep[] = [];
    let differs = false;
    if (o.dryRun) {
      skipAtom(y, A.santanderSession, "balancePoll", "dry run");
    } else if (o.santanderFetch == null) {
      // The server's reason; none from a server before skip reasons.
      if (o.santanderSkip) skipAtom(y, A.santanderSession, "balancePoll", o.santanderSkip);
    } else {
      const { mode, reason } = o.santanderFetch;
      const veto = o.santanderVeto();
      if (veto) {
        skipAtom(y, A.santanderSession, "balancePoll", `declined — ${veto}`);
        outcome = { mode, outcome: "vetoed", note: veto };
      } else {
        y.note(`${mode} — ${reason}`);
        const poll = await runAtom(y, A.santanderSession, "balancePoll", ...manualGapArgs(o.manual === true));
        // `fetch` is absent when the poll never got the server's answer.
        const read = (poll.result.fetch as BankProductSummaryFetchStep[] | undefined) ?? null;
        listings = read ?? [];
        differs = poll.result.differs === true;
        outcome = {
          mode,
          outcome: poll.ok ? "ok" : "failed",
          note: read == null ? "the server never answered" : read.length > 0 ? `read ${read.join(", ")}` : "every product agrees",
        };
        // What the session staged is imported even when a later listing failed.
        if (listings.includes("card-movements")) {
          await runAtom(y, A.santanderMovements, "balancePoll");
          await runAtom(y, A.ccPaymentMirrors, "balancePoll");
          await runAtom(y, A.contribucionesBills, "balancePoll");
        }
        if (listings.includes("checking-usd-movements")) {
          await runAtom(y, A.checkingUsdMovements, "balancePoll");
        }
      }
    }
    return { outcome, listings, differs };
  }, { outcome: null as SantanderFetchOutcome | null, listings: [] as BankProductSummaryFetchStep[], differs: false });

  // Lider BCI's card site, when the server asks: its open-cycle listing, imported at once (the
  // cupo check after the imports judges its capture). The session may start with the run (after
  // Santander's, unless the bank sessions may overlap); the import waits for Santander's imports,
  // so the card imports reach the server in the order they always did.
  const liderAsked = !o.dryRun && o.liderFetch != null;
  const liderFetch = plan.unit("lider-fetch", [], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.liderSession, "hourly", "dry run");
      return { outcome: null, read: false };
    }
    if (!liderAsked) {
      if (o.liderSkip) skipAtom(y, A.liderSession, "hourly", o.liderSkip);
      return { outcome: null, read: false };
    }
    const veto = o.liderVeto();
    if (veto) {
      skipAtom(y, A.liderSession, "hourly", `declined — ${veto}`);
      return { outcome: { mode: "poll", outcome: "vetoed", note: veto } satisfies LiderFetchOutcome, read: false };
    }
    y.note(`Lider BCI — ${o.liderFetch!.reason}`);
    return { outcome: await runLiderFetch(y, "poll", { dryRun: false, record: o.recordLiderFetch, manual: o.manual }), read: true };
  }, { outcome: null as LiderFetchOutcome | null, read: false });
  const liderImport = plan.unit("lider-import", [liderFetch, santander], async (y) => {
    // A solo run acts on whatever the site's last read staged, whether or not this run read it.
    if (o.solo !== "lider-import" && !(await liderFetch.done).read) {
      skipAtom(y, A.liderMovements, "hourly", "no Lider BCI listing was read this hour");
      return 0;
    }
    const inserted = await runLiderImport(y, "poll", false);
    // A Tesorería payment on the BCI card is its contribuciones cuota the hour it is listed.
    if (inserted > 0) await runAtom(y, A.contribucionesBills, "lider");
    return inserted;
  }, 0);

  // Imports only when a fetch staged something new this hour (or a photo is waiting); anything
  // the gate misses is retried by the daily poll, whose pipeline runs unconditionally.
  const imports = plan.unit("imports", [mail, santander, liderImport], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.inbox, "run", "dry run");
      return { inboxRan: false, racionalRead: false };
    }
    const m = await mail.done;
    const s = await santander.done;
    const liderRead = (await liderFetch.done).read;
    // A solo run imports whatever is staged: every «new this hour» gate is open.
    const solo = o.solo === "imports";
    let inboxRan = false;
    const grocery = o.groceryInboxCount();
    // A balance poll that read the checking account drops its «últimos movimientos» xlsx in the inbox.
    const checkingRead = s.listings.includes("checking-movements");
    if (solo || m.sdSaved > 0 || m.lsSaved > 0 || m.lbSaved > 0 || grocery > 0 || checkingRead) {
      await runAtom(y, A.inbox, "run");
      inboxRan = true;
    } else {
      skipAtom(y, A.inbox, "run", "nothing new staged");
    }
    // After every import: a difference the bank's movements did not explain is notified, and a
    // new Lider capture is judged.
    if (s.differs) await runAtom(y, A.ccBankCupoCheck, "balancePoll");
    else if (liderRead) await runAtom(y, A.ccBankCupoCheck, "lider");
    let racionalRead = false;
    if (solo || m.beMsgs > 0) {
      await runAtom(y, A.fintualEmails, "apply");
      const racionalMail = await runAtom(y, A.racionalEmails, "apply");
      racionalRead = racionalMail.result.read_brokers?.includes("racional") ?? false;
    } else {
      skipAtom(y, A.fintualEmails, "apply", "no new broker mail");
      skipAtom(y, A.racionalEmails, "apply", "no new broker mail");
    }
    if (solo || m.fdSaved > 0) {
      await runAtom(y, A.fintualAcciones, "apply");
    } else {
      skipAtom(y, A.fintualAcciones, "apply", "no new document");
    }
    if (solo || m.amSaved > 0) {
      await runAtom(y, A.appleMailImport, "run");
    } else {
      skipAtom(y, A.appleMailImport, "run", "no new mail");
    }
    return { inboxRan, racionalRead };
  }, { inboxRan: false, racionalRead: false });

  // Every hour: a transfer to or from the user's checking account is mailed the moment it is made,
  // and its movement is written from the mail until the 22:00 bank feed lists it. The mail steps
  // read their mail streams (only mail new since the last run, plus what is still pending).
  const transfers = plan.unit("transfers", [imports], async (y) => {
    const sent = await runAtom(y, A.transferMails, o.dryRun ? "dry" : "run");
    // Every hour, whatever was sent: every stored notice paired against the bank rows now in, the
    // movements of fresh notices written, re-dates, and a mail-written movement past its deadline
    // fails; then the dollar wires a stored notice pays, and requests past their pay day.
    const settledTransfers = await settleStep(y, o.dryRun, A.transferNoticesSettle);
    const settledWires = await settleStep(y, o.dryRun, A.incomingWiresSettle);
    return (sent.result.inserted ?? 0) + (settledTransfers.result.inserted ?? 0) + (settledWires.result.inserted ?? 0);
  }, 0);

  // Every hour: a utility bill or gastos comunes statement is stored the hour it is mailed (its send
  // follows it to its charge). The stored bills are followed again only when charges may have landed
  // this hour — the inbox pipeline ran, a bank listing was read, or Lider wrote rows — because
  // following them rebuilds the expense lines; the daily poll follows them every night. An overdue
  // bill fails only the daily poll (its alarm is time-driven); a conflict fails here too. After the
  // transfers: a bill paid by transfer is matched against the transfer's notice.
  const bills = plan.unit("utility-bills", [transfers], async (y) => {
    const sent = await runAtom(y, A.utilityBills, o.dryRun ? "dry" : "run");
    const chargesMayHaveLanded = o.solo === "utility-bills" || (await imports.done).inboxRan || (await santander.done).listings.length > 0 || (await liderImport.done) > 0;
    let filed = 0;
    if (o.dryRun || chargesMayHaveLanded) {
      const settled = await runAtom(y, A.utilityBillsSettle, o.dryRun ? "hourlyDry" : "hourly");
      filed = settled.result.inserted ?? 0;
    } else {
      skipAtom(y, A.utilityBillsSettle, "hourly", "no bank lines landed this hour");
    }
    return { mails: sent.result.staged ?? 0, filed };
  }, { mails: 0, filed: 0 });

  // Every hour: MetLife's receipt for a cuota paid online, so its charge is on the card the hour
  // it is paid.
  const metlife = plan.unit("metlife-receipts", [imports], async (y) => (await runAtom(y, A.metlifeReceipts, o.dryRun ? "dry" : "run")).result.staged ?? 0, 0);

  // Every hour: store and courier mails about goods on their way (a «despachado … hoy» lands on
  // the calendar the hour it is mailed), then the carriers of the shipments the server lists — the
  // check asks how many are due and the carriers' step is skipped at none. They read nothing
  // another step brings in, so they start with the run.
  const shipments = plan.unit("shipments", [], (y) => runShipments(y, o.dryRun), { mails: 0, readings: 0 });

  // When the server asks: MetLife's portal — the cuota quoted this cycle, or the cuota a receipt
  // says was paid — after the receipts; and when this hour's receipts step stored a new receipt,
  // so a cuota paid this hour is read in the run that brought its receipt in.
  const metlifeRead = plan.unit("metlife-read", [metlife], async (y) => runMetlifeRead(y, o.metlifeRead, await metlife.done, o.dryRun, o.manual === true), 0);

  // Every hour: the Fintual dollar wallet's cash interest, which no mail announces (one /gql
  // request); a credit is in the ledger within the hour it posts. After the broker mail imports,
  // which write to the same wallet.
  const wallet = plan.unit("fintual-wallet", [imports], async (y) => {
    const r = await runAtom(y, A.fintualWallet, o.dryRun ? "dry" : "apply");
    return r.result.inserted ?? 0;
  }, 0);

  // When this hour's Racional mail import asked for it (`read_brokers`: a dividend or trade mail
  // the ledger has not seen, which only Racional's own record books): the crawl and its import,
  // the hour the mail arrives rather than at 22:00. A crawl that fails is tried again by the daily
  // poll, whose mail import asks the same question every night.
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
    return r.result.inserted ?? 0;
  }, 0);

  // When the server asks (once a Chile day from 07:00, and once the stored promotion ended): the
  // bank's promotions page, in a browser window of its own profile. It waits for both bank sessions'
  // units, so its Chrome never launches beside theirs — the browser locks alone would not hold it
  // back with parallel bank sessions, where each session has a lock of its own. Its failures are
  // logged, never badged. Declared last: with lanes off it runs after everything else.
  const promos = plan.unit("santander-promos", [santander, liderFetch], async (y) => {
    if (!o.dryRun && o.santanderPromosFetch == null) {
      if (o.santanderPromosSkip) skipAtom(y, A.santanderPromos, "run", o.santanderPromosSkip);
      return 0;
    }
    if (o.santanderPromosFetch) y.note(`Santander promotions — ${o.santanderPromosFetch.reason}`);
    const r = await runAtom(y, A.santanderPromos, o.dryRun ? "dry" : "run");
    return r.result.inserted ?? 0;
  }, 0);

  await plan.finish();

  const m = await mail.done;
  const s = await santander.done;
  const liderInserted = await liderImport.done;
  const mailMovements = await transfers.done;
  const b = await bills.done;
  const metlifeReceipts = await metlife.done;
  const sh = await shipments.done;
  const metlifeWrites = await metlifeRead.done;
  const walletInterest = await wallet.done;
  const racionalRows = await racional.done;
  const promosStored = await promos.done;
  const activity =
    m.sdSaved > 0 ||
    m.lsSaved > 0 ||
    m.lbSaved > 0 ||
    m.fdSaved > 0 ||
    m.amSaved > 0 ||
    m.beMsgs > 0 ||
    s.listings.length > 0 ||
    liderInserted > 0 ||
    mailMovements > 0 ||
    b.mails > 0 ||
    b.filed > 0 ||
    metlifeReceipts > 0 ||
    metlifeWrites > 0 ||
    sh.mails > 0 ||
    sh.readings > 0 ||
    walletInterest > 0 ||
    racionalRows > 0 ||
    promosStored > 0;
  if (activity) {
    x.note(
      `activity this hour: santander-docs saved=${m.sdSaved}, lider statement saved=${m.lsSaved}, ` +
        `boletas saved=${m.lbSaved}, fintual docs saved=${m.fdSaved}, apple mail saved=${m.amSaved}, broker mail=${m.beMsgs}, ` +
        `santander listings read=${s.listings.length}, lider rows=${liderInserted}, movements from transfer mails=${mailMovements}, new bill mails=${b.mails}, bills filed=${b.filed}, ` +
        `metlife receipts=${metlifeReceipts}, metlife portal writes=${metlifeWrites}, ` +
        `shipment mails=${sh.mails}, carrier date readings=${sh.readings}, ` +
        `fintual wallet interest=${walletInterest}, racional rows=${racionalRows}, santander promotions stored=${promosStored}`
    );
  }
  return { santander: s.outcome, lider: (await liderFetch.done).outcome, activity };
}
