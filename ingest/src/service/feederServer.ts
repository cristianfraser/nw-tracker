import http from "node:http";
import {
  ingestAccessRefusal,
  requestWasForwarded,
  DEPOSIT_CERTIFICATES_FEEDER_PATH,
  FEEDER_PARSE_FORMATS,
  FEEDER_MAIL_DUE_PATH,
  FEEDER_PARSE_PATH,
  FEEDER_RUNS_PATH,
  FEEDER_SOURCE_SWITCHES_PATH,
  GROCERY_RECEIPTS_FEEDER_PATH,
  JOB_HEARTBEAT_INTERVAL_MS,
  PAYSLIPS_FEEDER_PATH,
  PENSION_CERTIFICATES_FEEDER_PATH,
  depositCertificateUploadRequestSchema,
  feederParseRequestSchema,
  groceryReceiptUploadRequestSchema,
  ingestRunPoll,
  payslipConfirmSchema,
  payslipDiscardSchema,
  payslipUploadRequestSchema,
  pensionCertificateUploadRequestSchema,
  ingestRunRequestSchema,
  type CardStatementPdfIssuer,
  type DepositCertificateUploadAnswer,
  type FeederParseFormat,
  type FeederParseResult,
  type GroceryReceiptUploadAnswer,
  type GroceryStagedReceipt,
  type IngestPollKind,
  type IngestRunCompletion,
  type MailDueAnswer,
  type PayslipConfirm,
  type PayslipDraft,
  type PayslipUploadAnswer,
  type PayslipUploadRequest,
  type PensionCertificateUploadAnswer,
  type PensionCertificateUploadRequest,
  type IngestRunRequest,
  type LiderState,
  type SantanderState,
  type SourceSwitchesReport,
} from "nw-tracker-contracts";

/**
 * The ingest service's own HTTP side of the run protocol (docs/ingest-split-plan.md, Phase 2):
 * `POST /runs` takes one run at a time — 202 at once, the run in the background, its report
 * sent to the server when it ends — `GET /health` says what is running, and `GET /source-switches`
 * which sources are on, asked before each run is requested. Local connections only; `token` (optional, the same `INGEST_TOKEN` the server has) adds a bearer check.
 */

/** One upload format's reader: the file, its name, and the request's `issuer` (card statement PDFs). */
export type FeederParser = (
  content: Buffer,
  filename: string,
  opts: { issuer?: CardStatementPdfIssuer }
) => FeederParseResult | Promise<FeederParseResult>;

export type FeederDeps = {
  run: (request: IngestRunRequest) => Promise<IngestRunCompletion>;
  report: (runId: number, completion: IngestRunCompletion) => Promise<void>;
  /** Tell the server the run's queue job is alive (docs/job-queue-plan.md); a failure is logged, never fatal. */
  heartbeat?: (jobId: number) => Promise<void>;
  /** How often to heartbeat (default `JOB_HEARTBEAT_INTERVAL_MS`). */
  heartbeatMs?: number;
  /** The bank facts every report carries, also when the run could not start. */
  santanderState: () => SantanderState;
  /** The Lider BCI facts for a report written here (a run that could not start). */
  liderState: () => LiderState | null;
  /**
   * The installation's source switches, read from the file on each call: for the same report (left out
   * of it, every source would read as on) and for the server's question before a run.
   */
  sourceSwitches: () => SourceSwitchesReport;
  log: (message: string) => void;
  token?: string | null;
  /** Upload formats (`POST /parse/<format>`); `NotThisFormatError` from one is a 422 `not_this_format`. */
  parse?: Partial<Record<FeederParseFormat, FeederParser>>;
  /** Receipt documents uploaded in the app (`/grocery-receipts`); absent = 404. */
  groceryReceipts?: GroceryReceiptsDeps;
  /** A deposit certificate uploaded in the app (`POST /deposit-certificates`, `termDeposits/certificateUpload.ts`); absent = 404. */
  depositCertificate?: (content: Buffer) => Promise<DepositCertificateUploadAnswer>;
  /** An AFP's two certificates uploaded in the app (`POST /pension-certificates`, `pensionCertificates/upload.ts`); absent = 404. */
  pensionCertificates?: (request: PensionCertificateUploadRequest) => Promise<PensionCertificateUploadAnswer>;
  /** Payslips handed in on the income page (`/payslips`, `payroll/payslipIntake.ts`); absent = 404. */
  payslips?: PayslipsDeps;
  /** The mail probe (`POST /mail/due`): which mail commands are due now; absent = 404. */
  mailDue?: () => Promise<MailDueAnswer>;
  /** What is due from the stored state alone, answered when the probe fails (`MailDueAnswer.probe_error`). */
  mailDueFallback?: (now: Date) => MailDueAnswer["due"];
};

/**
 * The grocery receipt documents' side (`grocery/uploads.ts`). A thrown error with `status` and
 * `code` (`GroceryReceiptRefused`) is answered with that status; anything else is a 500.
 */
export type GroceryReceiptsDeps = {
  upload: (u: { filename: string; lastModified: Date | null; content: Buffer }) => GroceryReceiptUploadAnswer;
  list: () => GroceryStagedReceipt[];
  thumbnail: (dir: string) => Buffer;
  retry: (dir: string) => void;
  remove: (dir: string) => void;
};

/** The payslips' side; a refusal is an error with `status` and `code`, as an upload's. */
export type PayslipsDeps = {
  upload: (request: PayslipUploadRequest) => Promise<PayslipUploadAnswer>;
  confirm: (request: PayslipConfirm) => Promise<PayslipUploadAnswer>;
  waiting: () => PayslipDraft[];
  discard: (id: string) => void;
};

/** An uploaded document refused: an error with `status` and `code`. */
function refusalOf(err: unknown): { status: number; body: { error: string; message: string } } | null {
  if (!(err instanceof Error)) return null;
  const e = err as Error & { status?: unknown; code?: unknown };
  if (typeof e.status !== "number" || typeof e.code !== "string") return null;
  return { status: e.status, body: { error: e.code, message: e.message } };
}

/** Room for the server's largest upload (25 MB) in base64. */
const UPLOAD_MAX_BYTES = 40 * 1024 * 1024;

function sendUploadError(res: http.ServerResponse, err: unknown): void {
  const refusal = refusalOf(err);
  if (refusal) send(res, refusal.status, refusal.body);
  else send(res, 500, { error: err instanceof Error ? err.message : String(err) });
}

/** Answer a `POST` whose body is a document read and imported while the server waits; `upload` absent = 404. */
async function handleDocumentUpload<T>(upload: ((request: T) => Promise<object>) | undefined, schema: { parse: (body: unknown) => T }, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!upload) return send(res, 404, { error: "not found" });
  let request: T;
  try {
    request = schema.parse(await readJson(req, UPLOAD_MAX_BYTES));
  } catch (err) {
    return send(res, 400, { error: "invalid upload", message: err instanceof Error ? err.message : String(err) });
  }
  try {
    send(res, 200, await upload(request));
  } catch (err) {
    sendUploadError(res, err);
  }
}

/** Answer one `/payslips` request; false when the path is not one of them. */
async function handlePayslips(deps: PayslipsDeps | undefined, req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> {
  const route = `${req.method} ${pathname}`;
  if (route === `POST ${PAYSLIPS_FEEDER_PATH}/upload`) await handleDocumentUpload(deps?.upload, payslipUploadRequestSchema, req, res);
  else if (route === `POST ${PAYSLIPS_FEEDER_PATH}`) await handleDocumentUpload(deps?.confirm, payslipConfirmSchema, req, res);
  else if (route === `POST ${PAYSLIPS_FEEDER_PATH}/discard`) {
    await handleDocumentUpload(deps && (async ({ id }: { id: string }) => (deps.discard(id), { ok: true })), payslipDiscardSchema, req, res);
  } else if (route === `GET ${PAYSLIPS_FEEDER_PATH}/waiting` && deps) {
    try {
      send(res, 200, { drafts: deps.waiting() });
    } catch (err) {
      sendUploadError(res, err);
    }
  } else return false;
  return true;
}

/** Answer one `/grocery-receipts` request; false when the path is not one of them. */
async function handleGroceryReceipts(
  deps: GroceryReceiptsDeps | undefined,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string
): Promise<boolean> {
  if (pathname !== GROCERY_RECEIPTS_FEEDER_PATH && !pathname.startsWith(`${GROCERY_RECEIPTS_FEEDER_PATH}/`)) return false;
  if (!deps) {
    send(res, 404, { error: "not found" });
    return true;
  }
  const rest = pathname.slice(GROCERY_RECEIPTS_FEEDER_PATH.length).split("/").filter(Boolean).map(decodeURIComponent);
  try {
    if (rest.length === 0 && req.method === "GET") {
      send(res, 200, { receipts: deps.list() });
    } else if (rest.length === 0 && req.method === "POST") {
      let body: ReturnType<typeof groceryReceiptUploadRequestSchema.parse>;
      try {
        body = groceryReceiptUploadRequestSchema.parse(await readJson(req, UPLOAD_MAX_BYTES));
      } catch (err) {
        send(res, 400, { error: "invalid upload", message: err instanceof Error ? err.message : String(err) });
        return true;
      }
      const answer = deps.upload({
        filename: body.filename,
        lastModified: body.last_modified ? new Date(body.last_modified) : null,
        content: Buffer.from(body.content_base64, "base64"),
      });
      send(res, 200, answer);
    } else if (rest.length === 2 && rest[1] === "thumbnail" && req.method === "GET") {
      const bytes = deps.thumbnail(rest[0]!);
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(bytes.length) });
      res.end(bytes);
    } else if (rest.length === 2 && rest[1] === "retry" && req.method === "POST") {
      deps.retry(rest[0]!);
      send(res, 200, { ok: true });
    } else if (rest.length === 2 && rest[1] === "remove" && req.method === "POST") {
      deps.remove(rest[0]!);
      send(res, 200, { ok: true });
    } else {
      send(res, 404, { error: "not found" });
    }
  } catch (err) {
    sendUploadError(res, err);
  }
  return true;
}

/** The run in progress; `poll` is the poll it runs (a unit run names its poll there). */
type Running = { run_id: number | null; kind: string; poll: IngestPollKind; started_at: string };

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  // json-ok: every caller parses the body with its zod schema
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

export function createFeederServer(deps: FeederDeps): { server: http.Server; current: () => Running | null; idle: () => Promise<void> } {
  let current: Running | null = null;
  let finished: Promise<void> = Promise.resolve();
  // Run ids this process has run. The server repeats a request whose answer it missed; a finished
  // run must never start again (2026-10-02: run 50 ran twice, the second time into the bank's
  // 30-minute guard).
  const ran = new Set<number>();
  // One probe at a time: a call that arrives while one runs awaits it.
  let probing: Promise<MailDueAnswer> | null = null;

  /** Heartbeat the run's job until `stop` is called; the server writes a silent job off as lost. */
  function heartbeatWhileRunning(request: IngestRunRequest): () => void {
    const jobId = request.job_id;
    if (jobId == null || !deps.heartbeat) return () => {};
    const beat = deps.heartbeat;
    const timer = setInterval(() => {
      beat(jobId).catch((err) => deps.log(`run ${request.run_id}: heartbeat for job ${jobId} failed — ${err instanceof Error ? err.message : String(err)}`));
    }, deps.heartbeatMs ?? JOB_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async function execute(request: IngestRunRequest): Promise<void> {
    let completion: IngestRunCompletion;
    const stopHeartbeat = heartbeatWhileRunning(request);
    try {
      try {
        completion = await deps.run(request);
      } catch (err) {
        const now = new Date().toISOString();
        deps.log(`run ${request.run_id} could not start: ${err instanceof Error ? err.message : String(err)}`);
        // May throw too (an unreadable marker): then no report goes out, the job's lease runs out
        // and the server records the run as lost — but this service stays free for the next run.
        completion = {
          started_at: current?.started_at ?? now,
          finished_at: now,
          exit_code: 127,
          steps: null,
          dry_run: false,
          activity: false,
          santander: null,
          santander_state: deps.santanderState(),
          lider: null,
          lider_state: deps.liderState(),
          ...deps.sourceSwitches(),
        };
      }
    } finally {
      stopHeartbeat();
      // Whatever failed above, the run is over: a `current` left set answers every later request
      // «busy» until the service is restarted.
      current = null;
    }
    deps.log(`run ${request.run_id} (${request.kind}) finished — exit ${completion.exit_code}`);
    await deps.report(request.run_id, completion);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const refusal = ingestAccessRefusal({
        remoteAddress: req.socket.remoteAddress,
          forwarded: requestWasForwarded(req.headers),
        authorization: req.headers.authorization,
        token: deps.token ?? null,
        allowRemote: false,
      });
      if (refusal) return send(res, refusal.status, { error: refusal.reason === "remote" ? "local connections only" : "token" });
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, running: current });
      if (req.method === "GET" && url.pathname === FEEDER_SOURCE_SWITCHES_PATH) return send(res, 200, deps.sourceSwitches());
      if (await handleGroceryReceipts(deps.groceryReceipts, req, res, url.pathname)) return;
      if (await handlePayslips(deps.payslips, req, res, url.pathname)) return;
      if (req.method === "POST" && url.pathname === DEPOSIT_CERTIFICATES_FEEDER_PATH) {
        const { depositCertificate } = deps;
        return handleDocumentUpload(depositCertificate && ((r: { content_base64: string }) => depositCertificate(Buffer.from(r.content_base64, "base64"))), depositCertificateUploadRequestSchema, req, res);
      }
      if (req.method === "POST" && url.pathname === PENSION_CERTIFICATES_FEEDER_PATH) return handleDocumentUpload(deps.pensionCertificates, pensionCertificateUploadRequestSchema, req, res);
      if (req.method === "POST" && url.pathname === FEEDER_MAIL_DUE_PATH) {
        const mailDue = deps.mailDue;
        if (!mailDue) return send(res, 404, { error: "not found" });
        // A mail run, or one mail unit run by hand: both write the probe's state when they end.
        if (current?.poll === "mail") return send(res, 409, { error: "mail_run_running" });
        probing ??= mailDue().finally(() => {
          probing = null;
        });
        const started = Date.now();
        try {
          return send(res, 200, await probing);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!deps.mailDueFallback) return send(res, 502, { error: "probe_failed", message });
          try {
            const answer: MailDueAnswer = { due: deps.mailDueFallback(new Date()), ms: Date.now() - started, probe_error: message.slice(0, 500) || "probe failed" };
            return send(res, 200, answer);
          } catch (fallbackErr) {
            return send(res, 502, { error: "probe_failed", message: `${message}; state: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}` });
          }
        }
      }
      if (req.method === "POST" && url.pathname.startsWith(`${FEEDER_PARSE_PATH}/`)) {
        const format = decodeURIComponent(url.pathname.slice(FEEDER_PARSE_PATH.length + 1));
        const parser = (FEEDER_PARSE_FORMATS as readonly string[]).includes(format)
          ? deps.parse?.[format as FeederParseFormat]
          : undefined;
        if (!parser) return send(res, 404, { error: "unknown format", format });
        let content: Buffer;
        let filename: string;
        let issuer: CardStatementPdfIssuer | undefined;
        try {
          const body = feederParseRequestSchema.parse(await readJson(req, UPLOAD_MAX_BYTES));
          content = Buffer.from(body.content_base64, "base64");
          filename = body.filename;
          issuer = body.issuer;
        } catch (err) {
          return send(res, 400, { error: "invalid parse request", message: err instanceof Error ? err.message : String(err) });
        }
        try {
          return send(res, 200, await parser(content, filename, { issuer }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const notThis = err instanceof Error && err.name === "NotThisFormatError";
          deps.log(`parse ${format} ${filename}: ${notThis ? "not this format" : "unreadable"} — ${message}`);
          return send(res, 422, { error: notThis ? "not_this_format" : "unreadable", message });
        }
      }
      if (req.method !== "POST" || url.pathname !== FEEDER_RUNS_PATH) return send(res, 404, { error: "not found" });
      let request: IngestRunRequest;
      try {
        request = ingestRunRequestSchema.parse(await readJson(req));
      } catch (err) {
        return send(res, 400, { error: "invalid run request", message: err instanceof Error ? err.message : String(err) });
      }
      if (current?.run_id === request.run_id) return send(res, 202, { accepted: true, run_id: request.run_id });
      if (ran.has(request.run_id)) return send(res, 409, { error: "already_ran", run_id: request.run_id });
      if (current) return send(res, 409, { error: "busy", running: current });
      current = { run_id: request.run_id, kind: request.kind, poll: ingestRunPoll(request), started_at: new Date().toISOString() };
      ran.add(request.run_id);
      deps.log(`run ${request.run_id} (${request.kind}) accepted — ${request.reason}`);
      // Answer first: the run's synchronous start must not hold the server's request past its timeout.
      send(res, 202, { accepted: true, run_id: request.run_id });
      finished = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => execute(request))
        .catch((err) => deps.log(`run ${request.run_id}: ${err instanceof Error ? err.message : String(err)}`));
    })().catch((err) => send(res, 500, { error: err instanceof Error ? err.message : String(err) }));
  });

  return { server, current: () => current, idle: () => finished };
}

/**
 * Send a run's report, retrying while the server is down (a restart mid-run): up to ~15 min, then
 * give up — the server writes the run off as lost, and the runner's own app message stands.
 * `onGiveUp` gets the last error when it gives up (the service sends it to the server's error
 * tracking, `processErrors.ts`); it never throws into the caller.
 */
export async function reportWithRetry(
  send: (runId: number, completion: IngestRunCompletion) => Promise<void>,
  runId: number,
  completion: IngestRunCompletion,
  log: (message: string) => void,
  delaysMs: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 300_000],
  onGiveUp?: (err: unknown) => Promise<void>
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await send(runId, completion);
      return;
    } catch (err) {
      const delay = delaysMs[attempt];
      const message = err instanceof Error ? err.message : String(err);
      if (delay == null) {
        log(`run ${runId}: report not delivered, giving up — ${message}`);
        await onGiveUp?.(err).catch((e: unknown) => log(`run ${runId}: giving up not reported — ${e instanceof Error ? e.message : String(e)}`));
        return;
      }
      log(`run ${runId}: report not delivered (${message}); retrying in ${delay / 1000} s`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
