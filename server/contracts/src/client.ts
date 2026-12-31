import type { z } from "zod";
import {
  INGEST_API_PATH,
  INGEST_JOB_HEADER,
  ingestErrorSchema,
  ingestResultSchema,
  type IngestErrorBody,
  type IngestResult,
  type IngestSource,
} from "./envelope.js";
import type { IngestKindDefinition } from "./defineKind.js";
import { INGEST_HAND_RUNS_API_PATH, INGEST_RUNS_API_PATH, ingestHandRunReportSchema, type IngestHandRunReport, ingestRunCompletionSchema, ingestRunProgressSchema, ingestRunShapeSchema, type IngestRunCompletion, type IngestRunProgress, type IngestRunShape } from "./runs.js";
import { jobHeartbeatPath } from "./jobs.js";
import { INGEST_SOURCE_SWITCHES_API_PATH, sourceSwitchesReportSchema, type SourceSwitchesReport } from "./sourceSwitches.js";
import { INGEST_ERRORS_API_PATH, ingestServiceErrorSchema, type IngestServiceError } from "./requests/ingestErrors.js";
import {
  BANK_STATEMENT_GAPS_TASK,
  bankStatementGapsRequestSchema,
  bankStatementGapsResultSchema,
  ACCOUNTS_ON_FILE_TASK,
  accountsOnFileResultSchema,
  type AccountsOnFileResult,
  MORTGAGE_HISTORY_ON_FILE_TASK,
  mortgageHistoryOnFileRequestSchema,
  mortgageHistoryOnFileResultSchema,
  DEPOSIT_CERTIFICATE_YEARS_TASK,
  depositCertificateYearsRequestSchema,
  depositCertificateYearsResultSchema,
  type DepositCertificateYearsRequest,
  type DepositCertificateYearsResult,
  type BankStatementGapsRequest,
  type BankStatementGapsResult,
  type MortgageHistoryOnFileRequest,
  type MortgageHistoryOnFileResult,
  CC_MANUAL_PAYMENT_TASK,
  ccManualPaymentRequestSchema,
  ccManualPaymentResultSchema,
  type CcManualPaymentRequest,
  type CcManualPaymentResult,
  INGEST_TASKS_API_PATH,
  SHIPMENTS_TO_LOOK_UP_TASK,
  SHIPMENTS_TO_TRACK_TASK,
  shipmentsToLookUpRequestSchema,
  shipmentsToLookUpResultSchema,
  shipmentsToTrackRequestSchema,
  shipmentsToTrackResultSchema,
  type ShipmentsToLookUpRequest,
  type ShipmentsToLookUpResult,
  type ShipmentsToTrackRequest,
  type ShipmentsToTrackResult,
  ingestTaskRequestSchema,
  ingestTaskResultSchema,
  type IngestTaskName,
  type IngestTaskRequest,
  type IngestTaskResult,
} from "./tasks.js";

export interface IngestClientOptions {
  /** Server origin, e.g. `http://127.0.0.1:3001`. */
  baseUrl: string;
  feederId: string;
  /** Sent as `Authorization: Bearer <token>` when set (the server requires it when it has one). */
  token?: string;
  fetch?: typeof fetch;
  /**
   * The waits before each retry of a request the server never answered — the connection refused,
   * reset or cut mid-request (a `launchctl kickstart -k` of the server takes ~2 s to come back).
   * Default `DEFAULT_CONNECTION_RETRY_DELAYS_MS`; `[]` sends once.
   */
  connectionRetryDelaysMs?: readonly number[];
  /** Called before each retry, so a run log shows the failure the retry rode out. */
  onRetry?: (retry: IngestConnectionRetry) => void;
  /** The queue job of the run sending these requests, sent as {@link INGEST_JOB_HEADER}. */
  jobId?: number;
}

/** Three retries over 30 s. */
export const DEFAULT_CONNECTION_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

export interface IngestConnectionRetry {
  pathname: string;
  /** `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_SOCKET`, … */
  code: string;
  /** The attempt that just failed, counted from 1. */
  attempt: number;
  delayMs: number;
}

/** A refused request: the server's error body when it sent one, else the raw text. */
export class IngestRequestError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly body: IngestErrorBody | null,
    readonly rawText: string
  ) {
    super(
      body
        ? `ingest ${httpStatus} ${body.error}: ${body.message}`
        : `ingest ${httpStatus}: ${rawText.slice(0, 500)}`
    );
    this.name = "IngestRequestError";
  }
}

/** A request the server never answered: the connection failed on every attempt. */
export class IngestConnectionError extends Error {
  constructor(
    readonly baseUrl: string,
    readonly code: string,
    readonly attempts: number,
    readonly elapsedMs: number,
    cause: unknown
  ) {
    super(`no answer from ${baseUrl} (${code}) after ${attempts} attempt(s) over ${Math.round(elapsedMs / 1000)} s`, {
      cause,
    });
    this.name = "IngestConnectionError";
  }
}

/**
 * The code of a request that failed before the server answered, else null. Node's fetch throws
 * `TypeError: fetch failed` with the socket error as `cause` (`ECONNREFUSED`, `ECONNRESET`,
 * `UND_ERR_SOCKET` …); an HTTP answer, a schema failure or any other error has no code here.
 */
export function connectionFailureCode(err: unknown): string | null {
  if (!(err instanceof Error) || err instanceof IngestRequestError || err instanceof IngestConnectionError) return null;
  const cause = err.cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === "string" && code !== "" ? code : cause.message || cause.name;
  }
  return err instanceof TypeError && err.message === "fetch failed" ? "fetch failed" : null;
}

export interface IngestClient {
  /**
   * Validates `payload` against the kind's schema here (a malformed document fails in the
   * feeder, before any request), sends it, and returns what the server did. `dryRun`: the
   * server applies it inside a transaction it rolls back, and reports. Throws
   * `IngestRequestError` on a refusal and on a server error, `IngestConnectionError` when the
   * server never answered (after the connection retries).
   */
  send<S extends z.ZodType>(
    kind: IngestKindDefinition<string, S>,
    payload: z.input<S>,
    source: IngestSource,
    options?: { dryRun?: boolean }
  ): Promise<IngestResult>;
  /** Send a run's planned shape once its poll declared its units (`runs.ts`, `IngestRunShape`). */
  reportRunShape(runId: number, shape: IngestRunShape): Promise<void>;
  /** Send the run's latest progress, after its shape (`runs.ts`, `IngestRunProgress`). */
  reportRunProgress(runId: number, progress: IngestRunProgress): Promise<void>;
  /** Report a run the server asked for as finished. */
  completeRun(runId: number, completion: IngestRunCompletion): Promise<void>;
  /** Report a command run by hand (`ingestHandRunReportSchema`). */
  reportHandRun(report: IngestHandRunReport): Promise<void>;
  /** State the installation's source switches outside a run (`sourceSwitches.ts`). */
  reportSourceSwitches(report: SourceSwitchesReport): Promise<void>;
  /** The worker holding queue job `jobId` is alive (`jobs.ts`). Throws on a refusal (the job is not running). */
  heartbeatJob(jobId: number): Promise<void>;
  /** Ask the server to run one of its tasks (`tasks.ts`); resolves with its report. */
  runTask(task: IngestTaskName, request?: IngestTaskRequest): Promise<IngestTaskResult>;
  /** Record a card payment entered by hand (`tasks.ts`, `cc_manual_payment`). */
  recordManualCardPayment(request: CcManualPaymentRequest): Promise<CcManualPaymentResult>;
  /** The shipments whose number and carrier the store's own page states (`tasks.ts`, `shipments_to_look_up`). */
  shipmentsToLookUp(request?: ShipmentsToLookUpRequest): Promise<ShipmentsToLookUpResult>;
  /** The shipments a carrier reader should read now (`tasks.ts`, `shipments_to_track`). */
  shipmentsToTrack(request?: ShipmentsToTrackRequest): Promise<ShipmentsToTrackResult>;
  /** The months a bank's accounts miss a statement for (`tasks.ts`, `bank_statement_gaps`). */
  bankStatementGaps(request: BankStatementGapsRequest): Promise<BankStatementGapsResult>;
  /** Up to when a mortgage lender's cuotas are on file (`tasks.ts`, `mortgage_history_on_file`). */
  mortgageHistoryOnFile(request: MortgageHistoryOnFileRequest): Promise<MortgageHistoryOnFileResult>;
  /** Whether a bank has a deposit certificate to give for each year (`tasks.ts`, `deposit_certificate_years`). */
  depositCertificateYears(request: DepositCertificateYearsRequest): Promise<DepositCertificateYearsResult>;
  accountsOnFile(): Promise<AccountsOnFileResult>;
  /** Report one of the ingest service's own process errors (`requests/ingestErrors.ts`). */
  reportServiceError(error: IngestServiceError): Promise<void>;
}

export function createIngestClient(options: IngestClientOptions): IngestClient {
  if (options.jobId != null && !(Number.isInteger(options.jobId) && options.jobId > 0)) {
    throw new Error(`createIngestClient: jobId must be a positive integer, got ${options.jobId}`);
  }
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const retryDelays = options.connectionRetryDelaysMs ?? DEFAULT_CONNECTION_RETRY_DELAYS_MS;
  /**
   * The request, sent again while the connection fails before the server answers. Repeating one
   * whose answer was lost is safe by contract: a kind answers `duplicate` to a payload it already
   * applied, a task run twice finds its work done, and a run report sent twice is refused as
   * `run_not_waiting`. An HTTP answer, whatever its status, is never retried.
   */
  async function fetchWithRetry(pathname: string, init: RequestInit): Promise<Response> {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await doFetch(`${base}${pathname}`, init);
      } catch (err) {
        const code = connectionFailureCode(err);
        if (code == null) throw err;
        const delayMs = retryDelays[attempt - 1];
        if (delayMs == null) throw new IngestConnectionError(base, code, attempt, Date.now() - startedAt, err);
        options.onRetry?.({ pathname, code, attempt, delayMs });
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  /** POST a JSON body; the parsed response body, or IngestRequestError on a non-2xx answer. */
  async function post(pathname: string, body: unknown): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.jobId != null) headers[INGEST_JOB_HEADER] = String(options.jobId);
    const res = await fetchWithRetry(pathname, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    let json: unknown = null;
    try {
      // json-ok: not JSON reads as null; an error body goes through ingestErrorSchema.safeParse below, an ok body is the caller's to check
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const parsed = ingestErrorSchema.safeParse(json);
      throw new IngestRequestError(res.status, parsed.success ? parsed.data : null, text);
    }
    return json;
  }
  return {
    async send(kind, payload, source, sendOptions) {
      const checked = kind.payload.parse(payload);
      const json = await post(`${INGEST_API_PATH}/${kind.kind}`, {
        schema_version: kind.schema_version,
        feeder_id: options.feederId,
        source,
        dry_run: sendOptions?.dryRun ?? false,
        payload: checked,
      });
      return ingestResultSchema.parse(json);
    },
    async reportRunShape(runId, shape) {
      await post(`${INGEST_RUNS_API_PATH}/${runId}/shape`, ingestRunShapeSchema.parse(shape));
    },
    async reportRunProgress(runId, progress) {
      await post(`${INGEST_RUNS_API_PATH}/${runId}/progress`, ingestRunProgressSchema.parse(progress));
    },
    async completeRun(runId, completion) {
      await post(`${INGEST_RUNS_API_PATH}/${runId}/complete`, ingestRunCompletionSchema.parse(completion));
    },
    async reportHandRun(report) {
      await post(INGEST_HAND_RUNS_API_PATH, ingestHandRunReportSchema.parse(report));
    },
    async reportSourceSwitches(report) {
      await post(INGEST_SOURCE_SWITCHES_API_PATH, sourceSwitchesReportSchema.parse(report));
    },
    async heartbeatJob(jobId) {
      await post(jobHeartbeatPath(jobId), {});
    },
    async runTask(task, request = {}) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${task}`, ingestTaskRequestSchema.parse(request));
      return ingestTaskResultSchema.parse(json);
    },
    async recordManualCardPayment(request) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${CC_MANUAL_PAYMENT_TASK}`, ccManualPaymentRequestSchema.parse(request));
      return ccManualPaymentResultSchema.parse(json);
    },
    async shipmentsToLookUp(request = {}) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${SHIPMENTS_TO_LOOK_UP_TASK}`, shipmentsToLookUpRequestSchema.parse(request));
      return shipmentsToLookUpResultSchema.parse(json);
    },
    async shipmentsToTrack(request = {}) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${SHIPMENTS_TO_TRACK_TASK}`, shipmentsToTrackRequestSchema.parse(request));
      return shipmentsToTrackResultSchema.parse(json);
    },
    async bankStatementGaps(request) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${BANK_STATEMENT_GAPS_TASK}`, bankStatementGapsRequestSchema.parse(request));
      return bankStatementGapsResultSchema.parse(json);
    },
    async depositCertificateYears(request) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${DEPOSIT_CERTIFICATE_YEARS_TASK}`, depositCertificateYearsRequestSchema.parse(request));
      return depositCertificateYearsResultSchema.parse(json);
    },
    async accountsOnFile() {
      return accountsOnFileResultSchema.parse(await post(`${INGEST_TASKS_API_PATH}/${ACCOUNTS_ON_FILE_TASK}`, {}));
    },
    async mortgageHistoryOnFile(request) {
      const json = await post(`${INGEST_TASKS_API_PATH}/${MORTGAGE_HISTORY_ON_FILE_TASK}`, mortgageHistoryOnFileRequestSchema.parse(request));
      return mortgageHistoryOnFileResultSchema.parse(json);
    },
    async reportServiceError(error) {
      await post(INGEST_ERRORS_API_PATH, ingestServiceErrorSchema.parse(error));
    },
  };
}
