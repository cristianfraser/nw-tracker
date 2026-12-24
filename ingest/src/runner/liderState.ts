import fs from "node:fs";
import path from "node:path";
import {
  LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES,
  LIDER_TURNSTILE_LATCH_HOURS,
  type LiderFetchOutcome,
  type LiderLatch,
  type LiderState,
} from "nw-tracker-contracts";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { ATOMS, LIDER_LOGIN_STALL_EXIT_CODE, LIDER_TURNSTILE_EXIT_CODE, runAtom, skipAtom } from "./atoms.js";
import type { StepRunner } from "./steps.js";

/**
 * Lider BCI's card site in the runs: the fetch (`fetch:lider-bci`, which stages the open-cycle
 * listing), the import (`import:lider-movements`, sent as `card.unbilled_movements`) and the
 * facts the server decides the next hourly read from (`LiderState`).
 *
 * The fetcher writes its own latches: `.lider-login-rejected.json` (the clave was refused; the
 * bank blocks it after three failures, so it stands until the clave is replaced — only the
 * fetcher clears it) and `.lider-turnstile-failed.json` (Cloudflare's check did not pass; the
 * fetcher refuses for 20 h unless `--retry-turnstile` or `--force`). A latch file older than the last successful fetch
 * no longer stands. The runner keeps when it last tried and last succeeded in
 * `.lider-runner-state.json`.
 */

const LOGIN_REJECTED_FILE = ".lider-login-rejected.json";
const TURNSTILE_FILE = ".lider-turnstile-failed.json";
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

/** The Lider facts the run report carries. */
export function readLiderState(now: Date = new Date(), cfraserDir: string = resolveCfraserDir()): LiderState {
  const state = readRunnerState(cfraserDir);
  const lastSuccess = state.last_success_at ? Date.parse(state.last_success_at) : null;
  const stands = (at: Date | null) => at != null && (lastSuccess == null || at.getTime() > lastSuccess);
  const rejected = latchWrittenAt(cfraserDir, LOGIN_REJECTED_FILE);
  const turnstile = latchWrittenAt(cfraserDir, TURNSTILE_FILE);
  let latched: LiderLatch | null = null;
  if (stands(rejected)) latched = "login_rejected";
  else if (stands(turnstile) && now.getTime() - turnstile!.getTime() < LIDER_TURNSTILE_LATCH_HOURS * 3_600_000) latched = "turnstile";
  return { ...state, latched };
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
 * Why a requested hourly read must not run now, or null. A rejected clave always vetoes; the
 * Turnstile latch and the 35-minute gap are preventive and a manual run skips them (its fetch
 * passes `--retry-turnstile`).
 */
export function liderVeto(state: LiderState, now: Date = new Date(), manual: boolean = false): string | null {
  if (state.latched === "login_rejected") return "login latched off after the clave was rejected";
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
 * Fetch Lider BCI's listing (staged for {@link runLiderImport}). The daily poll passes
 * `--retry-turnstile`, which retries past the Turnstile latch once a day (never past a rejected
 * clave: the fetcher refuses that one whatever the flag). Returns the fetch's outcome, recorded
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
    mode === "nightly"
      ? await runAtom(x, ATOMS.liderSession, "daily")
      : // A manual hourly retries past the Turnstile latch (never past a rejected clave: the fetcher refuses that one).
        await runAtom(x, ATOMS.liderSession, "hourly", ...(opts.manual ? ["--retry-turnstile"] : []));
  // Switched off: the site was not tried, so no attempt is recorded.
  if (fetched.skipped) return null;
  const outcome: LiderFetchOutcome = fetched.ok
    ? { mode, outcome: "ok", note: null }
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
