/** Global sync status/force, import-sync admin, messages. Split verbatim from index.ts; paths unchanged. */
import { withFundNameQuestions } from "../brokerFundNames.js";
import { withCardSplitQuestions } from "../cards/cardAccountSplit.js";
import { withUnverifiedStatements } from "../cards/statementAcceptance.js";
import { withTriage } from "../conditionTriage/attention.js";
import express from "express";
import {
  APP_MESSAGES_JOB_FILTERS,
  APP_MESSAGES_KIND_FILTERS,
  type AppMessagesAttentionResponse,
  type AppMessagesResolveResponse,
  type AppMessagesResponse,
  type IngestRunPipelineResponse,
} from "nw-tracker-contracts/dto/sync";
import {
  appMessagesAttention,
  listAppMessages,
  markAllNotificationsRead,
  markNotificationRead,
  resolveAppMessagesByHand,
  unreadNotificationCount,
} from "../appMessages.js";
import {
  forceSyncSourceStale,
  isGlobalSyncSource,
  syncStatusPayload,
} from "../globalSyncStale.js";
import { buildImportSyncDocumentCoveragePayload } from "../importSyncDocumentCoverage.js";
import {
  importSyncDocumentContentDisposition,
  importSyncDocumentContentType,
  documentSendFailure,
  readImportSyncSheetPreview,
  resolveImportSyncDocumentColumn,
  resolveImportSyncDocumentFile,
  type ImportSyncDocumentFile,
} from "../importSyncDocumentFile.js";
import {
  createExpenseGenericUniqueMerchant,
  deleteExpenseGenericUniqueMerchant,
  listExpenseGenericUniqueMerchants,
  updateExpenseGenericUniqueMerchant,
} from "../expenseGenericUniqueMerchants.js";
import { normalizeCcExpenseMerchantKey } from "../ccExpenseCategories.js";
import { backfillGenericTransferUniquePurchases } from "../ccExpenseGenericTransferBackfill.js";
import { InputError, writeHandler } from "../inputError.js";
import { linkSyncingWrite, parseBody, queryChoice, queryFlag } from "./shared.js";
import {
  genericUniqueMerchantSchema,
  manualIngestRunSchema,
  manualIngestUnitRunSchema,
  resolveMessageConditionSchema,
  syncForceStaleSchema,
} from "nw-tracker-contracts/requests/sync";
import { lastSyncRunAt } from "../syncRunLog.js";
import { getGlobalSyncSchedulerSnapshot, notifyGlobalSyncScheduler } from "../globalSyncScheduler.js";
import type { IngestPollKind } from "nw-tracker-contracts";
import { inFlightIngestRun, ingestRunById, latestStartedIngestRun, type IngestRunRow } from "../ingestRuns.js";
import { buildIngestCatalog, catalogRuns } from "../ingestCatalog.js";
import { buildIngestRunPipeline, ingestRunSummary } from "../ingestRunPipeline.js";
import { ingestSchedulerEnabled, startManualIngestRun, startManualIngestUnitRun } from "../ingestRunScheduler.js";
import { nextIngestSlotsAfter } from "../ingestRunPolicy.js";
import { buildActivityFeed } from "../activityFeed.js";
import { buildJobQueuePayload, cancelQueuedJob, retryJob, type JobActionOutcome } from "../jobQueueView.js";

const summaryOrNull = (row: IngestRunRow | null) => (row ? ingestRunSummary(row) : null);

/** The ingest runs the Activity page shows: the one in flight, the latest of each kind, the next slots. */
function ingestRunsStatusPayload(now: Date) {
  const next = nextIngestSlotsAfter(now);
  return {
    scheduler_enabled: ingestSchedulerEnabled(),
    in_flight: summaryOrNull(inFlightIngestRun()),
    kinds: (["hourly", "mail", "nightly"] as const satisfies readonly IngestPollKind[]).map((kind) => ({
      kind,
      latest: summaryOrNull(latestStartedIngestRun(kind)),
      next_slot_at: next[kind].toISOString(),
    })),
  };
}

/**
 * The file a documents request names: `:accountId` (a positive integer), `:month` (`YYYY-MM`) and
 * `?slot=<currency>` pick one coverage column and its month's file; malformed → 400, no such column
 * or no file that month → 404 (`InputError`, answered by the terminal error middleware).
 */
function documentFileFromReq(req: express.Request): ImportSyncDocumentFile {
  const rawId = String(req.params.accountId ?? "");
  if (!/^[1-9]\d*$/.test(rawId)) throw new InputError("accountId must be a positive integer");
  const month = String(req.params.month ?? "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InputError("month must be YYYY-MM");
  const rawSlot = req.query.slot;
  let slot: string | null = null;
  if (rawSlot !== undefined) {
    if (typeof rawSlot !== "string" || !/^[a-z]{3}$/.test(rawSlot)) throw new InputError("slot must be a lowercase currency code");
    slot = rawSlot;
  }
  return resolveImportSyncDocumentFile(resolveImportSyncDocumentColumn(Number(rawId), slot), month);
}

export function registerSyncRoutes(app: express.Express): void {
app.get("/api/sync/status", (_req, res) => {
  res.json({
    ...syncStatusPayload(),
    scheduler: getGlobalSyncSchedulerSnapshot(),
    last_sync_at: lastSyncRunAt(),
  });
});

app.post("/api/sync/force-stale", writeHandler((req, res) => {
  const { source } = parseBody(syncForceStaleSchema, req);
  if (!isGlobalSyncSource(source)) {
    res.status(400).json({ error: "invalid_source" });
    return;
  }
  forceSyncSourceStale(source);
  notifyGlobalSyncScheduler();
  res.json({
    ...syncStatusPayload(),
    scheduler: getGlobalSyncSchedulerSnapshot(),
    last_sync_at: lastSyncRunAt(),
  });
}));

app.get("/api/import-sync/ingest-runs", (_req, res) => {
  res.json(ingestRunsStatusPayload(new Date()));
});

// What the polls run: every unit with its steps, last run and last success (read-only).
app.get("/api/import-sync/ingest-catalog", (_req, res) => {
  res.json(
    buildIngestCatalog({
      nightly: catalogRuns("nightly"),
      hourly: catalogRuns("hourly"),
      mail: catalogRuns("mail"),
    })
  );
});

// One run laid out as a pipeline (the Activity page's run view): its units by stage, their steps and status.
app.get("/api/import-sync/ingest-runs/:id/pipeline", (req, res) => {
  const raw = String(req.params.id ?? "");
  if (!/^[1-9]\d*$/.test(raw)) throw new InputError("id must be a positive integer");
  const row = ingestRunById(Number(raw));
  if (!row) {
    res.status(404).json({ error: "unknown_ingest_run" });
    return;
  }
  const payload: IngestRunPipelineResponse = buildIngestRunPipeline(row);
  res.json(payload);
});

// Run the hourly poll or the nightly now (a mail that just landed): queued at once, started as
// soon as the ingest service is free.
app.post("/api/import-sync/ingest-runs", writeHandler((req, res) => {
  const { kind } = parseBody(manualIngestRunSchema, req);
  const outcome = startManualIngestRun(kind, new Date());
  if (outcome.status === "refused") {
    res.status(409).json({ error: outcome.message, reason: outcome.reason });
    return;
  }
  res.status(202).json(ingestRunsStatusPayload(new Date()));
}));

// One unit of a poll, alone, now (docs/ingest-diagnostics-plan.md, part 4): queued like a run, so it
// holds the ingest service and never runs beside a poll.
app.post("/api/import-sync/ingest-units", writeHandler((req, res) => {
  const { poll, unit } = parseBody(manualIngestUnitRunSchema, req);
  const outcome = startManualIngestUnitRun(poll, unit, new Date());
  if (outcome.status === "refused") {
    res.status(409).json({ error: outcome.message, reason: outcome.reason });
    return;
  }
  res.status(202).json({ job_id: outcome.job_id, coalesced: outcome.coalesced });
}));

// The job queue (docs/job-queue-plan.md): running, waiting (and why), recent; cancel a queued job, retry a failed run.
app.get("/api/import-sync/jobs", (_req, res) => {
  res.json(buildJobQueuePayload(new Date()));
});

// The dashboard's activity feed (docs/history/activity-timeline-plan.md §4): at most five lines, the newest open
// condition first, then running, queued and the latest finished jobs, with the linked rail.
app.get("/api/activity/feed", (_req, res) => {
  res.json(buildActivityFeed(new Date()));
});

const jobAction = (action: (id: number, now: Date) => JobActionOutcome) => (req: express.Request, res: express.Response) => {
  const id = Number(req.params.id);
  const outcome = Number.isInteger(id) && id > 0 ? action(id, new Date()) : ({ ok: false, status: 404, message: `No job ${req.params.id}` } as const);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.message });
    return;
  }
  res.json(buildJobQueuePayload(new Date()));
};
app.post("/api/import-sync/jobs/:id/cancel", jobAction(cancelQueuedJob));
app.post("/api/import-sync/jobs/:id/retry", jobAction(retryJob));

app.get("/api/import-sync/document-coverage", (_req, res) => {
  res.json(buildImportSyncDocumentCoveragePayload());
});

// A coverage cell's source file itself (the page's PDF viewer, or a download), resolved on the
// server from the column and month: the only request path that reads those files. A thrown
// `InputError` answers its status through the terminal error middleware.
const DOCUMENT_FILE_HEADERS = [
  "Content-Type",
  "Content-Disposition",
  "X-Content-Type-Options",
  "Cache-Control",
  "Cross-Origin-Resource-Policy",
  "Content-Security-Policy",
] as const;
/** What `send` may have set before failing. */
const SEND_HEADERS = ["ETag", "Last-Modified", "Accept-Ranges", "Content-Range", "Content-Length"] as const;
app.get("/api/import-sync/documents/:accountId/:month/file", (req, res, next) => {
  const download = queryFlag(req, res, "download");
  if (download == null) return;
  const file = documentFileFromReq(req);
  const headers: Record<(typeof DOCUMENT_FILE_HEADERS)[number], string> = {
    "Content-Type": importSyncDocumentContentType(file.preview_kind),
    "Content-Disposition": importSyncDocumentContentDisposition(download ? "attachment" : "inline", file.file_name),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "frame-ancestors 'self'",
  };
  for (const name of DOCUMENT_FILE_HEADERS) res.setHeader(name, headers[name]);
  // The path is the server's own, checked inside the document folders, so a dot folder on it is served.
  res.sendFile(file.abs_path, { dotfiles: "allow", cacheControl: false }, (err?: Error) => {
    if (!err) return;
    const failure = documentSendFailure(err as Error & { code?: string; status?: number }, res.headersSent);
    if (failure.action === "ignore") return;
    if (failure.action === "destroy") {
      res.destroy(err);
      return;
    }
    for (const name of [...DOCUMENT_FILE_HEADERS, ...SEND_HEADERS]) res.removeHeader(name);
    if (failure.action === "not_found") {
      res.status(404).json({ error: `${file.file_name} is no longer on disk` });
      return;
    }
    if (failure.action === "client_error") {
      for (const [name, value] of Object.entries(failure.headers)) res.setHeader(name, value);
      res.status(failure.status).json({ error: err.message });
      return;
    }
    next(err);
  });
});

// A coverage cell's workbook as displayed text, sheet by sheet; a PDF is a 400, over 20 MB or 200 000 cells a 413.
app.get("/api/import-sync/documents/:accountId/:month/sheet", (req, res) => {
  res.json(readImportSyncSheetPreview(documentFileFromReq(req).abs_path));
});

app.get("/api/import-sync/generic-unique-merchants", (_req, res) => {
  res.json({ merchants: listExpenseGenericUniqueMerchants() });
});

app.post("/api/import-sync/generic-unique-merchants", linkSyncingWrite((req, res) => {
  const merchantKey = normalizeCcExpenseMerchantKey(parseBody(genericUniqueMerchantSchema, req).merchant);
  if (!merchantKey) {
    res.status(400).json({ error: "merchant required" });
    return;
  }
  // A key already listed is an `InputError` → 409; a failing backfill is a 500.
  const row = createExpenseGenericUniqueMerchant(merchantKey);
  const backfill = backfillGenericTransferUniquePurchases();
  res.json({ row, backfill });
}));

app.patch("/api/import-sync/generic-unique-merchants/:id", linkSyncingWrite((req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  const merchantKey = normalizeCcExpenseMerchantKey(parseBody(genericUniqueMerchantSchema, req).merchant);
  if (!merchantKey) {
    res.status(400).json({ error: "merchant required" });
    return;
  }
  // An id that is not listed is an `InputError` → 404, a key another row holds → 409.
  const row = updateExpenseGenericUniqueMerchant(id, merchantKey);
  const backfill = backfillGenericTransferUniquePurchases();
  res.json({ row, backfill });
}));

app.delete("/api/import-sync/generic-unique-merchants/:id", linkSyncingWrite((req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  deleteExpenseGenericUniqueMerchant(id);
  res.status(204).send();
}));

app.get("/api/messages/unread-count", (_req, res) => {
  res.json({ count: unreadNotificationCount() });
});

app.get("/api/messages/attention", (_req, res) => {
  const body: AppMessagesAttentionResponse = withCardSplitQuestions(withUnverifiedStatements(withFundNameQuestions(withTriage(appMessagesAttention()))));
  res.json(body);
});

app.get("/api/messages", (req, res) => {
  const kind = queryChoice(req, res, "kind", APP_MESSAGES_KIND_FILTERS, "any");
  if (kind == null) return;
  // `job=none`: only the messages no queue job caused (the job queue lists the others under their job).
  const job = queryChoice(req, res, "job", APP_MESSAGES_JOB_FILTERS, "any");
  if (job == null) return;
  const body: AppMessagesResponse = { messages: listAppMessages(kind, undefined, job) };
  res.json(body);
});

app.post("/api/messages/mark-read", (_req, res) => {
  const marked = markAllNotificationsRead();
  res.json({ marked });
});

// One notification read: `marked` 1, or 0 when it already was; 404 for an id no notification has.
app.post("/api/messages/:id/read", writeHandler((req, res) => {
  const raw = String(req.params.id ?? "");
  if (!/^[1-9]\d*$/.test(raw)) throw new InputError("id must be a positive integer");
  const marked = markNotificationRead(Number(raw));
  if (marked == null) throw new InputError(`No notification has the id ${raw}`, 404);
  res.json({ marked });
}));

// End an open condition by hand (the user knows): its open notifications are resolved and read.
app.post("/api/messages/resolve", writeHandler((req, res) => {
  const { condition_key } = parseBody(resolveMessageConditionSchema, req);
  const resolved = resolveAppMessagesByHand(condition_key);
  if (resolved === 0) throw new InputError(`No open notification reports the condition ${condition_key}`, 404);
  const body: AppMessagesResolveResponse = { resolved };
  res.json(body);
}));

/**
 * Terminal error handler: route throws (sync, or an async handler's rejection) return JSON instead of
 * Express's default HTML stack-trace page, and the process stays up.
 */
}
