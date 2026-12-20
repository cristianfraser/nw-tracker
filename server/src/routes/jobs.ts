import express from "express";
import {
  jobClaimRequestSchema,
  jobCompleteRequestSchema,
  jobEnqueueRequestSchema,
  jobHeartbeatRequestSchema,
  type IngestErrorBody,
} from "nw-tracker-contracts";
import { caseSensitiveRouter } from "../httpSecurity.js";
import { ingestAuthMiddleware, type IngestAuthConfig } from "../ingestAuth.js";
import { claimNextJob, completeClaimedJob, enqueueClaimedJob } from "../jobClaims.js";
import { heartbeatJob, jobById } from "../jobQueue.js";
import { InputError } from "../inputError.js";

/**
 * The job queue's worker endpoints (docs/job-queue-plan.md, contract `jobs.ts`), under
 * `/api/jobs` with the ingest access rules (local connections, optional bearer token, never the
 * demo): the workers are the ingest service and the deploy agent, on this machine.
 */
export function registerJobRoutes(app: express.Express, options: { auth?: IngestAuthConfig } = {}): void {
  const router = caseSensitiveRouter();
  router.use(ingestAuthMiddleware(options.auth));
  const refuse = (res: express.Response, status: number, body: IngestErrorBody) => void res.status(status).json(body);

  router.post("/", (req, res) => {
    const request = jobEnqueueRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      return refuse(res, 400, { error: "invalid_job_request", message: "Not a job request.", issues: request.error.issues });
    }
    const { job, coalesced } = enqueueClaimedJob(request.data, new Date());
    res.json({ job, coalesced });
  });

  router.post("/claim", (req, res) => {
    const request = jobClaimRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      return refuse(res, 400, { error: "invalid_job_request", message: "Not a claim request.", issues: request.error.issues });
    }
    res.json(claimNextJob(request.data.kind, request.data.worker, new Date()));
  });

  const jobParam = (req: express.Request): number | null => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  router.post("/:id/heartbeat", (req, res) => {
    const id = jobParam(req);
    const job = id ? jobById(id) : null;
    if (!id || !job) return refuse(res, 404, { error: "unknown_job", message: `No job ${String(req.params.id)}` });
    const beat = jobHeartbeatRequestSchema.safeParse(req.body ?? {});
    if (!beat.success) {
      return refuse(res, 400, { error: "invalid_job_request", message: "Not a heartbeat.", issues: beat.error.issues });
    }
    if (!heartbeatJob(id, new Date(), beat.data.progress, beat.data.steps)) {
      const state = job.status === "running" ? "past its lease (lost)" : job.status;
      return refuse(res, 409, { error: "job_not_running", message: `Job ${id} is ${state}` });
    }
    res.json({ ok: true });
  });

  router.post("/:id/complete", (req, res) => {
    const id = jobParam(req);
    const job = id ? jobById(id) : null;
    if (!id || !job) return refuse(res, 404, { error: "unknown_job", message: `No job ${String(req.params.id)}` });
    const request = jobCompleteRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      return refuse(res, 400, { error: "invalid_job_request", message: "Not a job report.", issues: request.error.issues });
    }
    if (job.status !== "running" && job.status !== "lost") {
      return refuse(res, 409, { error: "job_not_running", message: `Job ${id} is ${job.status}, not waiting for a report` });
    }
    // A job no outside worker completes is an `InputError`; a failing completion is a 500.
    try {
      res.json({ job: completeClaimedJob(id, request.data, new Date()) });
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      refuse(res, err.status, { error: "invalid_job_request", message: err.message });
    }
  });

  app.use("/api/jobs", router);
}
