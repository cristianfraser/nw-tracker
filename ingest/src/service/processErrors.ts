import type { IngestServiceError, IngestServiceErrorSite } from "nw-tracker-contracts/requests/ingestErrors";
import { redactUrlsIn } from "../redactUrl.js";

/**
 * The ingest service's own process errors (docs/everything-attention-plan.md §2.5): an unhandled
 * rejection or an uncaught exception is written to the service log, sent to the server
 * (`POST /api/ingest/errors`, recorded there as an `error:<signature>` at `ingest-service:<site>`)
 * and then ends the process — keeping it alive after an uncaught throw hides corrupted state, and
 * launchd starts it again. A run report the service gave up sending is sent the same way, without
 * the exit.
 */

/** How long the send may take before the process exits regardless (the server may be the trouble). */
export const SERVICE_ERROR_SEND_TIMEOUT_MS = 5_000;
const MESSAGE_MAX = 4000;
const STACK_MAX = 8000;
const CLASS_PATTERN = /^[A-Za-z_$][\w$]*$/;
const CODE_PATTERN = /^[\w.:-]{1,60}$/;

/** The error's class as the server's signature reads it: its constructor's name, with a string `code` in brackets. */
export function serviceErrorClassOf(err: unknown): string {
  if (!(err instanceof Error)) return "NonError";
  const name = err.constructor?.name || err.name || "Error";
  const cls = CLASS_PATTERN.test(name) ? name : "Error";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && CODE_PATTERN.test(code) ? `${cls}[${code}]` : cls;
}

/** The body of `POST /api/ingest/errors` for `err` at `site`. */
export function serviceErrorReport(site: IngestServiceErrorSite, err: unknown): IngestServiceError {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  return {
    site,
    error_class: serviceErrorClassOf(err),
    message: redactUrlsIn(message).slice(0, MESSAGE_MAX),
    ...(stack ? { stack: redactUrlsIn(stack).slice(0, STACK_MAX) } : {}),
  };
}

/** Sends the report, giving up after `timeoutMs`; never throws (a failed send is logged). */
export async function sendServiceError(
  send: (error: IngestServiceError) => Promise<void>,
  report: IngestServiceError,
  log: (message: string) => void,
  timeoutMs = SERVICE_ERROR_SEND_TIMEOUT_MS
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      send(report),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    log(`service error (${report.site}) not sent to the server: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

export type ProcessErrorDeps = {
  send: (error: IngestServiceError) => Promise<void>;
  log: (message: string) => void;
  exit: (code: number) => void;
  /** The process whose events are handled (tests hand in an emitter). */
  proc?: Pick<NodeJS.Process, "on">;
  timeoutMs?: number;
};

/**
 * Handle `unhandledRejection` and `uncaughtException`: log, send, exit 1. A second error while the
 * first is being sent is only logged (the process is already on its way out).
 */
export function installProcessErrorHandlers(deps: ProcessErrorDeps): void {
  const proc = deps.proc ?? process;
  let exiting = false;
  const handle = (site: IngestServiceErrorSite) => (err: unknown) => {
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    deps.log(`*** ${site}: ${text}`);
    if (exiting) return;
    exiting = true;
    void sendServiceError(deps.send, serviceErrorReport(site, err), deps.log, deps.timeoutMs).finally(() => deps.exit(1));
  };
  proc.on("unhandledRejection", handle("process:unhandledRejection"));
  proc.on("uncaughtException", handle("process:uncaughtException"));
}
