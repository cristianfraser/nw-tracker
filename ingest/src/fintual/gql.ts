/**
 * One query to Fintual's own `/gql/` with the session cookie. The queries are the ones Fintual's web
 * app sends (its bundle carries their text). An HTTP error, a GraphQL error or a non-JSON answer throws.
 *
 * The cookie is the Keychain's, where `fetch:fintual-session` (`session.ts`) leaves it after signing
 * in. `FINTUAL_COOKIE` in the root `.env`, the value once copied from a browser by hand, is read
 * first while it is set, so an installation from before the sign-in keeps working as it is.
 */
import { readKeychainSecretIfPresent } from "../keychain.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";
import { FINTUAL_COOKIE_NAME, FINTUAL_SESSION_KEYCHAIN } from "./session.js";

export const FINTUAL_GQL_URL = "https://fintual.cl/gql/";

const keychainCookie = (): string | null => readKeychainSecretIfPresent(FINTUAL_SESSION_KEYCHAIN.service, FINTUAL_SESSION_KEYCHAIN.account);

function storedCookie(stored: () => string | null): string | null {
  loadRootDotenv();
  return process.env.FINTUAL_COOKIE?.trim().replace(/^["']|["']$/g, "") || stored() || null;
}

/**
 * Why a signed-in Fintual read is left out here, or null when it can be tried: the source is
 * switched off (`setup.json`), or no session cookie was ever kept (nobody signed in). A cookie that
 * is there and refused is not this: that read fails.
 */
export function fintualReadLeftOut(stored: () => string | null = keychainCookie): string | null {
  return sourceSwitchedOff("fintual") ?? (storedCookie(stored) === null ? "no Fintual session (npm run fetch:fintual-session -w nw-tracker-ingest, or npm run setup)" : null);
}

/** The `Cookie` header of a Fintual request. `stored` reads the Keychain's cookie (tests hand in a fake). */
export function fintualSessionCookie(stored: () => string | null = keychainCookie): string {
  const raw = storedCookie(stored);
  if (!raw) {
    throw new Error("No Fintual session: sign in with `npm run fetch:fintual-session -w nw-tracker-ingest` (it keeps the session cookie in the Keychain), or run npm run setup.");
  }
  return raw.includes("=") ? raw : `${FINTUAL_COOKIE_NAME}=${raw}`;
}

export async function fintualGql(
  operation: string,
  query: string,
  variables: Record<string, unknown>,
  opts: { cookie?: string; referer: string; timeoutMs?: number }
): Promise<unknown> {
  const res = await fetch(FINTUAL_GQL_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: "https://fintual.cl",
      Referer: opts.referer,
      Cookie: opts.cookie ?? fintualSessionCookie(),
    },
    body: JSON.stringify({ operationName: operation, query, variables }),
    ...(opts.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }),
  });
  const text = await res.text();
  let body: { data?: unknown; errors?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`Fintual /gql ${operation}: non-JSON HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (Array.isArray(body.errors) && body.errors.length > 0)) {
    throw new Error(`Fintual /gql ${operation}: HTTP ${res.status} ${JSON.stringify(body.errors ?? body).slice(0, 300)}`);
  }
  return body.data;
}
