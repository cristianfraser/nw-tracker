import express from "express";
import {
  INGEST_API_PATH,
  INGEST_JOB_HEADER,
  INGEST_KINDS,
  assertUniqueIngestKinds,
  findIngestKind,
  ingestEnvelopeSchema,
  ingestHandRunReportSchema,
  ingestRunCompletionSchema,
  ingestRunProgressSchema,
  ingestRunShapeSchema,
  ingestTaskRequestSchema,
  sourceSwitchesReportSchema,
  INGEST_TASK_NAMES,
  BANK_STATEMENT_GAPS_TASK,
  bankStatementGapsRequestSchema,
  DEPOSIT_CERTIFICATE_YEARS_TASK,
  depositCertificateYearsRequestSchema,
  ACCOUNTS_ON_FILE_TASK,
  MORTGAGE_HISTORY_ON_FILE_TASK,
  mortgageHistoryOnFileRequestSchema,
  CC_MANUAL_PAYMENT_TASK,
  SHIPMENTS_TO_LOOK_UP_TASK,
  SHIPMENTS_TO_TRACK_TASK,
  shipmentsToLookUpRequestSchema,
  shipmentsToTrackRequestSchema,
  ccManualPaymentRequestSchema,
  type IngestErrorBody,
  type IngestTaskName,
  type IngestKindDefinition,
} from "nw-tracker-contracts";
import { caseSensitiveRouter } from "../httpSecurity.js";
import { ingestAuthMiddleware, type IngestAuthConfig } from "../ingestAuth.js";
import { INGEST_HANDLERS, type IngestHandler } from "../ingestHandlers.js";
import { IngestRefusal, receiveIngestDocument, rolledBack } from "../ingestReceiver.js";
import { SeriesNotSyncedError, SeriesSourceDownError } from "../seriesNotSynced.js";
import { completeIngestRun, ingestRunById, listRecentIngestRuns, recordHandRun, recordIngestRunProgress, recordIngestRunShape } from "../ingestRuns.js";
import { runIngestTask } from "../ingestTasks.js";
import { storeReportedSourceSwitches } from "../sourceSwitches.js";
import { recordManualCardPayment } from "../ccManualPayments.js";
import { shipmentsToLookUp, shipmentsToTrack } from "../shipments.js";
import { bankStatementGaps } from "../bankStatementGaps.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { depositCertificateYears } from "../f22/bankInterestCheck.js";
import { accountsOnFile } from "../accountsOnFile.js";
import { mortgageHistoryOnFile } from "../mortgageLenderReadings.js";
import { withAppMessageJob } from "../appMessages.js";
import { jobById } from "../jobQueue.js";
import { recordIngestServiceError } from "../ingestServiceErrors.js";
import { ingestServiceErrorSchema } from "nw-tracker-contracts/requests/ingestErrors";
import { serverOutageSchema } from "nw-tracker-contracts/requests/serverOutages";
import { recordServerOutage } from "../serverOutages.js";

export interface IngestRoutesOptions {
  kinds?: readonly IngestKindDefinition[];
  handlers?: Readonly<Record<string, IngestHandler<any>>>;
  auth?: IngestAuthConfig;
}

/**
 * `POST /api/ingest/<kind>`: the one way outside data is written (docs/ingest-split-plan.md).
 * The envelope, the version and the payload are checked before a handler sees anything; a
 * refusal is a 4xx with an `IngestErrorBody`. The receiver (`ingestReceiver.ts`) applies the
 * document — store-once, conflict and dry run are its rules — and a handler fault is a 500
 * from the error middleware. `GET /api/ingest/kinds` lists what is accepted, for a feeder to check.
 */
/**
 * The queue job a request names in {@link INGEST_JOB_HEADER} (the run that sent it), or null when it
 * names none. A malformed id answers 400 `invalid_job_request`, an id with no job 400 `unknown_job`
 * (the response is sent and `undefined` returned — the caller returns).
 */
function requestJobId(req: express.Request, res: express.Response): number | null | undefined {
  const raw = req.get(INGEST_JOB_HEADER);
  if (raw === undefined) return null;
  if (!/^[1-9]\d{0,15}$/.test(raw)) {
    res.status(400).json({ error: "invalid_job_request", message: `${INGEST_JOB_HEADER} must be a job id, got «${raw}»` } satisfies IngestErrorBody);
    return undefined;
  }
  const id = Number(raw);
  if (!jobById(id)) {
    res.status(400).json({ error: "unknown_job", message: `${INGEST_JOB_HEADER} names no job: ${id}` } satisfies IngestErrorBody);
    return undefined;
  }
  return id;
}

export function registerIngestRoutes(app: express.Express, options: IngestRoutesOptions = {}): void {
  const kinds = options.kinds ?? INGEST_KINDS;
  const handlers: Readonly<Record<string, IngestHandler<any>>> = options.handlers ?? INGEST_HANDLERS;
  assertUniqueIngestKinds(kinds);
  for (const k of kinds) {
    if (!handlers[k.kind]) throw new Error(`Ingest kind ${k.kind} has no server handler`);
  }
  for (const name of Object.keys(handlers)) {
    if (!findIngestKind(kinds, name)) throw new Error(`Ingest handler ${name} has no contract kind`);
  }

  const router = caseSensitiveRouter();
  router.use(ingestAuthMiddleware(options.auth));

  router.get("/kinds", (_req, res) => {
    res.json({
      kinds: kinds.map((k) => ({
        kind: k.kind,
        schema_version: k.schema_version,
        ref: k.ref,
        description: k.description,
      })),
    });
  });

  // The run protocol (Phase 2): recent runs, and the feeder's report when one is over.
  router.get("/runs", (_req, res) => {
    res.json({ runs: listRecentIngestRuns() });
  });

  // The run's planned shape, sent once its poll declared its units: the Activity page draws the
  // run in flight from it. Accepted while the run waits for its report.
  router.post("/runs/:id/shape", (req, res) => {
    const refuse = (status: number, body: IngestErrorBody) => void res.status(status).json(body);
    const id = Number(req.params.id);
    const run = Number.isInteger(id) && id > 0 ? ingestRunById(id) : null;
    if (!run) {
      refuse(404, { error: "unknown_ingest_run", message: `No ingest run ${String(req.params.id)}` });
      return;
    }
    const shape = ingestRunShapeSchema.safeParse(req.body);
    if (!shape.success) {
      refuse(400, { error: "invalid_run_shape", message: "Not a run shape.", issues: shape.error.issues });
      return;
    }
    if (!recordIngestRunShape(id, shape.data)) {
      refuse(409, { error: "run_not_waiting", message: `Ingest run ${id} is ${run.status}, not in flight` });
      return;
    }
    res.json({ ok: true });
  });

  // The run in flight as the feeder last saw it, sent after the shape. Accepted while the run
  // waits for its report and has its shape; an older snapshot than the stored one is ignored.
  router.post("/runs/:id/progress", (req, res) => {
    const refuse = (status: number, body: IngestErrorBody) => void res.status(status).json(body);
    const id = Number(req.params.id);
    const run = Number.isInteger(id) && id > 0 ? ingestRunById(id) : null;
    if (!run) {
      refuse(404, { error: "unknown_ingest_run", message: `No ingest run ${String(req.params.id)}` });
      return;
    }
    const progress = ingestRunProgressSchema.safeParse(req.body);
    if (!progress.success) {
      refuse(400, { error: "invalid_run_progress", message: "Not a run progress.", issues: progress.error.issues });
      return;
    }
    const result = recordIngestRunProgress(id, progress.data);
    if (result === "not_waiting") {
      refuse(409, { error: "run_not_waiting", message: `Ingest run ${id} is ${run.status}, not in flight` });
      return;
    }
    if (result === "shape_missing") {
      refuse(409, { error: "run_shape_missing", message: `Ingest run ${id} has no shape yet` });
      return;
    }
    if (typeof result === "object") {
      refuse(400, { error: "invalid_run_progress", message: result.misfit });
      return;
    }
    res.json({ ok: true });
  });

  // A command run by hand reports itself as a run does: its keyed notices and the switches.
  router.post("/runs/hand", (req, res) => {
    const report = ingestHandRunReportSchema.safeParse(req.body);
    if (!report.success) {
      res.status(400).json({ error: "invalid_run_report", message: "Not a hand run report.", issues: report.error.issues } satisfies IngestErrorBody);
      return;
    }
    const settled = recordHandRun(report.data);
    console.log(`ingest-runs: hand run of ${report.data.command} (exit ${report.data.exit_code}${report.data.dry_run ? ", dry run" : ""})`);
    res.json({ ok: true, ...settled });
  });

  router.post("/runs/:id/complete", (req, res) => {
    const refuse = (status: number, body: IngestErrorBody) => void res.status(status).json(body);
    const id = Number(req.params.id);
    const run = Number.isInteger(id) && id > 0 ? ingestRunById(id) : null;
    if (!run) {
      refuse(404, { error: "unknown_ingest_run", message: `No ingest run ${String(req.params.id)}` });
      return;
    }
    // not_started: the service took a request whose answer was lost, and its job went back to the queue.
    if (run.status !== "requested" && run.status !== "lost" && run.status !== "not_started") {
      refuse(409, { error: "run_not_waiting", message: `Ingest run ${id} is ${run.status}, not waiting for a report` });
      return;
    }
    const completion = ingestRunCompletionSchema.safeParse(req.body);
    if (!completion.success) {
      refuse(400, { error: "invalid_run_report", message: "Not a run report.", issues: completion.error.issues });
      return;
    }
    const row = completeIngestRun(id, completion.data);
    console.log(
      `ingest-runs: ${row.kind} run ${row.id} ${row.status} (exit ${row.exit_code}, ${row.failed_steps ?? "?"} failed step(s))`
    );
    res.json({ run: row });
  });

  // Server tasks a feeder run asks for (Phase 4): the run's steps that work on the server's data.
  // A card payment entered by hand (ccManualPayments.ts): its own typed body, so before `:task`.
  router.post(`/tasks/${CC_MANUAL_PAYMENT_TASK}`, (req, res) => {
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const request = ccManualPaymentRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a manual card payment.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    let result: ReturnType<typeof recordManualCardPayment>;
    try {
      // Any currency the card's issuer bills in: `requireCardCurrency` refuses the others by name.
      result = withAppMessageJob(jobId, () => recordManualCardPayment(request.data));
    } catch (err) {
      if (err instanceof IngestRefusal) {
        res.status(422).json({ error: err.code, message: err.message } satisfies IngestErrorBody);
        return;
      }
      res.status(422).json({ error: "task_refused", message: err instanceof Error ? err.message : String(err) } satisfies IngestErrorBody);
      return;
    }
    console.log(`ingest-tasks: ${CC_MANUAL_PAYMENT_TASK} — ${result.detail}`);
    res.json(result);
  });

  // The shipments whose number and carrier only the store's page states (shipments.ts): a list, not
  // a report. Listing marks them, rolled back on a dry run.
  router.post(`/tasks/${SHIPMENTS_TO_LOOK_UP_TASK}`, (req, res) => {
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const request = shipmentsToLookUpRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a shipments-to-look-up request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    const result = request.data.dry_run ? rolledBack(() => shipmentsToLookUp()) : shipmentsToLookUp();
    console.log(`ingest-tasks: ${SHIPMENTS_TO_LOOK_UP_TASK} — ${result.shipments.length} shipment(s)`);
    res.json(result);
  });

  // The shipments a carrier reader should read now (shipments.ts): a list, not a report. Listing
  // marks those past their tracking window, rolled back on a dry run.
  router.post(`/tasks/${SHIPMENTS_TO_TRACK_TASK}`, (req, res) => {
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const request = shipmentsToTrackRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a shipments-to-track request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    const result = request.data.dry_run ? rolledBack(() => shipmentsToTrack()) : shipmentsToTrack();
    console.log(`ingest-tasks: ${SHIPMENTS_TO_TRACK_TASK} — ${result.shipments.length} shipment(s)`);
    res.json(result);
  });

  // The statement months a bank's accounts miss (bankStatementGaps.ts): a list, not a report.
  router.post(`/tasks/${BANK_STATEMENT_GAPS_TASK}`, (req, res) => {
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const request = bankStatementGapsRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a bank-statement-gaps request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    const result = bankStatementGaps(request.data);
    console.log(`ingest-tasks: ${BANK_STATEMENT_GAPS_TASK} — ${result.accounts.reduce((n, a) => n + a.months.length, 0)} month(s)`);
    res.json(result);
  });

  // Up to when a mortgage lender's cuotas are on file (mortgageLenderReadings.ts): a day, not a report.
  router.post(`/tasks/${MORTGAGE_HISTORY_ON_FILE_TASK}`, (req, res) => {
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const request = mortgageHistoryOnFileRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a mortgage-history request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    const result = mortgageHistoryOnFile(request.data);
    console.log(`ingest-tasks: ${MORTGAGE_HISTORY_ON_FILE_TASK} — ${result.paid_through ?? "nothing yet"}`);
    res.json(result);
  });

  // Whether a bank has a deposit certificate to give for each year (f22/bankInterestCheck.ts): a list, not a report.
  router.post(`/tasks/${DEPOSIT_CERTIFICATE_YEARS_TASK}`, (req, res) => {
    if (requestJobId(req, res) === undefined) return;
    const request = depositCertificateYearsRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a deposit-certificate-years request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    const result = depositCertificateYears(request.data, chileCalendarTodayYmd());
    console.log(`ingest-tasks: ${DEPOSIT_CERTIFICATE_YEARS_TASK} — ${result.years.map((y) => `${y.year} ${y.paid}`).join(", ")}`);
    res.json(result);
  });

  // Whether an account a held document names may have come (accountsOnFile.ts): a digest, not a report.
  router.post(`/tasks/${ACCOUNTS_ON_FILE_TASK}`, (req, res) => {
    if (requestJobId(req, res) === undefined) return;
    res.json(accountsOnFile());
  });

  router.post("/tasks/:task", (req, res) => {
    const task = String(req.params.task);
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    if (!(INGEST_TASK_NAMES as readonly string[]).includes(task)) {
      res.status(404).json({ error: "unknown_ingest_task", message: `Unknown ingest task: ${task}` } satisfies IngestErrorBody);
      return;
    }
    const request = ingestTaskRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: "invalid_task_request", message: "Not a task request.", issues: request.error.issues } satisfies IngestErrorBody);
      return;
    }
    // What the task writes (a check's log and findings) lands on the job of the run that asked.
    const result = withAppMessageJob(jobId, () => runIngestTask(task as IngestTaskName, request.data));
    console.log(`ingest-tasks: ${task}${request.data.dry_run ? " (dry run)" : ""} — ${result.ok ? "ok" : "FAILED"}`);
    res.json(result);
  });

  // The ingest service's own process errors (`ingestServiceErrors.ts`): before `/:kind`, which would
  // read «errors» as a kind.
  router.post("/errors", (req, res) => {
    const reported = ingestServiceErrorSchema.safeParse(req.body ?? {});
    if (!reported.success) {
      res.status(400).json({ error: "invalid_service_error", message: "Not a service error.", issues: reported.error.issues } satisfies IngestErrorBody);
      return;
    }
    recordIngestServiceError(reported.data);
    res.json({ ok: true });
  });

  // The installation's switches, stated when the ingest service starts: before `/:kind`, like «errors».
  router.post("/source-switches", (req, res) => {
    const report = sourceSwitchesReportSchema.safeParse(req.body ?? {});
    if (!report.success) {
      res.status(400).json({ error: "invalid_source_switches", message: "Not a source switches report.", issues: report.error.issues } satisfies IngestErrorBody);
      return;
    }
    storeReportedSourceSwitches(report.data.source_switches, new Date());
    res.json({ ok: true });
  });

  // A gap the external heartbeat saw (`serverOutages.ts`): before `/:kind`, like «errors».
  router.post("/server-outages", (req, res) => {
    const outage = serverOutageSchema.safeParse(req.body ?? {});
    if (!outage.success) {
      res.status(400).json({ error: "invalid_server_outage", message: "Not a server outage.", issues: outage.error.issues } satisfies IngestErrorBody);
      return;
    }
    try {
      recordServerOutage(outage.data);
    } catch (e) {
      res.status(400).json({ error: "invalid_server_outage", message: e instanceof Error ? e.message : String(e) } satisfies IngestErrorBody);
      return;
    }
    res.json({ ok: true });
  });

  // A handler fault reaches the error middleware as a thrown error (or a rejected `prepare`).
  router.post("/:kind", async (req, res) => {
    const refuse = (status: number, body: IngestErrorBody) => void res.status(status).json(body);
    const name = String(req.params.kind);
    const jobId = requestJobId(req, res);
    if (jobId === undefined) return;
    const kind = findIngestKind(kinds, name);
    const handler = handlers[name];
    if (!kind || !handler) {
      refuse(404, { error: "unknown_ingest_kind", message: `Unknown ingest kind: ${name}` });
      return;
    }
    const envelope = ingestEnvelopeSchema.safeParse(req.body);
    if (!envelope.success) {
      refuse(400, {
        error: "invalid_envelope",
        message: "The request body is not an ingest envelope.",
        issues: envelope.error.issues,
      });
      return;
    }
    if (envelope.data.schema_version !== kind.schema_version) {
      refuse(400, {
        error: "unsupported_schema_version",
        message: `${kind.kind} is at schema_version ${kind.schema_version}; got ${envelope.data.schema_version}.`,
      });
      return;
    }
    const payload = kind.payload.safeParse(envelope.data.payload);
    if (!payload.success) {
      refuse(400, {
        error: "invalid_payload",
        message: `The payload does not match ${kind.kind} v${kind.schema_version}.`,
        issues: payload.error.issues,
      });
      return;
    }
    try {
      // Network work a handler needs (a price provider) runs before the transaction opens.
      const prepared = handler.prepare
        ? await handler.prepare(payload.data, { dryRun: envelope.data.dry_run })
        : undefined;
      // What applying it writes (an import log, lines removed with what was filed…) lands on the run's job.
      res.json(
        withAppMessageJob(jobId, () =>
          receiveIngestDocument(kind, { ...envelope.data, payload: payload.data }, (ctx) => handler.apply({ ...ctx, prepared }))
        )
      );
    } catch (err) {
      // The install's state, not the document's fault nor a server error: the feeder waits (`ingestWaitingFor`).
      if (err instanceof SeriesNotSyncedError || err instanceof SeriesSourceDownError) {
        refuse(409, { error: "series_not_synced", message: err.message });
        return;
      }
      if (!(err instanceof IngestRefusal)) throw err;
      refuse(422, { error: err.code, message: err.message });
    }
  });

  app.use(INGEST_API_PATH, router);
}
