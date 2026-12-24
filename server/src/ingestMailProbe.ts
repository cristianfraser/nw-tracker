import { FEEDER_MAIL_DUE_PATH, mailDueAnswerSchema, type MailDueAnswer } from "nw-tracker-contracts";
import { ingestFeederHeaders, resolveIngestServiceUrl } from "./ingestFeeder.js";
import { firstImportWaitsForRates } from "./firstImport.js";
import { enqueueIngestRun, ingestSchedulerEnabled, SCHEDULER_ENQUEUED_BY } from "./ingestRunScheduler.js";
import { listJobsByStatus, queuedByDedupeKey } from "./jobQueue.js";
import { atStartThen, nextAlignedMs, ScheduledJob } from "./schedulerKernel.js";

/**
 * The mail poll's producer (docs/history/ingest-schedule-plan.md, wave 1): every two minutes it asks the
 * ingest service's probe which mail commands are due (`POST /mail/due`: one Gmail connection reads
 * what arrived since the last probe; a command is also due an hour after its last good run) and
 * queues a `mail` run when any is. Outside the job queue: the probe holds no resource, so it runs
 * beside a nightly or an hourly poll, and the run it queues waits for them. No probe while a mail
 * run is queued or running: that run clears what it ran, and the probe's state is the run's input.
 */

export const MAIL_PROBE_INTERVAL_MS = 2 * 60_000;
const PROBE_TIMEOUT_MS = 90_000;

/**
 * Ask the service's probe; null when the service is running a mail run (409: the probe waits for
 * it, as here). Throws when the service does not answer or answers out of contract.
 */
export async function requestMailDue(env?: NodeJS.ProcessEnv): Promise<MailDueAnswer | null> {
  const res = await fetch(`${resolveIngestServiceUrl(env)}${FEEDER_MAIL_DUE_PATH}`, {
    method: "POST",
    headers: ingestFeederHeaders(env),
    body: "{}",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.status === 409) return null;
  if (!res.ok) throw new Error(`mail probe: HTTP ${res.status}: ${text.slice(0, 200)}`);
  // json-ok: the body is held to mailDueAnswerSchema on the next line
  return mailDueAnswerSchema.parse(JSON.parse(text));
}

/** Whether a mail run is queued or running (the probe then waits for it). */
function mailRunPending(): boolean {
  return queuedByDedupeKey("ingest.mail") != null || listJobsByStatus("running").some((j) => j.kind === "ingest.mail");
}

/** `probe_error`: Gmail could not be read, and what was due came from the stored state alone. */
export type MailProbeOutcome =
  | { action: "waited" }
  | { action: "none"; ms: number; probe_error?: string }
  | { action: "queued"; job_id: number; due: MailDueAnswer["due"]; ms: number; probe_error?: string };

/** One probe: queue a mail run naming what is due, or nothing. */
export async function mailProbeTick(now: Date, ask: () => Promise<MailDueAnswer | null> = () => requestMailDue()): Promise<MailProbeOutcome> {
  if (mailRunPending() || firstImportWaitsForRates() !== null) return { action: "waited" };
  const answer = await ask();
  if (answer == null) return { action: "waited" };
  const failure = answer.probe_error ? { probe_error: answer.probe_error } : {};
  if (answer.due.length === 0) return { action: "none", ms: answer.ms, ...failure };
  const reason = `mail due: ${answer.due.map((d) => `${d.atom} (${d.reason})`).join(", ")}`;
  const { job } = enqueueIngestRun("mail", now, reason, SCHEDULER_ENQUEUED_BY, now);
  console.log(`ingest-runs: mail run queued as job ${job.id} — ${reason} (probe ${Math.round(answer.ms)} ms)`);
  return { action: "queued", job_id: job.id, due: answer.due, ms: answer.ms, ...failure };
}

const probeJob = new ScheduledJob({
  name: "ingest-mail-probe",
  enabled: ingestSchedulerEnabled,
  next: atStartThen((nowMs) => nextAlignedMs(nowMs, MAIL_PROBE_INTERVAL_MS)),
  run: async () => {
    try {
      const outcome = await mailProbeTick(new Date());
      if (outcome.action === "waited" || outcome.probe_error === undefined) return "ok";
      // The mail still ran on its hourly floor; the probe's failure is the job's, so a streak raises it.
      console.log(`ingest-runs: mail probe failed (the hourly floor still applies) — ${outcome.probe_error}`);
      return "failed";
    } catch (err) {
      console.log(`ingest-runs: mail probe failed — ${err instanceof Error ? err.message : String(err)}`);
      return "failed";
    }
  },
});

export function startIngestMailProbe(): void {
  if (probeJob.isEnabled || !probeJob.start()) return;
  console.log(`ingest-runs: mail probe on (every ${MAIL_PROBE_INTERVAL_MS / 60_000} min)`);
}
