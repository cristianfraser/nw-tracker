/** The kinds of the job queue's jobs (`jobQueue.ts`), apart from the table so that a reader which must not open the database can name them. */
import type { IngestRunKind } from "nw-tracker-contracts";
import { EXCLUSIVE_RESOURCE } from "./jobQueuePolicy.js";

/** The one ingest service runs one run at a time: held by every ingest job. */
export const INGEST_SERVICE_RESOURCE = "ingest-service";

/**
 * How each kind of job behaves in the queue — the one table the queue, the executor, the import
 * sync page and the ingest scheduler read (2026-11-07). `dispatch`: `executor` — the server
 * dispatches it (`jobQueueExecutor.ts`), `claim` — an outside worker claims it (the deploy
 * agent). `ingest`: the ingest run kind it is, or null.
 */
export type JobKindDefinition = {
  priority: number;
  resources: readonly string[];
  /** A running job silent for this long is `lost`. */
  lease_ms: number;
  dispatch: "executor" | "claim";
  ingest: IngestRunKind | null;
  /** Starts only when no other job runs, and holds nothing once running (`pickNextJobs`). */
  starts_when_idle?: boolean;
};

export const JOB_KINDS = {
  "ingest.nightly": {
    priority: 50,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "nightly",
  },
  "ingest.hourly": {
    priority: 40,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "hourly",
  },
  // The mail poll: queued only when the ingest service's probe found a mail command due, so it
  // runs between the polls (it never holds the service for long) and gives way to both.
  "ingest.mail": {
    priority: 30,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "mail",
  },
  // One unit of a poll, run alone by hand (docs/ingest-diagnostics-plan.md, part 4): beside no other ingest run.
  "ingest.unit": {
    priority: 45,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "unit",
  },
  deploy: { priority: 100, resources: [EXCLUSIVE_RESOURCE], lease_ms: 20 * 60_000, dispatch: "claim", ingest: null },
  // The deploy agent's test run of a commit before its deploy (docs/history/deploy-gate-job-plan.md): it
  // takes every core, so it starts only when nothing runs, but ingest runs may start beside it.
  "deploy.gate": { priority: 10, resources: [], lease_ms: 5 * 60_000, dispatch: "claim", ingest: null, starts_when_idle: true },
  // The condition triage worker (docs/condition-triage-plan.md §1.2): reads a snapshot copy, so it
  // holds nothing and runs beside any ingest run; it gives way to a deploy between conditions.
  "condition.triage": { priority: 5, resources: [], lease_ms: 5 * 60_000, dispatch: "claim", ingest: null },
} as const satisfies Record<string, JobKindDefinition>;

export type JobKind = keyof typeof JOB_KINDS;

export function isJobKind(kind: string): kind is JobKind {
  return Object.hasOwn(JOB_KINDS, kind);
}
