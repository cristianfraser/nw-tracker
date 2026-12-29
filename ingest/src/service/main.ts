/**
 * The ingest service (docs/ingest-split-plan.md, Phase 2): an always-on local listener the
 * server asks to run the daily poll or the hourly poll. Runs as the LaunchAgent
 * `com.user.nw-tracker-ingest` in the GUI session — the Santander fetch needs a window server.
 *
 *   npm run service -w nw-tracker-ingest
 *
 * `INGEST_SERVICE_PORT` (default `DEFAULT_INGEST_SERVICE_PORT`); `SERVER_URL` / `INGEST_TOKEN` as for every ingest command.
 * The run gates (`runner/runGates.ts`: `INGEST_RUN_DRY`, the two lane switches) are read once, here.
 */
import { DEFAULT_INGEST_SERVICE_PORT } from "nw-tracker-contracts";
import { log } from "../log.js";
import { envValue, ingestClient } from "../serverApi.js";
import { createFeederServer, reportWithRetry } from "./feederServer.js";
import { reportSwitchesAtStart } from "./switchesAtStart.js";
import { createRunStateReporter } from "./runStateReporter.js";
import { installProcessErrorHandlers, sendServiceError, serviceErrorReport } from "./processErrors.js";
import type { IngestServiceError } from "nw-tracker-contracts/requests/ingestErrors";
import { readSantanderState, runRequestedRun } from "../runner/runRequest.js";
import { reportedLiderState } from "../runner/liderState.js";
import { PARSE_FORMATS } from "../parse/formats.js";
import {
  groceryReceiptThumbnail,
  listGroceryStagedReceipts,
  removeGroceryReceipt,
  retryGroceryReceipt,
  stageGroceryReceiptUpload,
} from "../grocery/uploads.js";
import { uploadDepositCertificate } from "../termDeposits/certificateUpload.js";
import { confirmPayslip, discardWaitingPayslip, oneAtATime, listWaitingPayslips, uploadPayslip } from "../payroll/payslipIntake.js";
import { uploadPensionCertificates } from "../pensionCertificates/upload.js";
import { reportedSourceSwitches } from "../setup/setupConfig.js";
import { readRunGates, RUN_GATE_VARS } from "../runner/runGates.js";
import { currentDueAtoms } from "../mailPoll/dueState.js";
import { runMailProbeChild } from "../mailPoll/probeChild.js";
import { parsePort } from "../numberArgs.js";

// The service's own errors reach the server's error tracking: sent once, without the client's
// connection retries (the process is about to exit, or a report already gave up on the server).
const onceClient = ingestClient({ connectionRetryDelaysMs: [] });
const sendError = (error: IngestServiceError) => onceClient.reportServiceError(error);
installProcessErrorHandlers({ send: sendError, log, exit: (code) => process.exit(code) });

// A mistyped port or gate stops the service here, naming the variable (the LaunchAgent's log shows it).
const port = parsePort("INGEST_SERVICE_PORT", process.env.INGEST_SERVICE_PORT, DEFAULT_INGEST_SERVICE_PORT);
const gates = readRunGates();
const client = ingestClient();

const { server } = createFeederServer({
  run: async (request) => {
    // The planned shape and the progress let the Activity page draw the run in flight; the report
    // carries everything again, so a send that does not get through costs nothing but that view.
    const reporter = createRunStateReporter({
      runId: request.run_id,
      sendShape: (shape) => client.reportRunShape(request.run_id, shape),
      sendProgress: (progress) => client.reportRunProgress(request.run_id, progress),
      log,
    });
    try {
      return await runRequestedRun(request, { gates, onShape: reporter.shape, onProgress: reporter.progress });
    } finally {
      await reporter.stop();
    }
  },
  report: (runId, completion) =>
    reportWithRetry((id, c) => client.completeRun(id, c), runId, completion, log, undefined, (err) =>
      sendServiceError(sendError, serviceErrorReport("report:give-up", err), log)
    ),
  heartbeat: (jobId) => client.heartbeatJob(jobId),
  santanderState: readSantanderState,
  liderState: () => reportedLiderState(log),
  sourceSwitches: reportedSourceSwitches,
  log,
  token: envValue("INGEST_TOKEN") ?? null,
  parse: PARSE_FORMATS,
  mailDue: () => runMailProbeChild(),
  mailDueFallback: (now) => currentDueAtoms(now),
  depositCertificate: (content) => uploadDepositCertificate(content),
  pensionCertificates: (request) => uploadPensionCertificates(request),
  payslips: {
    upload: (request) => oneAtATime(() => uploadPayslip(request)),
    confirm: (request) => oneAtATime(() => confirmPayslip(request)),
    waiting: () => listWaitingPayslips(),
    discard: (id) => discardWaitingPayslip(id),
  },
  groceryReceipts: {
    upload: (u) => stageGroceryReceiptUpload(u),
    list: () => listGroceryStagedReceipts(),
    thumbnail: (dir) => groceryReceiptThumbnail(dir),
    retry: (dir) => retryGroceryReceipt(dir),
    remove: (dir) => removeGroceryReceipt(dir),
  },
});

server.listen(port, "127.0.0.1", () => {
  const on = (Object.keys(RUN_GATE_VARS) as (keyof typeof RUN_GATE_VARS)[]).filter((g) => gates[g]).map((g) => RUN_GATE_VARS[g]);
  log(`ingest service listening on 127.0.0.1:${port}; gates on: ${on.length > 0 ? on.join(", ") : "none"}`);
  // The server reads no site itself until it knows the switches (`server/src/sourceSwitches.ts`).
  void reportSwitchesAtStart({ read: reportedSourceSwitches, send: (report) => onceClient.reportSourceSwitches(report), log });
});
