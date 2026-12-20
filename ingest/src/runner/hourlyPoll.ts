import { HOURLY_POLL_UNITS, type BankProductSummaryFetchStep, type IngestRunPlannedUnit, type IngestRunRequest, type IngestRunUnit, type LiderFetchOutcome, type SantanderFetchOutcome } from "nw-tracker-contracts";
import { ATOMS as A, runAtom, skipAtom } from "./atoms.js";
import { LanePlan, type LaneOptions, type RunShape } from "./lanes.js";
import { runLiderFetch, runLiderImport } from "./liderState.js";
import { manualGapArgs, runMetlifeRead, settleStep } from "./molecules.js";
import type { StepRunner } from "./steps.js";

/**
 * The hourly poll (:30 past every hour, but the daily run's slot) — the web sessions a site would
 * rate-limit if read more often (the mail commands are the mail poll's, `mailPoll.ts`): the
 * Santander balance poll when the server asks for it: log in, send the product summary, read the movements of only
 * the products whose balance disagrees with the app, import them, and judge again (the check
 * notifies a difference the movements did not explain) — and Lider BCI's card listing when the
 * server asks. This poll only declines a bank session it
 * cannot safely open (the login is latched, or the bank was tried moments ago).
 *
 * The units (`lanes.ts`), in declared order — the order the steps run with lanes off and the
 * order the report lists them:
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

  // The inbox pipeline when a bank listing dropped the checking xlsx or a grocery photo waits; the
  // mail's documents are the mail poll's. Anything the gate misses is retried by the daily poll.
  const imports = plan.unit("imports", [santander, liderImport], async (y) => {
    if (o.dryRun) {
      skipAtom(y, A.inbox, "run", "dry run");
      return { inboxRan: false };
    }
    const s = await santander.done;
    const liderRead = (await liderFetch.done).read;
    let inboxRan = false;
    // A balance poll that read the checking account drops its «últimos movimientos» xlsx in the inbox.
    if (o.solo === "imports" || o.groceryInboxCount() > 0 || s.listings.includes("checking-movements")) {
      await runAtom(y, A.inbox, "run");
      inboxRan = true;
    } else {
      skipAtom(y, A.inbox, "run", "nothing new staged");
    }
    // After every import: a difference the bank's movements did not explain is notified, and a
    // new Lider capture is judged.
    if (s.differs) await runAtom(y, A.ccBankCupoCheck, "balancePoll");
    else if (liderRead) await runAtom(y, A.ccBankCupoCheck, "lider");
    return { inboxRan };
  }, { inboxRan: false });

  // Every hour: every stored transfer notice (the mail poll stores them) paired against the bank
  // rows now in, the movements of fresh notices written, re-dates, and a mail-written movement past
  // its deadline fails; then the dollar wires a stored notice pays, and requests past their pay day.
  const transfers = plan.unit("transfers", [imports], async (y) => {
    const settledTransfers = await settleStep(y, o.dryRun, A.transferNoticesSettle);
    const settledWires = await settleStep(y, o.dryRun, A.incomingWiresSettle);
    return (settledTransfers.result.inserted ?? 0) + (settledWires.result.inserted ?? 0);
  }, 0);

  // The stored utility bills (the mail poll stores them) followed to their charges when charges may
  // have landed this hour — the inbox pipeline ran, a bank listing was read, or Lider wrote rows —
  // because following them rebuilds the expense lines; the daily poll follows them every night. An
  // overdue bill fails only the daily poll (its alarm is time-driven); a conflict fails here too.
  const bills = plan.unit("utility-bills", [transfers], async (y) => {
    const chargesMayHaveLanded = o.solo === "utility-bills" || (await imports.done).inboxRan || (await santander.done).listings.length > 0 || (await liderImport.done) > 0;
    if (o.dryRun || chargesMayHaveLanded) {
      const settled = await runAtom(y, A.utilityBillsSettle, o.dryRun ? "hourlyDry" : "hourly");
      return settled.result.inserted ?? 0;
    }
    skipAtom(y, A.utilityBillsSettle, "hourly", "no bank lines landed this hour");
    return 0;
  }, 0);

  // Every hour: the carriers of the shipments the server lists as due a read (the mail poll stores
  // the store and courier mails). They read nothing another step brings in, so they start with the run.
  const shipments = plan.unit("shipments", [], async (y) => (await runAtom(y, A.trackShipments, o.dryRun ? "dry" : "run")).result.inserted ?? 0, 0);

  // When the server asks: MetLife's portal — the cuota quoted this cycle, or the cuota a receipt
  // the mail poll stored says was paid.
  const metlifeRead = plan.unit("metlife-read", [imports], async (y) => runMetlifeRead(y, o.metlifeRead, 0, o.dryRun, o.manual === true), 0);

  // Every hour: the Fintual dollar wallet's cash interest, which no mail announces (one /gql
  // request); a credit is in the ledger within the hour it posts. After the broker mail imports,
  // which write to the same wallet.
  const wallet = plan.unit("fintual-wallet", [imports], async (y) => {
    const r = await runAtom(y, A.fintualWallet, o.dryRun ? "dry" : "apply");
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

  const s = await santander.done;
  const liderInserted = await liderImport.done;
  const counts = {
    "santander listings read": s.listings.length,
    "lider rows": liderInserted,
    "movements from transfer notices": await transfers.done,
    "bills filed": await bills.done,
    "carrier date readings": await shipments.done,
    "metlife portal writes": await metlifeRead.done,
    "fintual wallet interest": await wallet.done,
    "santander promotions stored": await promos.done,
  };
  const activity = Object.values(counts).some((n) => n > 0);
  if (activity) x.note(`activity this hour: ${Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(", ")}`);
  return { santander: s.outcome, lider: (await liderFetch.done).outcome, activity };
}
