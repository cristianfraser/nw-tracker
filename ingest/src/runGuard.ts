import path from "node:path";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "./paths.js";
import type { BankName } from "./config.js";
import { withFileLockSync } from "./fileLock.js";
import { log } from "./log.js";
import { readJsonStateFile } from "./stateFile.js";
import { parseNonNegativeNumber } from "./numberArgs.js";
import { ClassifiedStepError } from "./stepFailure.js";

/**
 * Minimum gap between runs against the same bank.
 *
 * The intended pattern is one crawl a day — no more traffic than checking the site by hand. What
 * actually drew attention was a burst of development runs in one hour, so the guard exists to make
 * that pattern take deliberate effort rather than happen by reflex.
 */
export const DEFAULT_MIN_INTERVAL_MINUTES = 30;

/**
 * The gap a command waits for: `--min-interval=<minutes>`, else {@link DEFAULT_MIN_INTERVAL_MINUTES}.
 * A manual run passes `--min-interval=0` (the gap is preventive; `--force` is kept for a person).
 * A value that is not a number ≥ 0 throws.
 */
export function minIntervalArg(argv: readonly string[]): number {
  const arg = argv.find((a) => a.startsWith("--min-interval="));
  return arg === undefined ? DEFAULT_MIN_INTERVAL_MINUTES : parseNonNegativeNumber("--min-interval", arg.slice("--min-interval=".length));
}

type RunState = Partial<Record<BankName, string>>;

function stateFile(): string {
  return path.join(ensureDir(resolveCfraserDir()), ".scraper-run-state.json");
}

/** No file is «no history»; a corrupt one throws — it must not read as «the bank was never tried». */
function readState(): RunState {
  return (readJsonStateFile(stateFile()) ?? {}) as RunState;
}

export function lastRunAt(bank: BankName): Date | null {
  const raw = readState()[bank];
  if (!raw) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Throw unless enough time has passed since the last run against this bank.
 *
 * Recorded on attempt rather than on success: a failed run still sent traffic, and repeated retries
 * are exactly what the guard is meant to slow down. `--force` bypasses it and says so in the log.
 */
export function assertRunAllowed(bank: BankName, minIntervalMinutes: number, force: boolean): void {
  // Check and record under one lock: a poll may run several portals at once (parallel lanes), each
  // recording its attempt in this one file — an unlocked write would drop another bank's attempt.
  withFileLockSync(stateFile(), () => checkAndRecord(bank, minIntervalMinutes, force));
}

function checkAndRecord(bank: BankName, minIntervalMinutes: number, force: boolean): void {
  const previous = lastRunAt(bank);
  if (previous) {
    const elapsedMinutes = (Date.now() - previous.getTime()) / 60_000;
    if (elapsedMinutes < minIntervalMinutes) {
      const waitMinutes = Math.ceil(minIntervalMinutes - elapsedMinutes);
      if (!force) {
        throw new ClassifiedStepError(
          { class: "transient", kind: "min_gap" },
          `Last ${bank} run was ${Math.floor(elapsedMinutes)} min ago; minimum gap is ` +
            `${minIntervalMinutes} min. Wait ${waitMinutes} min, pass --force to override, ` +
            `or --min-interval=<minutes> to change the limit.`,
        );
      }
      log(`--force: running ${Math.floor(elapsedMinutes)} min after the previous ${bank} run`);
    }
  }
  recordRun(bank);
}

function recordRun(bank: BankName): void {
  const state = readState();
  state[bank] = new Date().toISOString();
  writeFileAtomic(stateFile(), JSON.stringify(state, null, 2));
}
