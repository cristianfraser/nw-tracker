import type { IngestRunRequest } from "nw-tracker-contracts";
import { ATOMS, runAtom, type Atom, type AtomForm } from "./atoms.js";
import type { StepOutcome, StepRunner } from "./steps.js";

/**
 * Small chains over the atoms (docs/ingest-polls-plan.md, «Molecules») that both polls run the
 * same way. The gates that decide whether a molecule runs stay in the polls, where they read.
 */

/** An atom with the `apply` / `report` forms: `<label> (apply)` with `--apply`, or `<label> (report only)`. */
export function applyOrReport(x: StepRunner, atom: Atom<{ apply: AtomForm; report: AtomForm }>, apply: boolean): Promise<StepOutcome> {
  return runAtom(x, atom, apply ? "apply" : "report");
}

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
    x.note("=== MetLife read (not asked)");
    return 0;
  }
  x.note(`MetLife read: ${request.reason}`);
  const r = await runAtom(x, ATOMS.metlifeRead, dryRun ? (`${request.mode}Dry` as const) : request.mode);
  return (r.result.inserted ?? 0) + (r.result.staged ?? 0);
}
