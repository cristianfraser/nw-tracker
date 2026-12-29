import type { IngestRunRequest } from "nw-tracker-contracts";
import { ATOMS, runAtom, skipAtom, type Atom, type AtomForm } from "./atoms.js";
import type { StepOutcome, StepRunner } from "./steps.js";
import { WAIT_FOR_ACCOUNT_FLAG } from "../stagedFiles.js";

/**
 * Small chains over the atoms (docs/ingest-polls-plan.md, «Molecules») that both polls run the
 * same way. The gates that decide whether a molecule runs stay in the polls, where they read.
 */

/**
 * The arguments that lift a fetcher's preventive gap (the run guard's 30 minutes since its last
 * attempt) on a manual run; none on a scheduled one. Never `--force`, which some fetchers also
 * read as «download again».
 */
export function manualGapArgs(manual: boolean): string[] {
  return manual ? ["--min-interval=0"] : [];
}

/** A settle task (`transfer_notices_settle`, `incoming_wires_settle`): `--dry-run` in a dry run, the server rolls back what it would write. */
export function settleStep(x: StepRunner, dryRun: boolean, atom: Atom<{ run: AtomForm; dry: AtomForm }>): Promise<StepOutcome> {
  return runAtom(x, atom, dryRun ? "dry" : "run");
}

/** How long a full poll goes on with one fetcher's first read of a mailbox before it leaves the rest to the next poll. */
export const FIRST_READ_MAX_MS = 45 * 60_000;

/**
 * A mail fetcher whose documents create accounts (a card's statements, an account's cartolas), run
 * until its first read of the mailbox is done: one run of it reads for half a step's limit, oldest
 * month first, so the current card's statement would come a poll later than the bank's own data. Goes
 * on only while each run reads further, and at most {@link FIRST_READ_MAX_MS}. Once the first read is
 * over it is one run.
 */
export async function fetchCreatingDocuments(x: StepRunner, atom: Atom<{ run: AtomForm; dry: AtomForm }>, now: () => number = Date.now): Promise<void> {
  const until = now() + FIRST_READ_MAX_MS;
  let before = -1;
  for (;;) {
    const r = await runAtom(x, atom, "run");
    const read = r.result.first_read;
    if (!r.ok || !read || read.done >= read.total || read.done <= before || now() >= until) return;
    before = read.done;
  }
}

/** One import of what a bank session staged, in the form the poll runs it in; `extra` goes after its arguments. */
export type BankFeedImport = (...extra: string[]) => Promise<StepOutcome>;

/**
 * The imports of a bank session's data, in order. One that stops at a card or account not on file yet
 * passes and waits; once every import had its try, `createAccounts` runs the steps whose documents
 * create accounts, and each waiting import is tried a second and last time, under its own label: what
 * is still not known then waits, staged, for the next run (a notice once it is late, `bankFeedWaiting.ts`).
 */
export async function importBankFeeds(x: StepRunner, imports: readonly BankFeedImport[], createAccounts: () => Promise<void>): Promise<void> {
  const waiting: BankFeedImport[] = [];
  for (const run of imports) {
    if ((await run(WAIT_FOR_ACCOUNT_FLAG)).result.waiting_for_account) waiting.push(run);
  }
  if (waiting.length === 0) return;
  x.note("bank data names an account not on file yet: the documents that create accounts, then its import once more");
  await createAccounts();
  for (const run of waiting) await run(WAIT_FOR_ACCOUNT_FLAG);
}

/**
 * Fintual's wallet read, then its mails once more when the read sent the list of trades a waiting mail's company name
 * needs (`brokers/mailsWaiting.ts`): they book in the same run.
 */
export async function runFintualWallet(x: StepRunner): Promise<StepOutcome> {
  const r = await runAtom(x, ATOMS.fintualWallet, "apply");
  if (r.result.listed_trades_sent) await runAtom(x, ATOMS.fintualEmails, "apply");
  return r;
}

/**
 * «MetLife read (<mode>)» when the server asked for one (`fetch:metlife --read`, `--dry-run` in a
 * dry run: the server rolls back what it would write), or, when it did not, a `posted` read once
 * this run's receipts step stored a receipt the server had not seen (`receiptsStored`): the server
 * decided before that receipt was in, and the cuota it names is read now, not a run later. Returns
 * what it wrote — paid cuotas plus a new quote row — so the hourly poll counts it as activity. A
 * manual run reads without the fetcher's 30-minute gap (`--min-interval=0`).
 */
export async function runMetlifeRead(
  x: StepRunner,
  asked: IngestRunRequest["metlife_read"],
  receiptsStored: number,
  dryRun: boolean,
  manual: boolean
): Promise<number> {
  const request = asked ?? (receiptsStored > 0 ? { mode: "posted" as const, reason: `${receiptsStored} payment receipt(s) stored this run` } : null);
  if (request == null) {
    // The server sends no reason with a read it leaves out (`decideMetlifeRead`).
    x.skip("MetLife read", "the server did not ask for it");
    return 0;
  }
  x.note(`MetLife read: ${request.reason}`);
  const r = await runAtom(x, ATOMS.metlifeRead, dryRun ? (`${request.mode}Dry` as const) : request.mode, ...manualGapArgs(manual));
  return (r.result.inserted ?? 0) + (r.result.staged ?? 0);
}

/**
 * Goods on their way, both polls: «Shipment check» sends the store and courier mails and asks the
 * server how many shipments a carrier should read now (`shipments_due`); «Track shipments» runs
 * only when that count is not zero. A check that reported no count (it failed before asking)
 * leaves the carriers to run, as before.
 */
export async function runShipments(x: StepRunner, dryRun: boolean): Promise<{ mails: number; readings: number }> {
  const check = await runAtom(x, ATOMS.shipmentMails, dryRun ? "dry" : "run");
  if (check.result.shipments_due === 0) {
    skipAtom(x, ATOMS.trackShipments, dryRun ? "dry" : "run", "no shipment due a carrier read");
    return { mails: check.result.staged ?? 0, readings: 0 };
  }
  const tracking = await runAtom(x, ATOMS.trackShipments, dryRun ? "dry" : "run");
  return { mails: check.result.staged ?? 0, readings: tracking.result.inserted ?? 0 };
}
