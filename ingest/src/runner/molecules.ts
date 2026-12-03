import type { IngestRunRequest } from "nw-tracker-contracts";
import { ATOMS, runAtom, skipAtom, type Atom, type AtomForm } from "./atoms.js";
import type { StepOutcome, StepRunner } from "./steps.js";

/**
 * Small chains over the atoms (docs/ingest-polls-plan.md, «Molecules») that both polls run the
 * same way. The gates that decide whether a molecule runs stay in the polls, where they read.
 */

/** A settle task (`transfer_notices_settle`, `incoming_wires_settle`): `--dry-run` in a dry run, the server rolls back what it would write. */
export function settleStep(x: StepRunner, dryRun: boolean, atom: Atom<{ run: AtomForm; dry: AtomForm }>): Promise<StepOutcome> {
  return runAtom(x, atom, dryRun ? "dry" : "run");
}

/**
 * «MetLife read (<mode>)» when the server asked for one (`fetch:metlife --read`, `--dry-run` in a
 * dry run: the server rolls back what it would write). Returns what it wrote — paid cuotas plus a
 * new quote row — so the hourly poll counts it as activity.
 */
export async function runMetlifeRead(x: StepRunner, request: IngestRunRequest["metlife_read"], dryRun: boolean): Promise<number> {
  if (request == null) {
    // The server sends no reason with a read it leaves out (`decideMetlifeRead`).
    x.skip("MetLife read", "the server did not ask for it");
    return 0;
  }
  x.note(`MetLife read: ${request.reason}`);
  const r = await runAtom(x, ATOMS.metlifeRead, dryRun ? (`${request.mode}Dry` as const) : request.mode);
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
