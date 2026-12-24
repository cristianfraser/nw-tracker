/**
 * Where the Fintual poll's secrets come from: the repo-root `.env` when it names them (an
 * installation set up by hand), else the macOS Keychain items `npm run setup` keeps —
 * the password under `nw-tracker-fintual` (account = the sign-in e-mail) and the session cookie
 * under `nw-tracker-fintual-session` / `cookie`, which ingest's `fetch:fintual-session` writes
 * after signing in. A secret is read with `security … -w` on each use and never stored or logged.
 *
 * A read that is refused or not answered in time is an error, except for the cookie of an
 * installation whose `.env` holds the sign-in: it asked no Keychain before and needs none, so it goes
 * on without a cookie and says so in the log.
 *
 * Off a Mac there is no Keychain and only the environment is read (the hosted demo syncs nothing).
 */
import { spawnSync } from "node:child_process";
import { liveEnvRaw, liveEnvText } from "./config.js";

const PASSWORD_SERVICE = "nw-tracker-fintual";
const COOKIE_ITEM = { service: "nw-tracker-fintual-session", account: "cookie" } as const;
/** The exit status of `security find-generic-password` when the item does not exist. */
const SECURITY_ITEM_NOT_FOUND = 44;

/** One call of the `security` command. Tests hand in a fake. */
export type FintualSecurityRun = (args: readonly string[]) => { status: number | null; stdout: string; stderr: string };

export type FintualCredentialDeps = { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; security: FintualSecurityRun };

/** `security` waits for a person when the Keychain is locked, and this read holds the whole server meanwhile. */
const SECURITY_TIMEOUT_MS = 5_000;

const realSecurity: FintualSecurityRun = (args) => {
  const r = spawnSync("security", [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: SECURITY_TIMEOUT_MS, killSignal: "SIGKILL" });
  if (r.error && "code" in r.error && r.error.code === "ETIMEDOUT") {
    return { status: null, stdout: "", stderr: `no answer in ${SECURITY_TIMEOUT_MS / 1000} s (is the Keychain locked?)` };
  }
  if (r.error) throw new Error(`the security command could not run: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

const realDeps = (): FintualCredentialDeps => ({ env: process.env, platform: process.platform, security: realSecurity });

/** A `security find-generic-password` answer's text, or null when there is no such item; any other failure throws. */
function find(deps: FintualCredentialDeps, what: string, args: readonly string[]): string | null {
  if (deps.platform !== "darwin") return null;
  const r = deps.security(["find-generic-password", ...args]);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  if (r.status !== 0) throw new Error(`The Keychain item of ${what} could not be read: ${r.stderr.trim().split("\n")[0] ?? ""}`);
  return r.stdout.replace(/\n$/, "");
}

/** The session cookie as stored (a bare value, or `name=value` pairs from `.env`); null when there is none. */
export function fintualSessionCookieValue(deps: FintualCredentialDeps = realDeps()): string | null {
  const fromEnv = liveEnvText("FINTUAL_COOKIE", deps.env);
  if (fromEnv !== null) return fromEnv;
  try {
    return find(deps, "the Fintual session", ["-s", COOKIE_ITEM.service, "-a", COOKIE_ITEM.account, "-w"]) || null;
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
export function fintualLoginCredentials(deps: FintualCredentialDeps = realDeps()): { email: string; password: string } {
  const missing =
    "No Fintual sign-in: run npm run setup (the Fintual step keeps the e-mail and password in the Keychain), " +
    "or set FINTUAL_EMAIL and FINTUAL_PASSWORD in the repo-root `.env` (see `.env.example`).";
  let email = liveEnvText("FINTUAL_EMAIL", deps.env);
  const envPassword = liveEnvRaw("FINTUAL_PASSWORD", deps.env);
  if (email && envPassword) return { email, password: envPassword };
  if (!email) {
    const attributes = find(deps, "the Fintual password", ["-s", PASSWORD_SERVICE]);
    if (attributes === null) throw new Error(missing);
    const account = /^\s*"acct"<blob>="([^"]+)"\s*$/m.exec(attributes)?.[1];
    if (!account) throw new Error(`The Keychain item "${PASSWORD_SERVICE}" names no account (the Fintual sign-in e-mail): run the Fintual step of npm run setup again.`);
    email = account;
  }
  const password = envPassword || find(deps, "the Fintual password", ["-s", PASSWORD_SERVICE, "-a", email, "-w"]);
  if (!password) throw new Error(missing);
  return { email, password };
}
