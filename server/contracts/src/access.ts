import { timingSafeEqual } from "node:crypto";

/**
 * Who may talk to the two ingest endpoints — the server's `/api/ingest/*` and the ingest
 * service's `/runs` and `/parse` — and where each listens by default. One rule on both sides:
 * local connections only (the socket's own address, never a proxy header), unless a remote
 * feeder is allowed, and the bearer token when one is configured.
 *
 * A reverse proxy on the same machine (Caddy, `tailscale serve`) connects from 127.0.0.1, so the
 * socket address alone would let every request it forwards in as local. A proxy names the client
 * in a forwarding header; a request carrying one is refused as remote. The real local callers
 * (the deploy agent, the ingest service, the server's run dispatch) call 127.0.0.1 directly and
 * send none.
 */

/** The server's default port (`PORT`). */
export const DEFAULT_SERVER_PORT = 3001;
/** The ingest service's default port (`INGEST_SERVICE_PORT`). */
export const DEFAULT_INGEST_SERVICE_PORT = 3002;

export const DEFAULT_SERVER_URL = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
export const DEFAULT_INGEST_SERVICE_URL = `http://127.0.0.1:${DEFAULT_INGEST_SERVICE_PORT}`;

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackAddress(address: string | undefined): boolean {
  return address != null && LOOPBACK_ADDRESSES.has(address);
}

/** Whether `Authorization: Bearer <token>` names `token` (constant-time). */
export function bearerTokenMatches(authorization: string | undefined, token: string): boolean {
  const given = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]?.trim();
  if (!given) return false;
  const x = Buffer.from(given);
  const y = Buffer.from(token);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Headers a reverse proxy adds to name the client it forwards for. */
const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"] as const;

/** Whether a request came through a reverse proxy (any forwarding header present). */
export function requestWasForwarded(headers: Record<string, string | string[] | undefined>): boolean {
  return FORWARDING_HEADERS.some((h) => headers[h] != null);
}

export type IngestAccessRefusal = { status: 401 | 403; reason: "remote" | "token" };

/** Null when the request may pass; else why not. */
export function ingestAccessRefusal(request: {
  remoteAddress: string | undefined;
  /** Any forwarding header present ({@link requestWasForwarded}): a proxied request is not local. */
  forwarded: boolean;
  authorization: string | undefined;
  token: string | null;
  allowRemote: boolean;
}): IngestAccessRefusal | null {
  if (!request.allowRemote && (request.forwarded || !isLoopbackAddress(request.remoteAddress))) return { status: 403, reason: "remote" };
  if (request.token && !bearerTokenMatches(request.authorization, request.token)) return { status: 401, reason: "token" };
  return null;
}
