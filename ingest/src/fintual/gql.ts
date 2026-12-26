/**
 * One query to Fintual's own `/gql/` (`gqlRequest.ts`), signed in.
 *
 * The session is the Keychain's, where a sign-in (`sessionBrowser.ts`) leaves it, and is renewed
 * there when it runs out (contracts `fintualSession.ts`, the server's way too). One that ended is
 * replaced by signing in again, within the bounds of `signInGate.ts`; where nobody ever signed in,
 * nothing here does.
 * `FINTUAL_COOKIE` in the root `.env`, the value once copied from a browser by hand, is read first
 * while it is set, so an installation from before the sign-in keeps working as it is.
 */
import { FINTUAL_SESSION_COMMAND, FINTUAL_SESSION_KEYCHAIN, FintualSignInNeededError, fintualSession, type FintualSession, type FintualSessionStore } from "nw-tracker-contracts/fintualSession";
import { keychainStore, readKeychainSecretIfPresent } from "../keychain.js";
import { log } from "../log.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";
import { fintualGqlWith, type GqlOptions } from "./gqlRequest.js";
import { fintualSignInAndStore } from "./sessionBrowser.js";
import { fintualSignInEmail } from "./signInEmail.js";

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

/**
 * `session`, signed in again with `signIn` when it has ended, and the request sent once more. A
 * session nobody ever kept, or one from `.env`, is not ours to replace. The requests of this process
 * share one sign-in.
 */
export function signedInAgainWhenEnded(session: FintualSession, store: FintualSessionStore, signIn: () => Promise<unknown>): FintualSession {
  let signingIn: Promise<unknown> | null = null;
  return {
    async send(request) {
      try {
        return await session.send(request);
      } catch (err) {
        if (!(err instanceof FintualSignInNeededError) || store.write === null || store.read() === null) throw err;
        log(`${err.reason}: signing in again`);
      }
      await (signingIn ??= signIn().finally(() => (signingIn = null)));
      return session.send(request);
    },
  };
}

const store = fintualSessionStore();
const signedIn = signedInAgainWhenEnded(fintualSession({ store, fetch: (url, init) => fetch(url, init) }), store, () =>
  fintualSignInAndStore({ email: fintualSignInEmail(), attended: false })
);

export function fintualGql(operation: string, query: string, variables: Record<string, unknown>, opts: GqlOptions): Promise<unknown> {
  return fintualGqlWith(signedIn, operation, query, variables, opts);
}
