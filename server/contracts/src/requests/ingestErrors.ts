/**
 * `POST /api/ingest/errors`: the ingest service's own process errors (docs/everything-attention-plan.md
 * §2.5), under the ingest access rules. The server records each as a runtime error signature
 * (`runtimeErrors.ts`) at `ingest-service:<site>`, with the error class the service names, so the
 * same failure in the service and in the server are two signatures.
 */
import { z } from "zod";
import { TRIAGE_WORKER_ERROR_SITE } from "./conditionFindings.js";

export const INGEST_ERRORS_API_PATH = "/api/ingest/errors";

/** Where in the service the error happened. */
export const INGEST_SERVICE_ERROR_SITES = ["process:unhandledRejection", "process:uncaughtException", "report:give-up"] as const;
export type IngestServiceErrorSite = (typeof INGEST_SERVICE_ERROR_SITES)[number];

/**
 * Which outside process reports: the ingest service (the default), or the condition triage worker,
 * whose errors are recorded at `condition-triage-worker:<site>` and never triaged (they would loop).
 */
export const INGEST_ERROR_SOURCES = ["ingest-service", TRIAGE_WORKER_ERROR_SITE] as const;

export const ingestServiceErrorSchema = z
  .object({
    source: z.enum(INGEST_ERROR_SOURCES).optional(),
    site: z.enum(INGEST_SERVICE_ERROR_SITES),
    /** The error's class as the service names it: its constructor, with a `[code]` when it has one. */
    error_class: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z_$][\w$]*(?:\[[\w.:-]{1,60}\])?$/, { message: "an error class is an identifier, with an optional [code]" }),
    message: z.string().max(4000),
    /** The stack, when the error had one (cut by the service). */
    stack: z.string().max(8000).optional(),
  })
  .strict();
export type IngestServiceError = z.input<typeof ingestServiceErrorSchema>;
