import {
  sourcesPollUnits,
  type BankProductSummaryFetchStep,
  type IngestRunPlannedUnit,
  type IngestRunRequest,
  type IngestRunUnit,
  type LiderFetchOutcome,
  type SantanderFetchOutcome,
  type SourcesPollProfile,
} from "nw-tracker-contracts";
import { ATOMS as A, atomSwitchedOff, runAtom, skipAtom, skipAtomIfSwitchedOff } from "./atoms.js";
import { LanePlan, type LaneOptions, type Unit, type RunShape } from "./lanes.js";
import { runLiderFetch, runLiderImport } from "./liderState.js";
import { fetchCreatingDocuments, importBankFeeds, manualGapArgs, runFintualWallet, runMetlifeRead, runShipments, settleStep, type BankFeedImport } from "./molecules.js";
import type { StepRunner } from "./steps.js";

/**
 * The sources poll: the sites a poll may not read more often than hourly (Santander, Lider BCI,
 * Racional, Fintual and the portals), on the :30 grid. One graph, run with a profile
 * (`SOURCES_POLL_UNITS` names the profiles each unit runs in):
 *
 * - **`full`** — the daily slot (`DAILY_SLOT_HOUR_CHILE`, a `nightly` run): the full Santander
 *   session, every mail command once more (the mail poll's guarantee), every import whatever
 *   this run staged, the portals the server asks for, then the close: statement JSON, ledger
 *   integrity, the off-machine backups.
 * - **`regular`** — every other slot (an `hourly` run): the Santander balance poll and the Lider
 *   listing when the server asks, their imports, and the settles that read what they brought in.
 *   The mail commands are the mail poll's (`mailPoll.ts`).
 *
 * The server decided that the run happens now and what it reads; nothing here second-guesses that,
 * beyond declining a bank session it cannot safely open (a latched login, a read moments ago).
 * Gates read the steps' results (`StepResult`); the steps are the atoms of `atoms.ts`, each run in
 * its profile's form, so the step labels (stored state) are the ones each poll always had.
 *
 * Full profile, in stages (the columns are `SOURCES_POLL_UNITS`' stages):
 *
 * ```
 * start ┬─ Santander session ─────────────┐
 *       ├─ mail fetchers ─────────────────┤  (broker mail, shipments, AFP UNO and the
 *       │                                 │   Lider session start with the run too, one
 *       │                                 │   browser window at a time unless parallel
 *       │                                 │   bank sessions)
 *       │                                 ▼ barrier 1: bank lines and mail staged
 *       │   inbox pipeline → Santander imports → Lider import
 *       │                                 → mirrors, contribuciones, mortgage match
 *       │                                 ▼ barrier 2
 *       │   transfers → utility bills;  payment receipts;  MetLife receipts → read → Apple
 *       │                                 ▼
 *       └─ broker mail, Fintual catalog ─→ broker imports (after the transfers) → Fintual goals;  Racional → AFC → payslips
 *                                         ▼ barrier 3: every unit settled
 *                                 statement JSON → mirrors, cupo check → ledger integrity;  cfraser backup
 * ```
 *
 * Regular profile:
 *
 * ```
 * start ┬─ santander: balance poll → its imports ──────────────────┐
 *       └─ lider:     fetch (after the Santander session unless    │
 *                     parallel bank sessions) → import (after the  │
 *                     Santander imports) ───────────────────────────┤
 *                                                                   ▼ barrier: bank lines in
 *            imports: inbox pipeline (the checking xlsx, grocery photos) → cupo check
 *                                                                   ▼
 *            transfers (pair the notices) ─→ utility bills (follow them);  MetLife read;  wallet
 *       (the carriers need nothing: they start with the run;
 *        the promotions page, when asked, after the Santander and Lider sessions)
 * ```
 *
 * The documents that create a card or an account come before the bank's own data: the full run ends
 * the first read of the bank's mails first (`fetchCreatingDocuments`), and an import that still names
 * an account not on file is tried once more after them, in its own unit (`importBankFeeds`).
 *
 * The two profiles order their Santander imports differently on purpose: the full run imports the
 * card feed after the inbox pipeline (the statements and payment receipts it files come first);
 * the regular run imports what its balance poll staged at once, inside the session's unit.
 */

type CommonOptions = {
  dryRun: boolean;
  /**
   * A run started by hand: the portals and the bank sessions skip their preventive gap
   * (`--min-interval=0`); a regular run's Lider read passes `--retry-turnstile` (the full run's
   * always does).
   */
  manual?: boolean;
  /** The server's request to read MetLife's portal this run (`quote` | `posted`), or null. */
  metlifeRead: IngestRunRequest["metlife_read"];
  /** Why nothing the lender mails (receipts, prepayment simulations) is read this run; unset: read them. */
  lenderMailsSkip?: string;
  /** Why the copies that leave the machine are not made this run (`backupsSkip`); unset: make them. */
  backupsSkip?: string;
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

/** What only the full profile reads: the portals the server asked for tonight. */
export type FullProfileRequests = {
  profile: "full";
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
};

/** What only the regular profile reads: the bank sessions the server asked for this hour, and their vetoes. */
export type RegularProfileRequests = {
  profile: "regular";
  santanderFetch: IngestRunRequest["santander_fetch"];
  /** Why the server left the balance poll out, when it did (recorded as the unit's skip). */
  santanderSkip?: string;
  /** A reason to decline the requested bank fetch, or null to go ahead (`santanderVeto`). */
  santanderVeto: () => string | null;
  /** Photos waiting in `cfraser/grocery-receipts/inbox` — the one input no fetch stages. */
  groceryInboxCount: () => number;
  /** The server's request to read Lider BCI's card site this hour, or null. */
  liderFetch: IngestRunRequest["lider_fetch"];
  /** Why the server left the Lider read out, when it did. */
  liderSkip?: string;
  /** A reason to decline the requested Lider read, or null to go ahead (`liderVeto`). */
  liderVeto: () => string | null;
  /** The server's request to read the bank's promotions page this hour, or null (`decideSantanderPromosRead`). */
  santanderPromosFetch: IngestRunRequest["santander_promos_fetch"];
  /** Why the server left the promotions read out, when it did. */
  santanderPromosSkip?: string;
};

export type SourcesPollOptions = CommonOptions & (FullProfileRequests | RegularProfileRequests);

export type SourcesPollResult = {
  santander: SantanderFetchOutcome | null;
  lider: LiderFetchOutcome | null;
  /** A regular run that brought something in (the run report's `activity`); a full run says false. */
  activity: boolean;
};

type SantanderRead = { outcome: SantanderFetchOutcome | null; listings: BankProductSummaryFetchStep[]; differs: boolean };
type LiderRead = { outcome: LiderFetchOutcome | null; read: boolean };

export async function runSourcesPoll(x: StepRunner, o: SourcesPollOptions): Promise<SourcesPollResult> {
  const profile: SourcesPollProfile = o.profile;
  const full = o.profile === "full" ? o : null;
  const regular = o.profile === "regular" ? o : null;
  const plan = new LanePlan(x, o.lanes, {
    sink: o.units ?? null,
    describe: sourcesPollUnits(profile),
    onDeclared: o.onShapeDeclared,
    onProgress: o.onProgress,
    solo: o.solo,
  });
  const dry = o.dryRun;
  const manual = o.manual === true;
  /** What a portal step adds on a manual run: no preventive gap. */
  const gap = manualGapArgs(manual);
  /** The full profile's units before its close: what the statement JSON waits for. */
  const beforeClose: Unit<unknown>[] = [];
  const unit = <T>(
    id: string,
    after: readonly Unit<unknown>[],
    run: (y: StepRunner) => Promise<T>,
    ...idle: undefined extends T ? [idle?: T] : [T] extends [never] ? [idle?: T] : [idle: T]
  ): Unit<T> => {
    const u = plan.unit(id, after, run, ...idle);
    if (full) beforeClose.push(u);
    return u;
  };

  // ── Santander ─────────────────────────────────────────────────────────────────────────────────

  // Full: the web session — daily movements (card + checking) plus the facturación JSON.
  const santanderSession = full
    ? unit("santander-session", [], async (y): Promise<SantanderFetchOutcome | null> => {
        if (dry) {
          skipAtom(y, A.santanderSession, "full", "dry run");
          return null;
        }
        const fetched = await runAtom(y, A.santanderSession, "full");
        // Switched off: no session was opened, so the bank's state records none.
        if (fetched.skipped) return null;
        return { mode: "nightly", outcome: fetched.ok ? "ok" : "failed", note: null };
      }, null)
    : null;

  // Regular: the balance poll when the server asked for it — log in, send the product summary,
  // read the movements of only the products whose balance disagrees with the app, import them,
  // and judge again (the check notifies a difference the movements did not explain).
  const santander = regular
    ? unit("santander", [], async (y): Promise<SantanderRead> => {
        let outcome: SantanderFetchOutcome | null = null;
        let listings: BankProductSummaryFetchStep[] = [];
        let differs = false;
        if (dry) {
          skipAtom(y, A.santanderSession, "balancePoll", "dry run");
        } else if (regular.santanderFetch == null) {
          // The server's reason; none from a server before skip reasons.
          if (regular.santanderSkip) skipAtom(y, A.santanderSession, "balancePoll", regular.santanderSkip);
        } else {
          const { mode, reason } = regular.santanderFetch;
          const veto = regular.santanderVeto();
          if (skipAtomIfSwitchedOff(y, A.santanderSession, "balancePoll")) {
            // Left out by the setup's switch.
          } else if (veto) {
            skipAtom(y, A.santanderSession, "balancePoll", `declined — ${veto}`);
            outcome = { mode, outcome: "vetoed", note: veto };
          } else {
            y.note(`${mode} — ${reason}`);
            const poll = await runAtom(y, A.santanderSession, "balancePoll", ...gap);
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
            const cards = listings.includes("card-movements");
            const feeds: BankFeedImport[] = [];
            if (cards) feeds.push((...extra) => runAtom(y, A.santanderMovements, "balancePoll", ...extra));
            if (listings.includes("checking-usd-movements")) feeds.push((...extra) => runAtom(y, A.checkingUsdMovements, "balancePoll", ...extra));
            // What creates accounts here: the statements and cartolas the mail poll staged.
            await importBankFeeds(y, feeds, async () => void (await runAtom(y, A.inbox, "run")));
            if (cards) {
              await runAtom(y, A.ccPaymentMirrors, "balancePoll");
              await runAtom(y, A.contribucionesBills, "balancePoll");
            }
          }
        }
        return { outcome, listings, differs };
      }, { outcome: null, listings: [], differs: false })
    : null;

  // ── Mail and the inbox (full) ─────────────────────────────────────────────────────────────────

  // Documents out of Gmail once more: Santander's monthly PDFs, Lider boletas, the BCI Lider
  // statement, Fintual's Acciones documents and certificado, Apple's mails, the AFC's cartolas, the employer's
  // payslips. Ledger-keyed, so a no-op except when the mail poll missed something.
  const mail = full
    ? unit("mail", [], async (y) => {
        let afcCartolasSaved = 0;
        let payslipMailsSaved = 0;
        for (const atom of [A.santanderDocs, A.liderBoletas, A.liderStatements, A.fintualDocs, A.fintualCertificadoMail, A.appleMailFetch, A.afcCartolas, A.bukPayslipMails]) {
          // The bank documents create the cards and accounts the bank's own data names below.
          if (!dry && (atom === A.santanderDocs || atom === A.liderStatements)) {
            await fetchCreatingDocuments(y, atom);
            continue;
          }
          const r = await runAtom(y, atom, dry ? "dry" : "run");
          if (dry) continue;
          if (atom === A.afcCartolas) afcCartolasSaved = r.result.staged ?? 0;
          if (atom === A.bukPayslipMails) payslipMailsSaved = r.result.staged ?? 0;
        }
        return { afcCartolasSaved, payslipMailsSaved };
      }, { afcCartolasSaved: 0, payslipMailsSaved: 0 })
    : null;

  // The inbox pipeline, once nothing writes the inbox any more.
  const inbox = full && santanderSession && mail
    ? unit("inbox", [santanderSession, mail], async (y) => {
        await runAtom(y, A.inbox, dry ? "dry" : "run");
      })
    : null;

  // The card movements the session staged (and the dollar account's capture from the same
  // session: confirms its ledger rows, inserts nothing).
  const santanderImports = inbox
    ? unit("santander-imports", [inbox], async (y) => {
        if (dry) {
          await runAtom(y, A.santanderMovements, "dry");
          await runAtom(y, A.checkingUsdMovements, "dry");
          return;
        }
        await importBankFeeds(
          y,
          [(...extra) => runAtom(y, A.santanderMovements, "run", ...extra), (...extra) => runAtom(y, A.checkingUsdMovements, "run", ...extra)],
          // The document fetch once more, for one that failed or stopped short above.
          async () => {
            await fetchCreatingDocuments(y, A.santanderDocs);
            await runAtom(y, A.inbox, "run");
          }
        );
      })
    : null;

  // ── Lider BCI (both) ──────────────────────────────────────────────────────────────────────────

  // Its card listing: its own session (with the run, after Santander's unless the bank sessions may
  // overlap). The full run always reads it; the regular one when the server asks.
  const liderFetch = unit("lider-fetch", [], async (y): Promise<LiderRead> => {
    if (full) {
      const outcome = await runLiderFetch(y, "nightly", { dryRun: dry, record: o.recordLiderFetch });
      return { outcome, read: !dry && atomSwitchedOff(A.liderSession) === null };
    }
    const r = regular!;
    if (dry) {
      skipAtom(y, A.liderSession, "hourly", "dry run");
      return { outcome: null, read: false };
    }
    if (r.liderFetch == null) {
      if (r.liderSkip) skipAtom(y, A.liderSession, "hourly", r.liderSkip);
      return { outcome: null, read: false };
    }
    const veto = r.liderVeto();
    if (veto) {
      skipAtom(y, A.liderSession, "hourly", `declined — ${veto}`);
      return { outcome: { mode: "poll", outcome: "vetoed", note: veto }, read: false };
    }
    if (skipAtomIfSwitchedOff(y, A.liderSession, "hourly")) return { outcome: null, read: false };
    y.note(`Lider BCI — ${r.liderFetch.reason}`);
    return { outcome: await runLiderFetch(y, "poll", { dryRun: false, record: o.recordLiderFetch, manual: o.manual }), read: true };
  }, { outcome: null, read: false });

  // Imported after Santander's feeds, so the card imports reach the server in the order they always did.
  const liderImport = unit("lider-import", [liderFetch, (santanderImports ?? santander)!], async (y) => {
    if (full) return runLiderImport(y, "nightly", dry);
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

  // ── Imports and card checks ───────────────────────────────────────────────────────────────────

  // Regular: the inbox pipeline when a bank listing dropped the checking xlsx or a grocery photo
  // waits (the mail's documents are the mail poll's; anything the gate misses, the full run
  // imports); then the cupo check: a difference the bank's movements did not explain is notified,
  // and a new Lider capture is judged.
  const imports = regular && santander
    ? unit("imports", [santander, liderImport], async (y) => {
        if (dry) {
          skipAtom(y, A.inbox, "run", "dry run");
          return { inboxRan: false };
        }
        const s = await santander.done;
        const liderRead = (await liderFetch.done).read;
        let inboxRan = false;
        // A balance poll that read the checking account drops its «últimos movimientos» xlsx in the inbox.
        if (o.solo === "imports" || regular.groceryInboxCount() > 0 || s.listings.includes("checking-movements")) {
          await runAtom(y, A.inbox, "run");
          inboxRan = true;
        } else {
          skipAtom(y, A.inbox, "run", "nothing new staged");
        }
        if (s.differs) await runAtom(y, A.ccBankCupoCheck, "balancePoll");
        else if (liderRead) await runAtom(y, A.ccBankCupoCheck, "lider");
        return { inboxRan };
      }, { inboxRan: false })
    : null;

  // Full: the second payment-mirror pass (a same-day payment's card evidence only lands with the
  // feeds); a Tesorería payment the feed just listed in a due month is the property's contribuciones
  // cuota; the mortgage cuota in the ledger against the card line that paid it (either side waiting past
  // its deadline fails).
  const cardChecks = full
    ? unit("card-checks", [liderImport], async (y) => {
        if (dry) {
          await runAtom(y, A.ccPaymentMirrors, "dry");
          await runAtom(y, A.contribucionesBills, "dry");
          return;
        }
        await runAtom(y, A.ccPaymentMirrors, "run");
        await runAtom(y, A.contribucionesBills, "run");
        await runAtom(y, A.mortgageCardMatch, "run");
      })
    : null;

  // ── Settles (both) ────────────────────────────────────────────────────────────────────────────

  // Every stored transfer notice paired against the bank rows now in, the movements of fresh notices
  // written, re-dates, a mail-written movement past its deadline fails; then the dollar wires a
  // stored notice pays, and requests past their pay day. The full run sends the transfer mails
  // first (new since the last run, plus pending).
  const transfers = unit("transfers", [(cardChecks ?? imports)!], async (y) => {
    if (full) await runAtom(y, A.transferMails, dry ? "dry" : "run");
    if (full) await runAtom(y, A.termDepositMails, dry ? "dry" : "run");
    const settledTransfers = await settleStep(y, dry, A.transferNoticesSettle);
    const settledWires = await settleStep(y, dry, A.incomingWiresSettle);
    // A deposit nobody mails about again matures, and one just credited to checking closes.
    const settledDeposits = await settleStep(y, dry, A.termDepositsSettle);
    return (settledTransfers.result.inserted ?? 0) + (settledWires.result.inserted ?? 0) + (settledDeposits.result.inserted ?? 0);
  }, 0);

  // Full: payment processors' receipts (Flow, Pago Fácil): who a «PAGOS.FLOW.CL» / «PAGO FACIL»
  // charge actually paid. The card lines they pair with are in by now.
  if (cardChecks) {
    unit("payment-receipts", [cardChecks], async (y) => {
      await runAtom(y, A.paymentReceiptMails, dry ? "dry" : "run");
    });
  }

  // Utility bills (ENEL, Metrogas), each followed to the card or checking charge that paid it.
  // Full: the bill mails, then every stored bill, whether or not a mail was sent (overdue bills fail
  // here, their alarm being time-driven). Regular: only when charges may have landed this hour — the
  // inbox pipeline ran, a bank listing was read, or Lider wrote rows — because following them
  // rebuilds the expense lines; a conflict fails here too.
  const bills = unit("utility-bills", [transfers], async (y) => {
    if (full) {
      await runAtom(y, A.utilityBills, dry ? "dry" : "run");
      await runAtom(y, A.utilityBillsSettle, dry ? "dailyDry" : "daily");
      return 0;
    }
    const chargesMayHaveLanded =
      o.solo === "utility-bills" || (await imports!.done).inboxRan || (await santander!.done).listings.length > 0 || (await liderImport.done) > 0;
    if (dry || chargesMayHaveLanded) {
      const settled = await runAtom(y, A.utilityBillsSettle, dry ? "hourlyDry" : "hourly");
      return settled.result.inserted ?? 0;
    }
    skipAtom(y, A.utilityBillsSettle, "hourly", "no bank lines landed this hour");
    return 0;
  }, 0);

  // Goods on their way. Full: the store and courier mails once more (new and pending), then the
  // carriers when a shipment is due a read. Regular: the carriers of the shipments the server lists
  // as due (the mail poll stores the mails). They read nothing another step brings in, so they
  // start with the run.
  const shipments = unit("shipments", [], async (y) => {
    if (full) return (await runShipments(y, dry)).readings;
    return (await runAtom(y, A.trackShipments, dry ? "dry" : "run")).result.inserted ?? 0;
  }, 0);

  // ── MetLife, Apple, the Fintual wallet ────────────────────────────────────────────────────────

  // Full: MetLife's prepayment simulations and its receipts for cuotas paid online,
  // then its portal when the server asks or the receipts step just stored a new receipt.
  const metlife = cardChecks
    ? unit("metlife", [cardChecks], async (y) => {
        if (o.lenderMailsSkip) {
          skipAtom(y, A.mortgageSimulations, dry ? "dry" : "run", o.lenderMailsSkip);
          skipAtom(y, A.metlifeReceipts, dry ? "dry" : "run", o.lenderMailsSkip);
          await runMetlifeRead(y, o.metlifeRead, 0, dry, manual);
          return;
        }
        await runAtom(y, A.mortgageSimulations, dry ? "dry" : "run");
        const receipts = await runAtom(y, A.metlifeReceipts, dry ? "dry" : "run");
        await runMetlifeRead(y, o.metlifeRead, receipts.result.staged ?? 0, dry, manual);
      })
    : null;

  // Full: Apple's mails, once the card lines they explain are in:
  // which app each charge paid for.
  if (metlife) {
    unit("apple", [metlife], async (y) => {
      await runAtom(y, A.appleMailImport, dry ? "dry" : "run");
    });
  }

  // Regular: MetLife's portal when the server asks — the cuota quoted this cycle, or the cuota a
  // receipt the mail poll stored says was paid.
  const metlifeRead = imports ? unit("metlife-read", [imports], async (y) => runMetlifeRead(y, o.metlifeRead, 0, dry, manual), 0) : null;

  // Regular: the Fintual dollar wallet's cash interest, which no mail announces (one /gql request);
  // a credit is in the ledger within the hour it posts. (The full run reads it with the broker imports.)
  const wallet = imports
    ? unit("fintual-wallet", [imports], async (y) => {
        const r = dry ? await runAtom(y, A.fintualWallet, "dry") : await runFintualWallet(y);
        return r.result.inserted ?? 0;
      }, 0)
    : null;

  // ── Brokers and portals (full) ────────────────────────────────────────────────────────────────

  if (full && mail) {
    // Broker e-mail: the change detector (its mail read with the run), and the Fintual / Racional
    // mail imports — after the transfers, since a deposit mail and a transfer notice may name one
    // checking debit.
    const brokerFetch = unit("broker-fetch", [], async (y) => {
      if (!dry) await runAtom(y, A.brokerFetch, "run");
    });
    // Fintual's asset catalog (read at most every 28 days; no dependency; a browser only to sign in again): the names
    // the broker mail planner resolves a fund by when the positions read lacks it, so the imports
    // wait for it (about 4 minutes when it reads). One that fails or is switched off holds nothing back.
    const fintualCatalog = unit("fintual-catalog", [], async (y) => {
      await runAtom(y, A.fintualCatalog, dry ? "dry" : "run");
    });
    const brokerImports = unit("broker-imports", [brokerFetch, fintualCatalog, transfers], async (y) => {
      if (dry) {
        await runAtom(y, A.brokerCheck, "dry");
        await runAtom(y, A.fintualPositions, "dry");
        await runAtom(y, A.fintualEmails, "dry");
        await runAtom(y, A.fintualCertificado, "dry");
        await runAtom(y, A.racionalEmails, "dry");
        await runAtom(y, A.budaHistory, "dry");
        await runAtom(y, A.budaApi, "dry");
        return { racionalRead: false, racionalMailsWait: false, racionalListStaged: false };
      }
      await runAtom(y, A.brokerCheck, "run");
      await runAtom(y, A.fintualPositions, "apply");
      await runAtom(y, A.fintualEmails, "apply");
      await runAtom(y, A.fintualCertificado, "apply");
      await runAtom(y, A.fintualAcciones, "apply");
      await runAtom(y, A.dj1929Waiting, "apply");
      await runAtom(y, A.budaHistory, "apply");
      await runAtom(y, A.budaApi, "apply");
      await runFintualWallet(y);
      const racionalMail = await runAtom(y, A.racionalEmails, "apply");
      return {
        racionalRead: racionalMail.result.read_brokers?.includes("racional") ?? false,
        racionalMailsWait: (racionalMail.result.mails_waiting ?? 0) > 0,
        racionalListStaged: (racionalMail.result.racional_lists_staged ?? 0) > 0,
      };
    }, { racionalRead: false, racionalMailsWait: false, racionalListStaged: false });

    // Fintual's goals and what each is worth. The server asks for this unit alone on the evening
    // schedule their values follow; here it is one more read a day.
    unit("fintual-goals", [brokerImports], async (y) => {
      await runAtom(y, A.fintualGoals, dry ? "dry" : "apply");
    });

    // Racional, only when the broker mail asked for it.
    const racional = unit("racional", [brokerImports], async (y) => {
      if (dry) {
        await runAtom(y, A.racionalMovements, "dry");
      } else if (o.solo === "racional" || (await brokerImports.done).racionalRead) {
        y.note(o.solo === "racional" ? "run by hand — fetching" : "e-mail reported new Racional activity — fetching");
        await runAtom(y, A.racionalFetch, "run", ...gap);
        await runAtom(y, A.racionalMovements, "apply");
        // A mail that waited may have what it lacked in the list just read (a portfolio's liquidation).
        if ((await brokerImports.done).racionalMailsWait) await runAtom(y, A.racionalEmails, "apply");
      } else {
        skipAtom(y, A.racionalFetch, "run", "no e-mail said anything moved");
        // A list with a held row books it once its account is on file: sent again without another crawl.
        if ((await brokerImports.done).racionalListStaged) await runAtom(y, A.racionalMovements, "apply");
      }
    });

    // AFP UNO, when the server asks: the balance, and the certificates when its cuotas moved. The one
    // portal nothing else feeds: it starts with the run.
    unit("afp-uno", [], async (y) => {
      if (full.afpUnoFetch == null) {
        skipAtom(y, A.afpUno, "apply", "the server did not ask for it tonight");
      } else if (dry) {
        skipAtom(y, A.afpUno, "apply", `dry run (asked: ${full.afpUnoFetch.reason})`);
      } else {
        y.note(`AFP UNO: ${full.afpUnoFetch.reason}`);
        await runAtom(y, A.afpUno, "apply", ...gap);
      }
    });

    // The AFC, when the server expects a contribution (from the 14th after a payroll month until it
    // is in the ledger) or a cartola mail was staged tonight: the stated balance (report only) and
    // the certificate of paid contributions, sent with the staged cartolas; a new contribution is
    // written at its pay date, a cartola's true-up at its saldo day. After Racional: the portals
    // after the inbox run one after another.
    const afc = unit("afc", [mail, racional], async (y) => {
      const { afcCartolasSaved } = await mail.done;
      const afcFetch = full.afcFetch ?? (afcCartolasSaved > 0 ? { reason: `${afcCartolasSaved} cartola mail(s) staged tonight` } : null);
      if (afcFetch == null) {
        skipAtom(y, A.afc, "apply", "no contribution expected and no cartola mail tonight");
      } else if (dry) {
        skipAtom(y, A.afc, "apply", `dry run (asked: ${afcFetch.reason})`);
      } else {
        y.note(`AFC: ${afcFetch.reason}`);
        const args: string[] = [...gap];
        if (afcFetch.expected_period) args.push(`--expect=${afcFetch.expected_period}`);
        if (afcFetch.overdue) args.push("--overdue");
        await runAtom(y, A.afc, "apply", ...args);
      }
      // That read sends the mailed cartolas beside the certificate. Where the site's sign-in is off they are sent alone.
      if (atomSwitchedOff(A.afc) === null) skipAtom(y, A.afcMailedCartolas, "apply", "the AFC read sends the mailed cartolas with its certificate");
      else if (dry) skipAtom(y, A.afcMailedCartolas, "apply", "dry run");
      else await runAtom(y, A.afcMailedCartolas, "apply");
    });

    // Payslips, when the server asks — the portal from the 1st through the 15th for last month's copy
    // (skipped by the fetcher once on file), the import alone while the newest one waits for its
    // deposit (the cartola pairs it) — or when a payslip mail was staged tonight.
    unit("payslips", [mail, afc], async (y) => {
      const { payslipMailsSaved } = await mail.done;
      const payslips =
        full.payslips ?? (payslipMailsSaved > 0 ? { fetch: false, reason: `${payslipMailsSaved} payslip mail(s) staged tonight`, period: null } : null);
      if (payslips == null) {
        skipAtom(y, A.importPayslips, "run", "the server did not ask and no payslip mail came tonight");
      } else if (dry) {
        skipAtom(y, A.importPayslips, "run", `dry run (asked: ${payslips.reason})`);
      } else {
        y.note(`payslips: ${payslips.reason}${full.payslips && payslipMailsSaved > 0 ? `; ${payslipMailsSaved} payslip mail(s) staged tonight` : ""}`);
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

    // The holiday calendars, then the exchanges' sessions (each library read at most once a week, the
    // reference check once a month): no browser, no dependency. Two steps, so a failure of one is
    // badged alone and the other still runs.
    unit("holiday-calendars", [], async (y) => {
      await runAtom(y, A.holidayCalendars, dry ? "dry" : "run");
      await runAtom(y, A.marketSessions, dry ? "dry" : "run");
    });

    // Who issues each US-listed security, from the SEC (read at most every 28 days; no browser, no
    // dependency): the estate-tax meter's situs facts and the catalog page's issuer countries.
    unit("sec-issuers", [], async (y) => {
      await runAtom(y, A.secIssuers, dry ? "dry" : "run");
    });

    // The database copy that leaves the machine: the newest snapshot, encrypted, into a Gmail label
    // (no dependency: it reads the server's snapshot folder).
    unit("db-backup-mail", [], async (y) => {
      if (o.backupsSkip) return skipAtom(y, A.dbBackupMail, dry ? "dry" : "run", o.backupsSkip);
      await runAtom(y, A.dbBackupMail, dry ? "dry" : "run");
    });
  }

  // ── The promotions page (regular) ─────────────────────────────────────────────────────────────

  // When the server asks (once a Chile day from 07:00, and once the stored promotion ended): the
  // bank's promotions page, in a browser window of its own profile. It waits for both bank sessions'
  // units, so its Chrome never launches beside theirs — the browser locks alone would not hold it
  // back with parallel bank sessions, where each session has a lock of its own. Its failures are
  // logged, never badged.
  const promos =
    regular && santander
      ? unit("santander-promos", [santander, liderFetch], async (y) => {
          if (!dry && regular.santanderPromosFetch == null) {
            if (regular.santanderPromosSkip) skipAtom(y, A.santanderPromos, "run", regular.santanderPromosSkip);
            return 0;
          }
          if (regular.santanderPromosFetch) y.note(`Santander promotions — ${regular.santanderPromosFetch.reason}`);
          const r = await runAtom(y, A.santanderPromos, dry ? "dry" : "run");
          return r.result.inserted ?? 0;
        }, 0)
      : null;

  // ── The close (full) ──────────────────────────────────────────────────────────────────────────

  if (full) {
    // Once everything else settled: the statement JSON cross-check, and the facturaciones no PDF owns.
    const statementJson = plan.unit("statement-json", [...beforeClose], async (y) => {
      await runAtom(y, A.santanderStatements, dry ? "report" : "apply");
    });

    // The payments of the facturaciones just written, each paired with its checking debit; then the
    // banks' own cupos against the app's, once the facturaciones are in: a cupo is judged once,
    // and one judged before them reports as a difference what the statement was about to explain. A failed
    // statement import does not stop it: the reading would go unjudged for as long as that lasts.
    const statementChecks = plan.unit("statement-checks", [statementJson], async (y) => {
      if (dry) {
        skipAtom(y, A.ccPaymentMirrors, "afterStatements", "dry run");
        skipAtom(y, A.ccBankCupoCheck, "run", "dry run");
        return;
      }
      await runAtom(y, A.ccPaymentMirrors, "afterStatements");
      await runAtom(y, A.ccBankCupoCheck, "run");
    });

    // The ledger's invariants (units never below zero, the checking anchor the cartolas derive, links
    // that resolve) over everything the run wrote: findings are keyed notifications, the step passes.
    plan.unit("ledger-integrity", [statementChecks], async (y) => {
      await runAtom(y, A.ledgerIntegrity, dry ? "dry" : "run");
    });

    // The off-machine copy of cfraser/ into Google Drive, last: once every other unit settled nothing
    // else writes under cfraser/ (lock files, renames, inbox moves), so the file list holds.
    plan.unit("cfraser-backup", [statementJson], async (y) => {
      if (o.backupsSkip) return skipAtom(y, A.cfraserBackup, dry ? "dry" : "run", o.backupsSkip);
      await runAtom(y, A.cfraserBackup, dry ? "dry" : "run");
    });
  }

  await plan.finish();

  const lider = (await liderFetch.done).outcome;
  if (full) return { santander: await santanderSession!.done, lider, activity: false };

  const s = await santander!.done;
  const counts = {
    "santander listings read": s.listings.length,
    "lider rows": await liderImport.done,
    "movements from transfer notices": await transfers.done,
    "bills filed": await bills.done,
    "carrier date readings": await shipments.done,
    "metlife portal writes": await metlifeRead!.done,
    "fintual wallet interest": await wallet!.done,
    "santander promotions stored": await promos!.done,
  };
  const activity = Object.values(counts).some((n) => n > 0);
  if (activity) x.note(`activity this hour: ${Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(", ")}`);
  return { santander: s.outcome, lider, activity };
}
