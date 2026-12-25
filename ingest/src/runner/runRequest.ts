import { spawnSync } from "node:child_process";
import { backupsSkip as backupsSkipReason, lenderReceiptsSkip as lenderReceiptsSkipReason, lenderSkip, reportedSourceSwitches } from "../setup/setupConfig.js";
import fs from "node:fs";
import path from "node:path";
import {
  SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES,
  ingestRunPoll,
  sourcesPollProfile,
  type LiderFetchOutcome,
  type IngestPollKind,
  type IngestRunCompletion,
  type IngestRunPlannedUnit,
  type IngestRunProgress,
  type IngestRunRequest,
  type IngestRunUnit,
  type SantanderState,
} from "nw-tracker-contracts";
import { brokersWithMailsWaiting } from "../brokers/mailsWaiting.js";
import { hasPendingGroceryReceipts } from "../grocery/stagedReceipts.js";
import { resolveCfraserDir, resolveRepoRoot } from "../paths.js";
import { INGEST_JOB_ENV } from "../serverApi.js";
import { lastRunAt } from "../runGuard.js";
import { lastSuccessfulSantanderFetchAt } from "../santander/fetchHistory.js";
import { santanderLoginLatch } from "../santander/loginLatch.js";
import { runStartDueAtoms, recordMailRunOutcomes } from "../mailPoll/dueState.js";
import { runMailPoll } from "./mailPoll.js";
import { liderVeto, readLiderState, recordLiderFetch } from "./liderState.js";
import { runSourcesPoll } from "./sourcesPoll.js";
import { readRunGates, type RunGates } from "./runGates.js";
import { logStamp, processStepRunner, type StepRunner } from "./steps.js";

/**
 * One run the server asked for, end to end: the log file, the runner, the facts the report
 * carries. The service's runners are the only runners.
 */

const LOG_BY_KIND = { nightly: "daily-poll.log", hourly: "hourly-poll.log", mail: "mail-poll.log" } as const;
/** The hourly and mail poll logs rotate at 5 MB, one generation kept. */
const HOURLY_LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/** The bank facts the server decides the next balance poll from. */
export function readSantanderState(): SantanderState {
  const latched = santanderLoginLatch.isLatched();
  const kind = latched ? santanderLoginLatch.latchKind() : null;
  return {
    last_attempt_at: lastRunAt("santander")?.toISOString() ?? null,
    last_success_at: lastSuccessfulSantanderFetchAt()?.toISOString() ?? null,
    login_latched: latched,
    // Why, while latched (left out otherwise: the skew rule).
    ...(kind ? { login_latch: kind } : {}),
  };
}

/**
 * Why a requested bank fetch must not run now, or null. A latched login (a rejected clave, a
 * confirmation step) always vetoes; the
 * 35-minute gap is preventive and a manual run skips it.
 */
export function santanderVeto(state: SantanderState, now: Date = new Date(), manual: boolean = false): string | null {
  if (state.login_latched) return "login latched off after a credentials rejection or a confirmation step";
  if (!manual && state.last_attempt_at) {
    const minutes = (now.getTime() - Date.parse(state.last_attempt_at)) / 60_000;
    if (minutes < SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES) {
      return `last attempt ${Math.floor(minutes)} min ago — waiting ${SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES} min`;
    }
  }
  return null;
}

/**
 * Receipts waiting for the grocery import: photos in the inbox, plus one for staged receipts with
 * something still to do (a photo uploaded in the app is staged directly, and its import may not
 * have run yet).
 */
function groceryInboxCount(): number {
  const dir = path.join(resolveCfraserDir(), "grocery-receipts", "inbox");
  const inbox = fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".")).length
    : 0;
  return inbox + (hasPendingGroceryReceipts() ? 1 : 0);
}

function openRunLog(kind: IngestPollKind): number {
  const file = path.join(resolveCfraserDir(), LOG_BY_KIND[kind]);
  if (kind !== "nightly" && fs.existsSync(file) && fs.statSync(file).size > HOURLY_LOG_ROTATE_BYTES) {
    fs.renameSync(file, `${file}.1`);
  }
  return fs.openSync(file, "a");
}

function notifyDailyPollFailure(failed: number): void {
  // A desktop alert; harmless where osascript is missing.
  spawnSync("osascript", [
    "-e",
    `display notification "${failed} step(s) failed — see the app or cfraser/daily-poll.log" with title "nw-tracker sources poll (full) failed"`,
  ]);
}

/**
 * The environment of the run's steps: the service's, with the run's queue job in
 * {@link INGEST_JOB_ENV} (so what the steps send lands on that job), or without one.
 */
export function runStepEnv(request: Pick<IngestRunRequest, "job_id">, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env[INGEST_JOB_ENV];
  if (request.job_id != null) env[INGEST_JOB_ENV] = String(request.job_id);
  return env;
}

export async function runRequestedRun(
  request: IngestRunRequest,
  deps: {
    makeRunner?: (logFd: number) => StepRunner;
    gates?: RunGates;
    /** Gets the run's planned shape once the poll declared its units, before any settled. */
    onShape?: (units: IngestRunPlannedUnit[]) => void;
    /** Gets the run's whole state each time it changes, after the shape. */
    onProgress?: (progress: Omit<IngestRunProgress, "seq">) => void;
    /** Whether a backup passphrase is in the Keychain (tests name it: theirs must not depend on the machine's). */
    backupPassphraseStored?: () => boolean;
  } = {}
): Promise<IngestRunCompletion> {
  // The service reads its gates once at start and hands them in; a run started any other way reads them now.
  const gates = deps.gates ?? readRunGates();
  const dryRun = gates.dryRun;
  // A unit run (one unit of a poll, by hand) logs in its poll's file and runs that poll's runner in solo mode.
  const poll = ingestRunPoll(request);
  const solo = request.kind === "unit" ? request.unit : undefined;
  const runName = solo === undefined ? request.kind : `${poll} unit ${solo}`;
  const logFd = openRunLog(poll);
  const lanes = { parallel: gates.parallelLanes, parallelBankSessions: gates.parallelBankSessions };
  const x =
    deps.makeRunner?.(logFd) ??
    processStepRunner({ cwd: path.join(resolveRepoRoot(), "ingest"), logFd, env: runStepEnv(request), concurrent: lanes.parallel });
  const startedAt = new Date().toISOString();
  // The run's shape, held here so a poll that throws still reports the units it declared.
  const units: IngestRunUnit[] = [];
  const shape = () => (units.length > 0 ? { units } : {});
  try {
    x.note(`${runName} run ${request.run_id} starting (${request.reason}; dry-run=${dryRun ? 1 : 0}; parallel lanes=${lanes.parallel ? 1 : 0}, parallel bank sessions=${lanes.parallelBankSessions ? 1 : 0})`);
    const manual = request.manual === true;
    if (manual) x.note("manual run: preventive guards skipped");
    // An install with no cuota that MetLife mails a receipt for has none to read: the step is left out, not failed.
    const lenderReceiptsSkip = lenderReceiptsSkipReason("metlife");
    const lenderSimulationsSkip = lenderSkip("metlife");
    const shared = { dryRun, lanes, units, onShapeDeclared: deps.onShape, onProgress: deps.onProgress, solo, ...(lenderReceiptsSkip ? { lenderReceiptsSkip } : {}), ...(lenderSimulationsSkip ? { lenderSimulationsSkip } : {}) };
    // An install that never turned the off-machine copies on has no passphrase or Drive access for them.
    const backupsSkip = backupsSkipReason(deps.backupPassphraseStored);
    const common = { ...shared, ...(backupsSkip ? { backupsSkip } : {}), manual, metlifeRead: request.metlife_read, recordLiderFetch: (outcome: LiderFetchOutcome) => recordLiderFetch(outcome) };
    const result =
      poll === "mail"
        ? await runMailPoll(x, {
            ...shared,
            manual,
            due: new Map(runStartDueAtoms(new Date()).map((d) => [d.atom, d.reason])),
            brokersWithMailsWaiting,
            recordOutcomes: (outcomes) => recordMailRunOutcomes(outcomes, new Date()),
          })
        : sourcesPollProfile(poll) === "full"
          ? await runSourcesPoll(x, {
              ...common,
              profile: "full",
              afpUnoFetch: request.afp_uno_fetch,
              afcFetch: request.afc_fetch,
              payslips: request.payslips,
            })
          : await runSourcesPoll(x, {
              ...common,
              profile: "regular",
              santanderFetch: request.santander_fetch,
              santanderSkip: request.santander_skip,
              santanderVeto: () => santanderVeto(readSantanderState(), new Date(), manual),
              groceryInboxCount,
              liderFetch: request.lider_fetch,
              liderSkip: request.lider_skip,
              santanderPromosFetch: request.santander_promos_fetch,
              santanderPromosSkip: request.santander_promos_skip,
              liderVeto: () => liderVeto(readLiderState(), new Date(), manual),
            });
    const failed = x.steps.filter((s) => !s.ok).length;
    x.note(`${runName} run ${request.run_id} finished with ${failed} failed step(s)`);
    if (request.kind === "nightly" && failed > 0 && !dryRun) notifyDailyPollFailure(failed);
    return {
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      exit_code: failed,
      steps: x.steps,
      dry_run: dryRun,
      activity: result.activity,
      santander: result.santander,
      santander_state: readSantanderState(),
      lider: result.lider,
      lider_state: readLiderState(),
      ...shape(),
      ...reportedSourceSwitches(),
    };
  } catch (err) {
    fs.writeSync(logFd, `${logStamp()} *** run crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    return {
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      exit_code: 70,
      steps: [...x.steps, { label: "runner crashed", ok: false, seconds: 0 }],
      dry_run: dryRun,
      activity: false,
      santander: null,
      santander_state: readSantanderState(),
      lider: null,
      lider_state: readLiderState(),
      ...shape(),
      ...reportedSourceSwitches(),
    };
  } finally {
    fs.closeSync(logFd);
  }
}
