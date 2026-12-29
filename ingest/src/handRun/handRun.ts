/**
 * A command run by hand (`npm run <script> -w nw-tracker-ingest`, outside any run the server asked
 * for) behaves as the runner's step of it does:
 *
 * - it consults the source switches of `cfraser/setup.json` (`atomSwitchedOff`, the runner's own
 *   rule): a command whose source is switched off is not started, unless `--force-source` asks for
 *   this one run;
 * - what it reports (`reportStepResult`, `reportKeyedNotices`) reaches the server, as one step of a
 *   hand-run report (`ingestHandRunReportSchema`) with the installation's switches, so the keyed
 *   notices it judged open and end exactly as under the runner.
 *
 * Only a script that is an atom's is a hand run (`ALL_ATOMS`): the service, the runner, the setup
 * and one-off tools report nothing. A command the runner or another hand run started already has
 * its result file (`NW_INGEST_STEP_RESULT`) and is that run's step, not a hand run. The Python
 * scripts (`fetch:lider-bci`, `organize:inbox`, the parsers) have no preload: by hand they neither
 * consult the switches nor report; the inbox pipeline that runs them does.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IngestHandRunReport } from "nw-tracker-contracts";
import { ALL_ATOMS, atomSwitchedOff, type Atom } from "../runner/atoms.js";
import { runStepRecord } from "../runner/steps.js";
import { reportedSourceSwitches } from "../setup/setupConfig.js";
import { readStepResult } from "../stepResult.js";

/** Runs a command whose source is switched off, for this one run. */
export const FORCE_SOURCE_FLAG = "--force-source";

/**
 * The atoms a hand run of `script` with `args` is: every atom of that script, narrowed to the ones
 * a form of which starts with the run's first argument when the script serves several
 * (`server-task <task>`). Empty for a script no atom runs.
 */
export function handRunAtoms(script: string, args: readonly string[], atoms: readonly Atom[] = ALL_ATOMS): Atom[] {
  const ofScript = atoms.filter((a) => a.script === script);
  if (ofScript.length <= 1) return ofScript;
  const first = args.find((a) => !a.startsWith("--"));
  const named = ofScript.filter((a) => Object.values(a.forms).some((f) => f.args[0] === first));
  return named.length > 0 ? named : ofScript;
}

/**
 * Why a hand run of these atoms is left out by the setup's switches, or null when it runs: every
 * atom it could be must be switched off (a script shared by atoms of different sources, with no
 * argument naming one, runs).
 */
export function handRunSwitchedOff(atoms: readonly Atom[], switchedOff: (atom: Atom) => string | null = atomSwitchedOff): string | null {
  if (atoms.length === 0) return null;
  const reasons = atoms.map(switchedOff);
  return reasons.every((r) => r !== null) ? reasons[0]! : null;
}

/**
 * Whether these arguments only report: `--dry-run`, or a command that writes only with `--apply`
 * (an atom with an `--apply` form and a dry one) run without it. A dry run is not reported at all:
 * it judged nothing, and a report would store the switches and log a run.
 */
export function handRunIsDry(args: readonly string[], atoms: readonly Atom[]): boolean {
  if (args.includes("--dry-run")) return true;
  return !args.includes("--apply") && atoms.some((a) => a.forms.apply?.args.includes("--apply") && a.forms.dry !== undefined);
}

/** The hand run's report: the command as one step (none when a switch left it out), and the switches. */
export function handRunReport(run: {
  script: string;
  startedAt: Date;
  finishedAt: Date;
  exitCode: number;
  dryRun: boolean;
  /** The step's result file; null when the command was left out. */
  resultFile: string | null;
}): IngestHandRunReport {
  const seconds = Math.max(0, Math.round((run.finishedAt.getTime() - run.startedAt.getTime()) / 1000));
  return {
    command: run.script,
    started_at: run.startedAt.toISOString(),
    finished_at: run.finishedAt.toISOString(),
    exit_code: run.exitCode,
    dry_run: run.dryRun,
    steps: run.resultFile === null ? [] : [runStepRecord(run.script, run.exitCode === 0, seconds, readStepResult(run.resultFile))],
    ...reportedSourceSwitches(),
  };
}

/** A new, empty result file for a hand run, which its children write to as a step's do. */
export function newHandRunResultFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-ingest-hand-run-"));
  return path.join(dir, "step-result.json");
}
