import {
  HOURLY_UNITS_MOVED_TO_MAIL,
  POLL_UNITS,
  isIngestPollKind,
  FEEDER_RUNS_PATH,
  addCalendarMonths,
  feederAlreadyRanSchema,
  feederBusySchema,
  ingestRunRequestSchema,
  type IngestPollKind,
  type IngestRunKind,
  type IngestRunRequest,
  type SourceId,
  type SourceSwitchesReport,
} from "nw-tracker-contracts";
import { insertAppMessage, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { sourceOffSkip, sourceSwitchedOff, storeReportedSourceSwitches } from "./sourceSwitches.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { firstImportWaitsForRates } from "./firstImport.js";
import { serverConfig } from "./config.js";
import { InputError } from "./inputError.js";
import { ingestFeederHeaders, resolveIngestServiceUrl } from "./ingestFeeder.js";
import { DAILY_RUN_REPEAT_WINDOW_MINUTES } from "./dailyRunLog.js";
import {
  decideAfcFetch,
  decideAfpUnoFetch,
  decideIngestRun,
  decideMetlifeRead,
  decidePayslipsRun,
  metlifeQuoteSlotAtOrBefore,
  decideLiderPoll,
  decideSantanderPromosRead,
  decideSantanderBalancePoll,
  pollRequest,
  pollSkip,
  type IngestSchedulerDecision,
} from "./ingestRunPolicy.js";
import { latestPayslip, latestSalaryPayslipPeriod } from "./payslipsApply.js";
import { metlifeReadInputs } from "./mortgageLenderQuotes.js";
import { santanderPromosReadInputs } from "./cardPromotions/santanderPromosReadInputs.js";
import { latestUnemploymentFundContributionPeriod } from "./unemploymentFundBalanceApply.js";
import {
  lastAnsweredSlot,
  lastJobSlot,
  latestRecordedIngestRun,
  lastMetlifeReadRequestedAt,
  latestLiderState,
  latestSantanderState,
  markIngestRunNotStarted,
  markIngestRunRequested,
  markIngestRunSkipped,
} from "./ingestRuns.js";
import { INGEST_SERVICE_RESOURCE } from "./jobKinds.js";
import {
  claimJob,
  enqueueJob,
  ingestRunKindOfJob,
  ingestUnitJobKey,
  jobKindForIngestRun,
  jobPayload,
  queuedByDedupeKey,
  releaseJob,
  supersedeJob,
  type JobRow,
} from "./jobQueue.js";
import { DISPATCH_FAILURE_RETRY_MS } from "./jobQueuePolicy.js";
import { notifyJobQueue } from "./jobQueueSignal.js";
import { guardRuntime } from "./runtimeErrors.js";
import { ScheduledJob, atStartThen, nextAlignedMs } from "./schedulerKernel.js";

/**
 * The server's side of the run protocol (docs/ingest-split-plan.md, Phase 2; through the job
 * queue since docs/job-queue-plan.md, phase 2): every tick reads the wall clock, `ingest_runs` and
 * the queue, lets `decideIngestRun` pick the slot that is due, and queues it; the executor
 * dispatches it to the ingest service (`dispatchIngestJob`). A fixed-interval tick, not a timer
 * set for the daily slot: timers stall while the machine sleeps, the wall clock does not, so the first tick after a wake sees the missed
 * slot. Off unless `INGEST_SCHEDULER_ENABLED=1`, which only the primary instance's LaunchAgent
 * sets (never the root `.env`, which every dev server loads).
 */

const TICK_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
export const INGEST_UNREACHABLE_TITLE = "Ingest service unreachable";
/** The condition that notification reports; resolved by the next dispatch the service answers. */
export const INGEST_UNREACHABLE_CONDITION_KEY = "ingest-unreachable";
/** The worker name of jobs the ingest service runs (the resource it holds, as a worker). */
export const INGEST_SERVICE_WORKER = INGEST_SERVICE_RESOURCE;

/**
 * On only with `INGEST_SCHEDULER_ENABLED=1`, and never on an instance with
 * `BACKGROUND_JOBS_ENABLED=0` whatever else says so: a second scheduler would start every
 * bank run twice (`config.ts`).
 */
export function ingestSchedulerEnabled(): boolean {
  return serverConfig().ingestScheduler;
}

/**
 * When the latest nightly run that reported was recorded (clean or failed), or null. A run written
 * off as lost covers no slot: the hourly poll that waited behind it still runs.
 */
function lastNightlyRecordedAt(): Date | null {
  return latestRecordedIngestRun("nightly", { reportedOnly: true })?.at ?? null;
}

export type FeederAnswer =
  | { status: "accepted" }
  | { status: "busy"; detail: string }
  | { status: "unreachable"; detail: string };

/** POST the run request to the ingest service. Never throws: every failure is an answer. */
export async function requestFeederRun(request: IngestRunRequest, env?: NodeJS.ProcessEnv): Promise<FeederAnswer> {
  const runId = request.run_id;
  try {
    const res = await fetch(`${resolveIngestServiceUrl(env)}${FEEDER_RUNS_PATH}`, {
      method: "POST",
      headers: ingestFeederHeaders(env),
      body: JSON.stringify(ingestRunRequestSchema.parse(request)),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 202) return { status: "accepted" };
    const text = await res.text();
    if (res.status === 409) {
      let parsed: unknown = null;
      try {
        // json-ok: not JSON reads as null; the body only feeds the zod safeParse calls below
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      // The feeder is running, or already ran, THIS run: the answer to an earlier request with
      // the same id was lost (a timeout), and its report will come.
      if (feederAlreadyRanSchema.safeParse(parsed).success) return { status: "accepted" };
      const busy = feederBusySchema.safeParse(parsed);
      if (busy.success && busy.data.running.run_id === runId) return { status: "accepted" };
      return {
        status: "busy",
        detail: busy.success
          ? `running a ${busy.data.running.kind} run since ${busy.data.running.started_at}`
          : text.slice(0, 200),
      };
    }
    return { status: "unreachable", detail: `HTTP ${res.status}: ${text.slice(0, 200)}` };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    return { status: "unreachable", detail: [err instanceof Error ? err.message : String(err), cause].filter(Boolean).join(" — ") };
  }
}

type RunRequestExtras = {
  santanderFetch: IngestRunRequest["santander_fetch"];
  afpUnoFetch: IngestRunRequest["afp_uno_fetch"];
  afcFetch: IngestRunRequest["afc_fetch"];
  payslips: IngestRunRequest["payslips"];
  metlifeRead: IngestRunRequest["metlife_read"];
  liderFetch: IngestRunRequest["lider_fetch"];
  santanderPromosFetch: IngestRunRequest["santander_promos_fetch"];
  /** Hourly: why the balance poll / the Lider read / the promotions read was left out (shown on the run's unit). */
  santanderSkip: string | undefined;
  liderSkip: string | undefined;
  santanderPromosSkip: string | undefined;
};

/** What a run of `kind` requested now carries besides its kind: the same rules for a slot and a manual run. */
function runRequestExtras(kind: IngestPollKind, now: Date, { manual }: { manual: boolean }): RunRequestExtras {
  // An hourly poll opens the bank to compare its balances with the app (`decideSantanderBalancePoll`)
  // and reads Lider BCI's card site (the nightly always does) unless a latch stands, the site was
  // tried moments ago, or the daily slot is near (`decideLiderPoll`); a left-out read says why.
  // A source the installation switched off (`sourceSwitches.ts`) is asked for nothing, and says so where a skip is shown.
  const off = (source: SourceId) => {
    const skip = sourceOffSkip(source);
    return skip === null ? null : { skip };
  };
  const santander = kind === "hourly" ? (off("santander") ?? decideSantanderBalancePoll({ now, state: latestSantanderState(), manual })) : null;
  const lider = kind === "hourly" ? (off("lider") ?? decideLiderPoll({ now, state: latestLiderState(), manual })) : null;
  // The bank's promotions page: once a Chile day from 07:00, and again once the stored promotion ended.
  const promos = kind === "hourly" ? (off("santander") ?? decideSantanderPromosRead({ now, ...santanderPromosReadInputs(now), manual })) : null;
  // With the payroll portal off the payslips the mail brought are still imported: only the portal's read is dropped.
  const payslips = kind === "nightly" ? decidePayslipsRun({ now, latest: latestPayslip() }) : null;
  return {
    santanderFetch: pollRequest(santander),
    santanderSkip: pollSkip(santander),
    // Every nightly reads AFP UNO's balance; the read fetches the certificates when its cuotas moved.
    afpUnoFetch: kind === "nightly" && !sourceSwitchedOff("afp-uno") ? decideAfpUnoFetch() : null,
    // A nightly reads the AFC from the 14th after a payroll month until its contribution is in.
    afcFetch:
      kind === "nightly" && !sourceSwitchedOff("afc")
        ? decideAfcFetch({ now, latestSalaryPayslipPeriod: latestSalaryPayslipPeriod(), latestContributionPeriod: latestUnemploymentFundContributionPeriod() })
        : null,
    // A nightly reads the payroll portal from the 1st until last month's payslip is stored, and
    // re-imports while the newest payslip waits for its deposit.
    payslips: payslips && sourceSwitchedOff("buk") ? { ...payslips, fetch: false } : payslips,
    // Either kind reads the mortgage lender's portal while the cycle's quote is missing (from 07:00
    // on the loan's cuota day) or a payment receipt names a cuota the ledger lacks; at most once an hour.
    // The mail poll reads the portal only for a receipt it brought in itself (`runMetlifeRead`).
    metlifeRead: kind === "mail" || sourceSwitchedOff("metlife") ? null : decideMetlifeRead({ now, ...metlifeReadInputs(), lastReadRequestedAt: lastMetlifeReadRequestedAt() }),
    liderFetch: pollRequest(lider),
    liderSkip: pollSkip(lider),
    santanderPromosFetch: pollRequest(promos),
    santanderPromosSkip: pollSkip(promos),
  };
}

function extrasNote(e: RunRequestExtras): string {
  return (
    (e.santanderFetch ? `; Santander ${e.santanderFetch.mode}: ${e.santanderFetch.reason}` : "") +
    (e.santanderSkip ? `; no Santander poll: ${e.santanderSkip}` : "") +
    (e.afpUnoFetch ? `; AFP UNO: ${e.afpUnoFetch.reason}` : "") +
    (e.afcFetch ? `; AFC: ${e.afcFetch.reason}` : "") +
    (e.payslips ? `; payslips: ${e.payslips.reason}` : "") +
    (e.metlifeRead ? `; MetLife ${e.metlifeRead.mode}: ${e.metlifeRead.reason}` : "") +
    (e.liderFetch ? `; Lider BCI: ${e.liderFetch.reason}` : "") +
    (e.liderSkip ? `; no Lider BCI read: ${e.liderSkip}` : "") +
    (e.santanderPromosFetch ? `; Santander promotions: ${e.santanderPromosFetch.reason}` : "") +
    (e.santanderPromosSkip ? `; no Santander promotions read: ${e.santanderPromosSkip}` : "")
  );
}

export const SCHEDULER_ENQUEUED_BY = "scheduler";
export const MANUAL_ENQUEUED_BY = "manual";
export const MANUAL_RUN_REASON = "manual: requested from the Activity page";
const HOUR_MS = 3_600_000;
/** A run the service did not take (busy, or silent) is offered again after this long. */
export const INGEST_DISPATCH_RETRY_MS = TICK_MS;

/**
 * What an ingest job carries: the slot it answers (a manual run's is the request instant) and,
 * on a run the user started by hand («Run now», the queue's Retry), `manual: true` — the run skips
 * the preventive bank guards. The marker is structured state; nothing reads the job's reason text.
 */
export type IngestJobPayload = { slot: string; manual?: true; poll?: IngestPollKind; unit?: string };

export function ingestJobIsManual(job: JobRow): boolean {
  return jobPayload<IngestJobPayload>(job).manual === true;
}

function ingestKindOfJob(job: JobRow): IngestRunKind {
  const kind = ingestRunKindOfJob(job.kind);
  if (!kind) throw new Error(`Job ${job.id} (${job.kind}) is not an ingest run`);
  return kind;
}

export function ingestJobSlot(job: JobRow): Date {
  const slot = jobPayload<IngestJobPayload>(job).slot;
  const d = new Date(slot);
  if (typeof slot !== "string" || Number.isNaN(d.getTime())) throw new Error(`Ingest job ${job.id} has no slot: ${job.payload_json}`);
  return d;
}

/**
 * The stored unit id of a `unit` job naming a unit this version does not know, null for every other
 * job. Such a row was written by a newer version (read after a rollback): history, listed by its id
 * and never run or queued again. A payload naming no poll and unit at all is corrupt and not excused
 * here: `ingestUnitOfJob` throws on it.
 */
export function unknownUnitOfJob(job: JobRow): string | null {
  if (job.kind !== jobKindForIngestRun("unit")) return null;
  const { poll, unit } = jobPayload<IngestJobPayload>(job);
  if (typeof poll !== "string" || typeof unit !== "string" || knownUnit(poll, unit)) return null;
  return unit;
}

function knownUnit(poll: string, unit: string): boolean {
  if (!isIngestPollKind(poll)) return false;
  // A finished hourly unit job may name a unit the mail poll has since taken (`HOURLY_UNITS_MOVED_TO_MAIL`); none is queued (migration 462).
  return unitInPollTable(poll, unit) || (poll === "hourly" && (HOURLY_UNITS_MOVED_TO_MAIL as readonly string[]).includes(unit));
}

/** The poll and unit a `unit` job runs; throws on a job whose payload does not name them. */
export function ingestUnitOfJob(job: JobRow): { poll: IngestPollKind; unit: string } {
  const { poll, unit } = jobPayload<IngestJobPayload>(job);
  if (!isIngestPollKind(poll) || typeof unit !== "string" || !knownUnit(poll, unit)) {
    throw new Error(`Unit job ${job.id} names no unit of a poll: ${job.payload_json}`);
  }
  return { poll, unit };
}

function unitInPollTable(poll: IngestPollKind, unit: string): boolean {
  return Object.hasOwn(POLL_UNITS[poll], unit);
}

export const UNIT_RUN_REASON = "run by hand: requested from the Activity page";

/**
 * Queue one unit of a poll to run alone, by hand: one queued job per (poll, unit), a repeat while
 * it waits is absorbed by it. Like every ingest job it holds the ingest service, so it never runs
 * beside a poll.
 */
export function enqueueIngestUnitRun(poll: IngestPollKind, unit: string, now: Date): { job: JobRow; coalesced: boolean } {
  if (!unitInPollTable(poll, unit)) throw new InputError(`No unit ${unit} in the ${poll} poll`);
  const out = enqueueJob(
    {
      kind: jobKindForIngestRun("unit"),
      dedupe_key: ingestUnitJobKey(poll, unit),
      payload: { slot: now.toISOString(), manual: true as const, poll, unit } satisfies IngestJobPayload,
      enqueued_by: MANUAL_ENQUEUED_BY,
      reason: UNIT_RUN_REASON,
      not_before: now,
      stale_after: null,
    },
    now
  );
  notifyJobQueue();
  return out;
}

/**
 * What a unit run asks the feeder for: the decide functions' manual answer for its poll, kept only
 * for the unit it feeds, and FORCED where the poll would only run when due (AFP UNO, the AFC, the
 * payslips, MetLife's portal, the bank and Lider reads): pressing Run on a unit is asking for its
 * read. A latch still stands, because the runner vetoes a bank read behind a latch itself.
 */
function unitRunExtras(poll: IngestPollKind, unit: string, now: Date): RunRequestExtras {
  const natural = runRequestExtras(poll, now, { manual: true });
  const none: RunRequestExtras = {
    santanderFetch: null,
    afpUnoFetch: null,
    afcFetch: null,
    payslips: null,
    metlifeRead: null,
    liderFetch: null,
    santanderPromosFetch: null,
    santanderSkip: undefined,
    liderSkip: undefined,
    santanderPromosSkip: undefined,
  };
  const why = UNIT_RUN_REASON;
  if (poll === "hourly" && unit === "santander") return { ...none, santanderFetch: natural.santanderFetch ?? { mode: "balance-poll", reason: why } };
  if (poll === "hourly" && unit === "lider-fetch") return { ...none, liderFetch: natural.liderFetch ?? { reason: why } };
  if (poll === "hourly" && unit === "santander-promos") return { ...none, santanderPromosFetch: natural.santanderPromosFetch ?? { reason: why } };
  if ((poll === "hourly" && unit === "metlife-read") || (poll === "nightly" && unit === "metlife")) {
    return { ...none, metlifeRead: natural.metlifeRead ?? { mode: "quote", reason: why } };
  }
  if (poll === "nightly" && unit === "afp-uno") return { ...none, afpUnoFetch: natural.afpUnoFetch ?? { reason: why } };
  if (poll === "nightly" && unit === "afc") return { ...none, afcFetch: natural.afcFetch ?? { reason: why, expected_period: null, overdue: false } };
  if (poll === "nightly" && unit === "payslips") {
    // Reads the payroll portal for the previous month (the fetcher skips it once that copy is on file).
    return { ...none, payslips: natural.payslips ?? { fetch: true, reason: why, period: addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -1) } };
  }
  return none;
}

/**
 * Queue an ingest run (one queued job per kind: a slot enqueued while the previous one still
 * waits is absorbed by it). A scheduled hourly goes stale at the next slot; a nightly and a manual
 * run wait however long it takes.
 */
export function enqueueIngestRun(
  kind: IngestPollKind,
  slot: Date,
  reason: string,
  enqueuedBy: string,
  now: Date,
  manual: boolean = false
): { job: JobRow; coalesced: boolean } {
  const key = jobKindForIngestRun(kind);
  // Coalescing keeps the newest payload, so the flag is merged here: a run is manual when either
  // the queued job or the new request is (a scheduler tick must not demote a queued manual run).
  const queued = queuedByDedupeKey(key);
  const isManual = manual || (queued != null && ingestJobIsManual(queued));
  const out = enqueueJob(
    {
      kind: key,
      dedupe_key: key,
      payload: { slot: slot.toISOString(), ...(isManual ? { manual: true as const } : {}) } satisfies IngestJobPayload,
      enqueued_by: isManual ? MANUAL_ENQUEUED_BY : enqueuedBy,
      reason,
      not_before: slot,
      stale_after: kind === "hourly" && !isManual && enqueuedBy === SCHEDULER_ENQUEUED_BY ? new Date(slot.getTime() + HOUR_MS) : null,
    },
    now
  );
  notifyJobQueue();
  return out;
}

function laterOf(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/** The wait of a new installation's first import is logged once per process. */
let firstImportWaitLogged = false;

export type IngestTickOutcome = {
  decision: IngestSchedulerDecision;
  job_id: number | null;
};

/**
 * One scheduling step: decide which slot is due and queue it. The executor (`jobQueueExecutor.ts`)
 * starts it when the ingest service is free; a slot that cannot start yet waits, never dropped.
 */
export function ingestSchedulerTick(now: Date): IngestTickOutcome {
  const wait = firstImportWaitsForRates();
  if (wait !== null) {
    if (!firstImportWaitLogged) console.log(`ingest-runs: nothing queued yet — ${wait}`);
    firstImportWaitLogged = true;
    return { decision: { action: "idle" }, job_id: null };
  }
  const metlife = metlifeReadInputs();
  const decision = decideIngestRun({
    now,
    lastNightlySlot: laterOf(lastAnsweredSlot("nightly"), lastJobSlot("nightly")),
    lastHourlySlot: laterOf(lastAnsweredSlot("hourly"), lastJobSlot("hourly")),
    lastDailyRunAt: lastNightlyRecordedAt(),
    // 07:00 on the loan's cuota day while the cycle's lender quote is missing: the bank posted the cuota overnight.
    extraHourlySlot: metlifeQuoteSlotAtOrBefore(now, metlife.quoteDays, metlife.latestQuoteDueOn),
  });
  if (decision.action === "idle") return { decision, job_id: null };
  if (decision.action === "skip") {
    markIngestRunSkipped(decision.kind, decision.slot, decision.reason);
    console.log(`ingest-runs: ${decision.kind} slot ${decision.slot.toISOString()} skipped — ${decision.reason}`);
    return { decision, job_id: null };
  }
  const { job, coalesced } = enqueueIngestRun(decision.kind, decision.slot, decision.reason, SCHEDULER_ENQUEUED_BY, now);
  console.log(
    `ingest-runs: ${decision.kind} slot ${decision.slot.toISOString()} ${coalesced ? `absorbed by queued job ${job.id}` : `queued as job ${job.id}`} (${decision.reason})`
  );
  return { decision, job_id: job.id };
}

/**
 * Whether a scheduled job's slot was already covered by a nightly run recorded since it was queued
 * (the rules `decideIngestRun` applies at enqueue time, applied again at start: a run started by
 * hand, or one the job waited behind). A manual job always runs.
 */
function coveredByDailyRun(job: JobRow, kind: IngestPollKind, slot: Date, now: Date): string | null {
  if (job.enqueued_by !== SCHEDULER_ENQUEUED_BY || ingestJobIsManual(job)) return null;
  const last = lastNightlyRecordedAt();
  if (!last) return null;
  if (kind === "nightly") {
    if (last.getTime() >= slot.getTime()) return `a full sources poll finished at ${last.toISOString()}, after the slot`;
    const since = now.getTime() - last.getTime();
    if (since >= 0 && since < DAILY_RUN_REPEAT_WINDOW_MINUTES * 60_000) return `a full sources poll finished ${Math.round(since / 60_000)} min ago`;
    return null;
  }
  return last.getTime() > slot.getTime() ? `the full sources poll that finished at ${last.toISOString()} covered it` : null;
}

export type IngestDispatchContext = {
  request: (request: IngestRunRequest) => Promise<FeederAnswer>;
  /** Ask the service for the switches the run would start with; absent, or when it throws, the stored ones decide. */
  switches?: () => Promise<SourceSwitchesReport>;
  /** Slots that already raised the unreachable notification or were logged, so a service that stays down badges once per slot. */
  notified: Set<string>;
  /** Dispatches in a row, of any ingest kind, the service did not answer (absent = none); any answer resets it. */
  unreachableInARow?: number;
};

/** This many dispatches in a row without an answer, of any ingest kind, raise {@link INGEST_UNREACHABLE_CONDITION_KEY}. */
export const INGEST_UNREACHABLE_DISPATCHES = 3;

export type IngestDispatchOutcome = "started" | "superseded" | "released" | "not_claimed";

/**
 * Store the switches as the setup file has them now, so that what a run is asked for follows the
 * file it starts with and not the last run's report. A service that does not answer leaves the
 * stored ones: the run request that follows meets the same service and says so.
 */
async function refreshSourceSwitches(ctx: IngestDispatchContext, now: Date): Promise<void> {
  if (!ctx.switches) return;
  let report: SourceSwitchesReport;
  try {
    report = await ctx.switches();
  } catch (e) {
    console.log(`ingest-runs: source switches not read, the stored ones stand — ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  storeReportedSourceSwitches(report.source_switches, now);
}

/**
 * Start queue job `job` (an ingest run `pickNextJobs` let start): claim it, write its run (the
 * request extras — Santander balance poll, Lider BCI, AFP, AFC, payslips, the MetLife read — decided now,
 * at start, from the state as it is now) and hand it to the ingest service. A service that is busy
 * or does not answer gets it back in the queue, offered again shortly.
 */
export async function dispatchIngestJob(job: JobRow, now: Date, ctx: IngestDispatchContext): Promise<IngestDispatchOutcome> {
  const kind = ingestKindOfJob(job);
  const slot = ingestJobSlot(job);
  // A unit run answers no slot: nothing covers it, and it is never superseded.
  let unit: { poll: IngestPollKind; unit: string } | null = null;
  if (kind === "unit") {
    try {
      unit = ingestUnitOfJob(job);
    } catch (e) {
      // A unit the poll no longer has (renamed or removed after the job was queued): written off, never retried.
      const error = e instanceof Error ? e.message : String(e);
      if (supersedeJob(job.id, now, error)) {
        insertAppMessage("notification", "Unit run dropped", `${error}. The unit is no longer part of its poll.`, { jobId: job.id });
        console.log(`ingest-runs: unit job ${job.id} superseded — ${error}`);
      }
      return "superseded";
    }
  }
  const covered = kind === "unit" ? null : coveredByDailyRun(job, kind, slot, now);
  if (covered && kind !== "unit") {
    if (supersedeJob(job.id, now, covered)) {
      markIngestRunSkipped(kind, slot, covered, job.id);
      console.log(`ingest-runs: ${kind} job ${job.id} (slot ${slot.toISOString()}) superseded — ${covered}`);
    }
    return "superseded";
  }
  if (!claimJob(job.id, INGEST_SERVICE_WORKER, now)) return "not_claimed";
  const manual = ingestJobIsManual(job);
  // From the claim to the service's answer: a throw (deciding the extras, writing the run) hands
  // the job back to the queue at once, its run marked not started, instead of leaving it running
  // until its lease runs out; the executor records the error (`queue:dispatch:<kind>`).
  let written: number | null = null;
  let sent: { runId: number; extras: RunRequestExtras; answer: FeederAnswer };
  try {
    await refreshSourceSwitches(ctx, now);
    const extras = unit ? unitRunExtras(unit.poll, unit.unit, now) : runRequestExtras(kind as IngestPollKind, now, { manual });
    const runId = markIngestRunRequested(kind, slot, job.reason, now, extras.santanderFetch, job.id, extras.metlifeRead, extras.liderFetch, unit);
    written = runId;
    const answer = await ctx.request({
      run_id: runId,
      job_id: job.id,
      kind,
      ...(unit ? { poll: unit.poll, unit: unit.unit } : {}),
      reason: job.reason,
      santander_fetch: extras.santanderFetch,
      afp_uno_fetch: extras.afpUnoFetch,
      afc_fetch: extras.afcFetch,
      payslips: extras.payslips,
      metlife_read: extras.metlifeRead,
      lider_fetch: extras.liderFetch,
      santander_promos_fetch: extras.santanderPromosFetch,
      ...(extras.santanderSkip ? { santander_skip: extras.santanderSkip } : {}),
      ...(extras.liderSkip ? { lider_skip: extras.liderSkip } : {}),
      ...(extras.santanderPromosSkip ? { santander_promos_skip: extras.santanderPromosSkip } : {}),
      ...(manual ? { manual: true as const } : {}),
    });
    sent = { runId, extras, answer };
  } catch (e) {
    const error = `dispatch failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
    // A failing hand-back must not hide the error that caused it.
    guardRuntime("queue:release:ingest", () => {
      releaseJob(job.id, new Date(now.getTime() + DISPATCH_FAILURE_RETRY_MS), error);
      if (written != null) markIngestRunNotStarted(written, error);
    });
    throw e;
  }
  const { runId, extras, answer } = sent;
  if (answer.status !== "unreachable") {
    ctx.unreachableInARow = 0;
    // Bookkeeping only: a throw here must not hand back a run the service has taken.
    guardRuntime("ingest-unreachable:resolve", () => resolveAppMessages(INGEST_UNREACHABLE_CONDITION_KEY));
  }
  if (answer.status === "accepted") {
    console.log(`ingest-runs: ${kind} run ${runId} (job ${job.id}) started (${job.reason}${extrasNote(extras)})`);
    return "started";
  }
  const detail = `${answer.status}: ${answer.detail}`;
  releaseJob(job.id, new Date(now.getTime() + INGEST_DISPATCH_RETRY_MS), detail);
  markIngestRunNotStarted(runId, detail);
  const slotKey = `${kind}|${slot.toISOString()}`;
  if (answer.status === "unreachable") {
    // A timeout right after a wake is usually the feeder answering late; the next attempt (same run
    // id) sorts it out, so a nightly slot raises the notification on its second unreachable answer.
    // Any kind raises it once {@link INGEST_UNREACHABLE_DISPATCHES} dispatches in a row went
    // unanswered (once per streak, so a resolve by hand holds until the service answers).
    const inARow = (ctx.unreachableInARow ?? 0) + 1;
    ctx.unreachableInARow = inARow;
    const firstUnreachable = !ctx.notified.has(`unreachable|${slotKey}`);
    ctx.notified.add(`unreachable|${slotKey}`);
    const nightlyRule = !firstUnreachable && kind === "nightly" && !ctx.notified.has(slotKey);
    if (nightlyRule) ctx.notified.add(slotKey);
    const streakRule = inARow === INGEST_UNREACHABLE_DISPATCHES;
    if (nightlyRule || streakRule) {
      raiseConditionOnce(
        INGEST_UNREACHABLE_CONDITION_KEY,
        INGEST_UNREACHABLE_TITLE,
        `The ${kind} run for ${slot.toISOString()} could not start: the ingest service at ${resolveIngestServiceUrl()} ` +
          `did not answer (${answer.detail}); ${inARow} dispatch${inARow === 1 ? "" : "es"} in a row went unanswered. ` +
          `It stays queued and is offered again every ${INGEST_DISPATCH_RETRY_MS / 1000} s; ` +
          `check the com.user.nw-tracker-ingest LaunchAgent.`,
        // The queued job it is about: it stays queued and is offered again.
        { jobId: job.id }
      );
    }
  }
  if (!ctx.notified.has(`logged|${slotKey}|${answer.status}`)) {
    ctx.notified.add(`logged|${slotKey}|${answer.status}`);
    console.log(`ingest-runs: ${kind} run ${runId} (job ${job.id}) not started — ${detail} (stays queued)`);
  }
  return "released";
}

export type ManualIngestRunOutcome =
  | { status: "queued"; job_id: number; coalesced: boolean }
  | { status: "refused"; reason: "scheduler_off"; message: string };

/**
 * Run the hourly poll or the nightly now, outside its slot — a mail that just landed, a fetch to
 * retry. It is queued like any other run (slot = the request instant, `not_before` = now) and
 * starts as soon as the ingest service is free; a run of the same kind already queued is moved up
 * instead. Only the instance whose scheduler is on may queue: the feeder reports to the primary
 * server. A slot a manual run overlaps is answered by it: an hourly at 14:40 answers the 14:30
 * slot, and a nightly that just finished makes the daily slot skip (the one-hour repeat window).
 */
export function startManualIngestRun(kind: IngestPollKind, now: Date, schedulerOn: boolean = ingestSchedulerEnabled()): ManualIngestRunOutcome {
  if (!schedulerOn) {
    return {
      status: "refused",
      reason: "scheduler_off",
      message: "The ingest scheduler is off on this server instance (INGEST_SCHEDULER_ENABLED); only the primary instance can start a run.",
    };
  }
  const { job, coalesced } = enqueueIngestRun(kind, now, MANUAL_RUN_REASON, MANUAL_ENQUEUED_BY, now, true);
  console.log(`ingest-runs: manual ${kind} run ${coalesced ? `moved up queued job ${job.id}` : `queued as job ${job.id}`}`);
  return { status: "queued", job_id: job.id, coalesced };
}

/** Run one unit of a poll alone, now (queued like any run; refused where the scheduler is off, as a poll is). */
export function startManualIngestUnitRun(
  poll: IngestPollKind,
  unit: string,
  now: Date,
  schedulerOn: boolean = ingestSchedulerEnabled()
): ManualIngestRunOutcome {
  if (!schedulerOn) {
    return {
      status: "refused",
      reason: "scheduler_off",
      message: "The ingest scheduler is off on this server instance (INGEST_SCHEDULER_ENABLED); only the primary instance can start a run.",
    };
  }
  const { job, coalesced } = enqueueIngestUnitRun(poll, unit, now);
  console.log(`ingest-runs: manual ${poll} unit ${unit} ${coalesced ? `moved up queued job ${job.id}` : `queued as job ${job.id}`}`);
  return { status: "queued", job_id: job.id, coalesced };
}

/** The producer: every 30 s on the wall clock (and at start), queue the slot that is due. The executor starts the jobs. */
const schedulerJob = new ScheduledJob({
  name: "ingest-runs",
  enabled: ingestSchedulerEnabled,
  next: atStartThen((nowMs) => nextAlignedMs(nowMs, TICK_MS)),
  run: async () => {
    try {
      ingestSchedulerTick(new Date());
      return "ok";
    } catch (err) {
      console.log(`ingest-runs: tick failed — ${err instanceof Error ? err.message : String(err)}`);
      return "failed";
    }
  },
});

export function startIngestRunScheduler(): void {
  if (schedulerJob.isEnabled || !schedulerJob.start()) return;
  console.log(`ingest-runs: scheduler on (tick ${TICK_MS / 1000} s; runs go through the job queue)`);
}
