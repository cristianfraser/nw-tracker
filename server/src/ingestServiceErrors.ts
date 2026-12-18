/**
 * The ingest service's own process errors (`POST /api/ingest/errors`, docs/everything-attention-plan.md
 * §2.5): an unhandled rejection or an uncaught exception in the service, and a run report it gave up
 * sending. Each is recorded as a runtime error signature (`runtimeErrors.ts`) at
 * `ingest-service:<site>`, with the class the service names, so it gets its own `error:<hash>`.
 */
import type { IngestServiceError } from "nw-tracker-contracts/requests/ingestErrors";
import { recordRuntimeError } from "./runtimeErrors.js";

/** Where a reported error is recorded: `<source>:<site>`, the source the ingest service unless named. */
export function ingestServiceErrorSite(site: IngestServiceError["site"], source: IngestServiceError["source"] = "ingest-service"): string {
  return `${source}:${site}`;
}

/**
 * An `Error` whose class reads as `errorClass` (`errorClassOf` takes the constructor's name) and
 * whose stack is the service's, for the signature and the sample.
 */
export function serviceErrorLike(reported: Pick<IngestServiceError, "error_class" | "message" | "stack">): Error {
  const Named = { [reported.error_class]: class extends Error {} }[reported.error_class]!;
  const err = new Named(reported.message);
  err.stack = reported.stack ?? `${reported.error_class}: ${reported.message}`;
  return err;
}

/** Records one reported service error. Never throws (the recorder's rule). */
export function recordIngestServiceError(reported: IngestServiceError): void {
  const site = ingestServiceErrorSite(reported.site, reported.source);
  console.error(`[runtime-error] ${site}: ${reported.error_class}: ${reported.message}`);
  recordRuntimeError(site, serviceErrorLike(reported));
}
