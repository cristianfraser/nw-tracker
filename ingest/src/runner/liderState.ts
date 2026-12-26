import fs from "node:fs";
import path from "node:path";
import {
  LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES,
  LIDER_HAND_CHECK_COMMAND,
  LIDER_TURNSTILE_LATCH_HOURS,
  type LiderFetchOutcome,
  type LiderLatch,
  type LiderState,
} from "nw-tracker-contracts";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { ATOMS, LIDER_HAND_CHECK_EXIT_CODE, LIDER_LOGIN_STALL_EXIT_CODE, LIDER_TURNSTILE_EXIT_CODE, runAtom, skipAtom } from "./atoms.js";
import type { StepRunner } from "./steps.js";

/**
 * Lider BCI's card site in the runs: the fetch (`fetch:lider-bci`, which stages the open-cycle
 * listing), the import (`import:lider-movements`, sent as `card.unbilled_movements`) and the
 * facts the server decides the next hourly read from (`LiderState`).
 *
 * The fetcher writes its own latches: `.lider-login-rejected.json` (the clave was refused; the
 * bank blocks it after three failures, so it stands until the clave is replaced — only the
 * fetcher clears it; one older than the last successful fetch no longer stands) and
 * `.lider-hand-check-needed.json` (the saved session ended or the site shows its bot check: a person
 * signs in with `--hand-check`, which removes it). That second latch is only an installation's that says
 * "solve_bot_check": false in `lider-fetch.json`. Every other one lets the program pass the check: no run
 * waits for a person, and a failed check is `.lider-turnstile-failed.json` instead, for 20 h unless `--retry-turnstile`. The runner
 * keeps when it last tried and last succeeded in `.lider-runner-state.json`.
 */

const LOGIN_REJECTED_FILE = ".lider-login-rejected.json";
const HAND_CHECK_FILE = ".lider-hand-check-needed.json";
const TURNSTILE_FILE = ".lider-turnstile-failed.json";
const FETCH_FILE = "lider-fetch.json";
/** The fetcher's browser profile, which a `--hand-check` run makes. */
const PROFILE_DIR = ".lider-browser-profile";
const RUNNER_STATE_FILE = ".lider-runner-state.json";

type RunnerState = { last_attempt_at: string | null; last_success_at: string | null };

function runnerStateFile(cfraserDir: string): string {
  return path.join(cfraserDir, RUNNER_STATE_FILE);
}

function readRunnerState(cfraserDir: string): RunnerState {
  const file = runnerStateFile(cfraserDir);
  if (!fs.existsSync(file)) return { last_attempt_at: null, last_success_at: null };
  // json-ok: this module wrote the file (writeFileAtomic below)
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RunnerState>;
  return { last_attempt_at: parsed.last_attempt_at ?? null, last_success_at: parsed.last_success_at ?? null };
}

function latchWrittenAt(cfraserDir: string, name: string): Date | null {
  const file = path.join(cfraserDir, name);
  return fs.existsSync(file) ? fs.statSync(file).mtime : null;
}

/** `lider-fetch.json` does not say who passes the bot check: it does not parse, or the switch is no boolean. */
class LiderSwitchError extends Error {}

/**
 * Whether the program passes the site's bot check: on where the file, or its switch, is absent; anything
 * else than a boolean throws. The fetcher reads it the same way (`solves_bot_check`,
 * ingest/python/lider_hand_check.py): `server/contracts/data/liderBotCheckSwitchCases.json` is asserted by both.
 */
export function programPassesCheck(cfraserDir: string): boolean {
  const file = path.join(cfraserDir, FETCH_FILE);
  if (!fs.existsSync(file)) return true;
  try {
    return parseJsonWith(z.object({ solve_bot_check: z.boolean().default(true) }), fs.readFileSync(file, "utf8"), file).solve_bot_check;
  } catch (err) {
    throw new LiderSwitchError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

/** Whether the site waits for a person: nobody signed in from this computer yet, or the fetcher asked for one. */
export function liderSignInNeeded(cfraserDir: string = resolveCfraserDir()): boolean {
  if (programPassesCheck(cfraserDir)) return false;
  return !fs.existsSync(path.join(cfraserDir, PROFILE_DIR)) || fs.existsSync(path.join(cfraserDir, HAND_CHECK_FILE));
}

/** The Lider facts the run report carries ({@link reportedLiderState}). */
export function readLiderState(cfraserDir: string = resolveCfraserDir(), now: Date = new Date()): LiderState {
  const state = readRunnerState(cfraserDir);
  const lastSuccess = state.last_success_at ? Date.parse(state.last_success_at) : null;
  const rejected = latchWrittenAt(cfraserDir, LOGIN_REJECTED_FILE);
  let latched: LiderLatch | null = null;
  const stands = (at: Date | null): at is Date => at != null && (lastSuccess == null || at.getTime() > lastSuccess);
  if (stands(rejected)) latched = "login_rejected";
  else if (programPassesCheck(cfraserDir)) {
    const failed = latchWrittenAt(cfraserDir, TURNSTILE_FILE);
    if (stands(failed) && now.getTime() - failed.getTime() < LIDER_TURNSTILE_LATCH_HOURS * 3_600_000) latched = "turnstile";
  } else if (fs.existsSync(path.join(cfraserDir, HAND_CHECK_FILE))) latched = "hand_check";
  return { ...state, latched };
}

/**
 * {@link readLiderState} for what must go on whatever Lider's file holds: a run's report carries every
 * other source too. Null, and a line in the log, where the file does not say who passes the check; the
 * fetcher then refuses to run, naming the file, and its failed step is what tells the owner.
 */
export function reportedLiderState(log: (line: string) => void, cfraserDir: string = resolveCfraserDir()): LiderState | null {
  try {
    return readLiderState(cfraserDir);
  } catch (err) {
    if (!(err instanceof LiderSwitchError)) throw err;
    log(`Lider BCI's state is left out: ${err.message}`);
    return null;
  }
}

/** Record a fetch the runner made (a vetoed one is no attempt). */
export function recordLiderFetch(
  outcome: LiderFetchOutcome | null,
  at: Date = new Date(),
  cfraserDir: string = resolveCfraserDir()
): void {
  if (outcome == null || outcome.outcome === "vetoed") return;
  const state = readRunnerState(cfraserDir);
  state.last_attempt_at = at.toISOString();
  if (outcome.outcome === "ok") state.last_success_at = at.toISOString();
  writeFileAtomic(runnerStateFile(ensureDir(cfraserDir)), JSON.stringify(state, null, 2));
}

/**
 * Why a requested hourly read must not run now, or null. A rejected clave and a wait for a person
 * always veto. The Turnstile latch and the 35-minute gap are preventive and a manual run skips them.
 */
export function liderVeto(state: LiderState | null, now: Date = new Date(), manual: boolean = false): string | null {
  // The file is broken: the fetcher says so before it opens the site.
  if (state === null) return null;
  if (state.latched === "login_rejected") return "login latched off after the clave was rejected";
  if (state.latched === "hand_check") return `the site waits for a person to sign in: ${LIDER_HAND_CHECK_COMMAND}`;
  if (state.latched === "turnstile" && !manual) return `Turnstile failed less than ${LIDER_TURNSTILE_LATCH_HOURS} h ago`;
  if (!manual && state.last_attempt_at) {
    const minutes = (now.getTime() - Date.parse(state.last_attempt_at)) / 60_000;
    if (minutes < LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES) {
      return `last attempt ${Math.floor(minutes)} min ago — waiting ${LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES} min`;
    }
  }
  return null;
}

/**
 * Fetch Lider BCI's listing (staged for {@link runLiderImport}) with the saved session: a run signs
 * in only where the program passes the check. The daily poll and a manual run pass `--retry-turnstile`,
 * which goes past that latch and never past a rejected clave. Returns the fetch's outcome, recorded
 * the moment the site was tried, so a run that dies later still keeps the gap; null in a dry run
 * or with the source switched off, which open no session.
 */
export async function runLiderFetch(
  x: StepRunner,
  mode: LiderFetchOutcome["mode"],
  opts: { dryRun: boolean; record: (outcome: LiderFetchOutcome) => void; manual?: boolean }
): Promise<LiderFetchOutcome | null> {
  if (opts.dryRun) {
    skipAtom(x, ATOMS.liderSession, mode === "nightly" ? "daily" : "hourly", "dry run");
    return null;
  }
  const fetched =
    mode === "nightly" ? await runAtom(x, ATOMS.liderSession, "daily") : await runAtom(x, ATOMS.liderSession, "hourly", ...(opts.manual ? ["--retry-turnstile"] : []));
  // Switched off: the site was not tried, so no attempt is recorded.
  if (fetched.skipped) return null;
  const outcome: LiderFetchOutcome = fetched.ok
    ? { mode, outcome: "ok", note: null }
    : fetched.code === LIDER_HAND_CHECK_EXIT_CODE
      ? { mode, outcome: "failed", note: "a person has to sign in (--hand-check)" }
      : fetched.code === LIDER_TURNSTILE_EXIT_CODE
        ? { mode, outcome: "turnstile", note: "Cloudflare Turnstile did not pass" }
        : fetched.code === LIDER_LOGIN_STALL_EXIT_CODE
          ? { mode, outcome: "failed", note: "login stalled on /login (no refusal)" }
          : { mode, outcome: "failed", note: fetched.timedOut ? "timed out" : `exit ${fetched.code}` };
  opts.record(outcome);
  return outcome;
}

/**
 * Import what Lider BCI's fetch staged — run even when the fetch failed: it sends whatever an
 * earlier fetch left staged. Returns the rows the import wrote.
 */
export async function runLiderImport(x: StepRunner, mode: LiderFetchOutcome["mode"], dryRun: boolean): Promise<number> {
  if (dryRun) {
    await runAtom(x, ATOMS.liderMovements, "dry");
    return 0;
  }
  const imported = await runAtom(x, ATOMS.liderMovements, mode === "nightly" ? "daily" : "hourly");
  return imported.result.inserted ?? 0;
}
