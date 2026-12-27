import {
  DEFAULT_INGEST_SERVICE_URL,
  FEEDER_PARSE_PATH,
  FEEDER_SOURCE_SWITCHES_PATH,
  feederParseErrorSchema,
  feederParseRequestSchema,
  feederParseResultSchema,
  sourceSwitchesReportSchema,
  type CardStatementPdfIssuer,
  type FeederParseFormat,
  type FeederParseResult,
  type SourceSwitchesReport,
} from "nw-tracker-contracts";
import type { z } from "zod";
import { liveEnvText } from "./config.js";
import { InputError } from "./inputError.js";

/** The ingest service's base URL (`INGEST_URL`). */
export function resolveIngestServiceUrl(env?: NodeJS.ProcessEnv): string {
  return (liveEnvText("INGEST_URL", env) ?? DEFAULT_INGEST_SERVICE_URL).replace(/\/+$/, "");
}

export function ingestFeederHeaders(env?: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = liveEnvText("INGEST_TOKEN", env);
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/** The service did not answer an uploaded document: the routes answer 503 `{reason: "ingest_unavailable"}` (`answeringUnavailable`). */
export class IngestServiceUnavailable extends Error {
  constructor(detail: string) {
    super(`The ingest service at ${resolveIngestServiceUrl()} did not answer (${detail})`);
  }
}

/** A request about a document the service keeps (an upload, an action on one). Throws {@link IngestServiceUnavailable} without an answer. */
export async function feederFetch(path: string, init: { method: "GET" | "POST"; body?: unknown; timeoutMs: number }): Promise<Response> {
  try {
    return await fetch(`${resolveIngestServiceUrl()}${path}`, {
      method: init.method,
      headers: ingestFeederHeaders(),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(init.timeoutMs),
    });
  } catch (err) {
    throw new IngestServiceUnavailable(err instanceof Error ? err.message : String(err));
  }
}

/** The body of {@link feederFetch}'s answer. A refusal (`refusal`'s shape) becomes the same status for the page; anything else unexpected throws. */
export async function feederAnswerJson(res: Response, what: string, refusal: z.ZodType<{ error: string; message: string }>): Promise<unknown> {
  const text = await res.text();
  let json: unknown = null;
  try {
    // json-ok: not JSON reads as null; every caller parses the answer with its zod schema or ignores it
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.ok) return json;
  const refused = refusal.safeParse(json);
  if (refused.success && (res.status === 400 || res.status === 404 || res.status === 409)) {
    throw new InputError(refused.data.message, res.status, { reason: refused.data.error });
  }
  throw new Error(`ingest ${what} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
}

const SOURCE_SWITCHES_TIMEOUT_MS = 10_000;

/** The source switches as the installation's setup file has them now. Throws when the service does not answer, or answers out of contract. */
export async function requestSourceSwitches(env?: NodeJS.ProcessEnv): Promise<SourceSwitchesReport> {
  const res = await fetch(`${resolveIngestServiceUrl(env)}${FEEDER_SOURCE_SWITCHES_PATH}`, {
    headers: ingestFeederHeaders(env),
    signal: AbortSignal.timeout(SOURCE_SWITCHES_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`source switches: HTTP ${res.status}: ${text.slice(0, 200)}`);
  // json-ok: the body is held to sourceSwitchesReportSchema here
  return sourceSwitchesReportSchema.parse(JSON.parse(text));
}

export type FeederParseAnswer =
  | { status: "parsed"; result: FeederParseResult }
  | { status: "not_this_format"; message: string }
  | { status: "unreadable"; message: string }
  | { status: "unavailable"; message: string };

const PARSE_TIMEOUT_MS = 60_000;
/** A card statement PDF may need OCR; the service gives the parser 140 s. */
const PARSE_TIMEOUT_MS_BY_FORMAT: Partial<Record<FeederParseFormat, number>> = { "card_statement.pdf": 150_000 };

/**
 * Hand an uploaded file to the ingest service to decode (`POST /parse/<format>`): the server
 * never reads a bank's own format. Never throws for the service's answers; `unavailable` when
 * the service does not answer (it runs as the `com.user.nw-tracker-ingest` LaunchAgent).
 */
export async function requestFeederParse(
  format: FeederParseFormat,
  content: Buffer,
  filename: string,
  opts: { issuer?: CardStatementPdfIssuer; env?: NodeJS.ProcessEnv } = {}
): Promise<FeederParseAnswer> {
  const { env } = opts;
  let res: Response;
  try {
    res = await fetch(`${resolveIngestServiceUrl(env)}${FEEDER_PARSE_PATH}/${format}`, {
      method: "POST",
      headers: ingestFeederHeaders(env),
      body: JSON.stringify(
        feederParseRequestSchema.parse({ filename, content_base64: content.toString("base64"), ...(opts.issuer ? { issuer: opts.issuer } : {}) })
      ),
      signal: AbortSignal.timeout(PARSE_TIMEOUT_MS_BY_FORMAT[format] ?? PARSE_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      status: "unavailable",
      message: `the ingest service at ${resolveIngestServiceUrl(env)} did not answer (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    // json-ok: not JSON reads as null, which both zod schemas below refuse; the ok body is parsed by feederParseResultSchema
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.ok) return { status: "parsed", result: feederParseResultSchema.parse(json) };
  const refused = feederParseErrorSchema.safeParse(json);
  if (res.status === 422 && refused.success) return { status: refused.data.error, message: refused.data.message };
  throw new Error(`ingest /parse/${format} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
}
