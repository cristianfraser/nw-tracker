/**
 * One query to Fintual's own `/gql/`, signed in. The queries are the ones Fintual's web app sends
 * (its bundle carries their text). An HTTP error, a GraphQL error or a non-JSON answer throws.
 *
 * The session is the Keychain's, where `fetch:fintual-session` (`session.ts`) leaves it after signing
 * in, and is renewed there when it runs out (contracts `fintualSession.ts`, the server's way too).
 * `FINTUAL_COOKIE` in the root `.env`, the value once copied from a browser by hand, is read first
 * while it is set, so an installation from before the sign-in keeps working as it is.
 */
import { FINTUAL_GQL_URL, FINTUAL_SESSION_COMMAND, FINTUAL_SESSION_KEYCHAIN, fintualSession, type FintualSession, type FintualSessionStore } from "nw-tracker-contracts/fintualSession";
import { keychainStore, readKeychainSecretIfPresent } from "../keychain.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";

const { service, account } = FINTUAL_SESSION_KEYCHAIN;
const keychainSession = (): string | null => readKeychainSecretIfPresent(service, account);

function envSession(): string | null {
  loadRootDotenv();
  return process.env.FINTUAL_COOKIE?.trim() || null;
}

/**
 * Why a signed-in Fintual read is left out here, or null when it can be tried: the source is
 * switched off (`setup.json`), or no session was ever kept (nobody signed in). A session that is
 * there and refused is not this: that read fails.
 */
export function fintualReadLeftOut(stored: () => string | null = keychainSession): string | null {
  return sourceSwitchedOff("fintual") ?? ((envSession() ?? stored()) === null ? `no Fintual session (${FINTUAL_SESSION_COMMAND}, or npm run setup)` : null);
}

/** Where this process reads and keeps the session. The Keychain's halves are parameters for the tests. */
export function fintualSessionStore(
  stored: () => string | null = keychainSession,
  keep: (session: string) => void = (session) => keychainStore().store(service, account, session)
): FintualSessionStore {
  return {
    read: () => envSession() ?? stored(),
    get write() {
      return envSession() === null ? keep : null;
    },
  };
}

const signedIn = fintualSession({ store: fintualSessionStore(), fetch: (url, init) => fetch(url, init) });

type GqlOptions = { referer: string; timeoutMs?: number; session?: FintualSession };

export async function fintualGql(operation: string, query: string, variables: Record<string, unknown>, opts: GqlOptions): Promise<unknown> {
  const res = await (opts.session ?? signedIn).send((cookie) =>
    fetch(FINTUAL_GQL_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: "https://fintual.cl",
        Referer: opts.referer,
        Cookie: cookie,
      },
      body: JSON.stringify({ operationName: operation, query, variables }),
      ...(opts.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }),
    })
  );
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
