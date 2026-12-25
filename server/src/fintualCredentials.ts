/**
 * Where the Fintual poll's secrets come from: the repo-root `.env` when it names them (an
 * installation set up by hand), else the macOS Keychain items `npm run setup` keeps —
 * the password under `nw-tracker-fintual` (account = the sign-in e-mail) and the session cookie
 * under `nw-tracker-fintual-session` / `cookie`, which ingest's `fetch:fintual-session` writes
 * after signing in. A secret is read with `security … -g` on each use (the contracts' `keychainSecret.ts`
 * says why not `-w`) and never stored or logged.
 *
 * A read that is refused or not answered in time is an error, except for the cookie of an
 * installation whose `.env` holds the sign-in: it asked no Keychain before and needs none, so it goes
 * on without a cookie and says so in the log.
 *
 * Off a Mac there is no Keychain and only the environment is read (the hosted demo syncs nothing).
 */
import { liveEnvRaw, liveEnvText } from "./config.js";
import { rootDotenvValuesChangedAt } from "./rootDotenv.js";
import { keychainDeps, keychainItemAccount, keychainItemChangedAt, keychainItemSecret, type KeychainDeps, type SecurityRun } from "./serverKeychain.js";

const PASSWORD_SERVICE = "nw-tracker-fintual";
const COOKIE_ITEM = { service: "nw-tracker-fintual-session", account: "cookie" } as const;

export type FintualSecurityRun = SecurityRun;
export type FintualCredentialDeps = KeychainDeps;

/** The session cookie as stored (a bare value, or `name=value` pairs from `.env`); null when there is none. */
export function fintualSessionCookieValue(deps: FintualCredentialDeps = keychainDeps()): string | null {
  const fromEnv = liveEnvText("FINTUAL_COOKIE", deps.env);
  if (fromEnv !== null) return fromEnv;
  try {
    return keychainItemSecret(deps, "the Fintual session", COOKIE_ITEM.service, COOKIE_ITEM.account);
  } catch (err) {
    if (!liveEnvText("FINTUAL_EMAIL", deps.env) || !liveEnvRaw("FINTUAL_PASSWORD", deps.env)) throw err;
    console.warn(`Fintual: going on without a session cookie. ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * The e-mail and password of `POST /api/access_tokens`. The Keychain item is found by its service
 * alone and its account is the e-mail (`"acct"<blob>="…"` in the item's attributes), so the e-mail
 * needs no second home.
 */
export function fintualLoginCredentials(deps: FintualCredentialDeps = keychainDeps()): { email: string; password: string } {
  const missing =
    "No Fintual sign-in: run npm run setup (the Fintual step keeps the e-mail and password in the Keychain), " +
    "or set FINTUAL_EMAIL and FINTUAL_PASSWORD in the repo-root `.env` (see `.env.example`).";
  let email = liveEnvText("FINTUAL_EMAIL", deps.env);
  const envPassword = liveEnvRaw("FINTUAL_PASSWORD", deps.env);
  if (email && envPassword) return { email, password: envPassword };
  if (!email) {
    const account = keychainItemAccount(deps, "the Fintual password", PASSWORD_SERVICE);
    if (account === null) throw new Error(missing);
    email = account;
  }
  const password = envPassword || keychainItemSecret(deps, "the Fintual password", PASSWORD_SERVICE, email);
  if (!password) throw new Error(missing);
  return { email, password };
}

/** When the password {@link fintualLoginCredentials} answers was last changed, or null when that cannot be told. Reads no secret. */
export function fintualCredentialChangedAt(email: string, deps: FintualCredentialDeps = keychainDeps()): Date | null {
  if (liveEnvRaw("FINTUAL_PASSWORD", deps.env)) return rootDotenvValuesChangedAt();
  return keychainItemChangedAt(deps, "the Fintual password", PASSWORD_SERVICE, email);
}
