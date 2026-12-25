import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SERVER_URL,
  connectionFailureCode,
  createIngestClient,
  IngestConnectionError,
  IngestRequestError,
  type IngestClient,
} from "nw-tracker-contracts";
import { log } from "./log.js";
import { resolveRepoRoot } from "./paths.js";

/** How this package names itself to the server (`feeder_id` on every payload). */
export const INGEST_FEEDER_ID = "nw-tracker-ingest";

/**
 * `SERVER_URL` and `INGEST_TOKEN` from the environment, else from the repo-root `.env` the
 * server reads too (so a token set there reaches both sides). Nothing else is read from it.
 */
export function envValue(key: string): string | undefined {
  const fromEnv = process.env[key]?.trim();
  if (fromEnv) return fromEnv;
  const file = path.join(resolveRepoRoot(), ".env");
  if (!fs.existsSync(file)) return undefined;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1] !== key) continue;
    const raw = m[2] ?? "";
    return raw.replace(/^(['"])(.*)\1$/, "$2") || undefined;
  }
  return undefined;
}

/**
 * The queue job of the run a step belongs to: the runner puts it in each step's environment, and
 * every request the step's command sends names it (`INGEST_JOB_HEADER`), so the server attaches
 * what the step's documents and tasks write to that job. Unset for a command run by hand.
 */
export const INGEST_JOB_ENV = "NW_INGEST_JOB_ID";

/** {@link INGEST_JOB_ENV} as a job id; anything but a positive integer throws. */
export function stepJobId(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[INGEST_JOB_ENV];
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${INGEST_JOB_ENV} must be a job id, got «${raw}»`);
  return Number(raw);
}

export function resolveServerUrl(): string {
  return envValue("SERVER_URL") ?? DEFAULT_SERVER_URL;
}

/**
 * The server client every command and the service send through. A request the server never
 * answered (refused, reset, cut by a restart mid-request) is retried by the client; each retry
 * is logged here so the run log shows what it rode out.
 */
export function ingestClient(opts: { connectionRetryDelaysMs?: readonly number[] } = {}): IngestClient {
  const token = envValue("INGEST_TOKEN");
  const url = resolveServerUrl();
  const jobId = stepJobId();
  return createIngestClient({
    baseUrl: url,
    feederId: INGEST_FEEDER_ID,
    ...(token ? { token } : {}),
    ...(jobId != null ? { jobId } : {}),
    ...(opts.connectionRetryDelaysMs ? { connectionRetryDelaysMs: opts.connectionRetryDelaysMs } : {}),
    onRetry: ({ pathname, code, attempt, delayMs }) =>
      log(`server: no answer from ${url} for ${pathname} (${code}) on attempt ${attempt}; retrying in ${delayMs / 1000} s`),
  });
}

/**
 * What a refused send is waiting for, when the server answered that the document is fine and the
 * install lacks something it will have later (409 `series_not_synced`: a rate series not loaded
 * yet); null for every other failure. The document stays staged and the step passes: a wait is the
 * install's state, never a failure.
 */
export function ingestWaitingFor(err: unknown): string | null {
  if (!(err instanceof IngestRequestError) || err.httpStatus !== 409 || err.body?.error !== "series_not_synced") return null;
  return err.body.message;
}

/**
 * What the server lacks when it refused a document because it names a card or account no account on
 * file is yet (422 `undeclared_account`), or null for every other failure: the card's statement or
 * the account's cartola creates it, so the same send may pass once those are in.
 */
export function ingestAccountNotKnown(err: unknown): string | null {
  if (!(err instanceof IngestRequestError) || err.httpStatus !== 422 || err.body?.error !== "undeclared_account") return null;
  return err.body.message;
}

/** A request failure in words a run log can act on: a server that is down, that never answered, or its refusal. */
export function describeIngestFailure(err: unknown): string {
  if (err instanceof IngestRequestError) return err.message;
  if (err instanceof IngestConnectionError) {
    const tried = `${err.attempts} attempt(s) over ${Math.round(err.elapsedMs / 1000)} s`;
    return err.code === "ECONNREFUSED"
      ? `the server is not reachable at ${err.baseUrl} (${tried}) — is com.user.nw-tracker-server running?`
      : `the server at ${err.baseUrl} did not answer (${err.code}; ${tried})`;
  }
  const code = connectionFailureCode(err);
  if (code != null) return `connection failed (${code}): ${err instanceof Error ? err.message : String(err)}`;
  return err instanceof Error ? err.message : String(err);
}
