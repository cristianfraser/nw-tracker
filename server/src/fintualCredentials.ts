/**
 * Where the Fintual poll's session comes from: the repo-root `.env`'s `FINTUAL_COOKIE` while it is
 * set (an installation set up by hand), else the macOS Keychain item that ingest's
 * `fetch:fintual-session` writes after signing in and both processes renew (contracts
 * `fintualSession.ts`). A secret is read with `security … -g` on each use (the contracts'
 * `keychainSecret.ts` says why not `-w`) and never logged. The password is ingest's alone.
 *
 * Off a Mac there is no Keychain and only the environment is read (the hosted demo syncs nothing).
 */
import { FINTUAL_SESSION_KEYCHAIN, type FintualSessionStore } from "nw-tracker-contracts/fintualSession";
import { liveEnvRaw, liveEnvText } from "./config.js";
import { keychainDeps, keychainItemAccount, keychainItemSecret, storeKeychainItem, type KeychainDeps } from "./serverKeychain.js";

const PASSWORD_SERVICE = "nw-tracker-fintual";
const SESSION = { what: "the Fintual session", ...FINTUAL_SESSION_KEYCHAIN };

const keychainSession = (deps: KeychainDeps): string | null => keychainItemSecret(deps, SESSION.what, SESSION.service, SESSION.account);

/** The session `/gql/` is read with. A Keychain that cannot be read throws: it is not «nobody signed in». */
export function fintualSessionStore(depsNow: () => KeychainDeps = keychainDeps): FintualSessionStore {
  const fromEnv = (): string | null => liveEnvText("FINTUAL_COOKIE", depsNow().env);
  return {
    read: () => fromEnv() ?? keychainSession(depsNow()),
    get write() {
      return fromEnv() === null ? (session: string) => storeKeychainItem(depsNow(), SESSION.what, SESSION.service, SESSION.account, session) : null;
    },
  };
}

/**
 * The cookie sent beside a saved API token, or null when there is none. An installation whose `.env`
 * holds the sign-in asked no Keychain before and needs none for the token: one that cannot be read
 * is said in the log and left out.
 */
export function fintualCookieBesideToken(deps: KeychainDeps = keychainDeps()): string | null {
  const fromEnv = liveEnvText("FINTUAL_COOKIE", deps.env);
  if (fromEnv !== null) return fromEnv;
  try {
    return keychainSession(deps);
  } catch (err) {
    if (!liveEnvText("FINTUAL_EMAIL", deps.env) || !liveEnvRaw("FINTUAL_PASSWORD", deps.env)) throw err;
    console.warn(`Fintual: going on without a session cookie. ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** The e-mail this installation signs in to Fintual with, or null: `.env`'s, else the account of the password's Keychain item. */
export function fintualAccountEmail(deps: KeychainDeps = keychainDeps()): string | null {
  return liveEnvText("FINTUAL_EMAIL", deps.env) ?? keychainItemAccount(deps, "the Fintual password", PASSWORD_SERVICE);
}
