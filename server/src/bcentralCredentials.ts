/**
 * The Banco Central (BDE) account: the repo-root `.env` (`BCENTRAL_EMAIL`, `BCENTRAL_PASSWORD`)
 * when it names them, else the Keychain item `npm run setup` keeps under `nw-tracker-bcentral`,
 * found by its service alone (its account is the e-mail). With both in `.env` the Keychain is never
 * asked. Whether an account is configured is decided here alone: it picks which source each series
 * is read from.
 */
import { liveEnvRaw, liveEnvText } from "./config.js";
import { keychainDeps, keychainItemAccount, keychainItemSecret, type KeychainDeps } from "./serverKeychain.js";

export type BcentralCredentials = {
  email: string;
  password: string;
};

const SERVICE = "nw-tracker-bcentral";
const WHAT = "the Banco Central account";

export function loadBcentralCredentials(deps: KeychainDeps = keychainDeps()): BcentralCredentials | null {
  const envEmail = liveEnvText("BCENTRAL_EMAIL", deps.env);
  const envPassword = liveEnvRaw("BCENTRAL_PASSWORD", deps.env)?.trim();
  if (envEmail && envPassword) return { email: envEmail, password: envPassword };
  const email = envEmail ?? keychainItemAccount(deps, WHAT, SERVICE);
  if (email === null) return null;
  const password = envPassword || keychainItemSecret(deps, WHAT, SERVICE, email);
  return password ? { email, password } : null;
}

export function isBcentralConfigured(): boolean {
  return loadBcentralCredentials() !== null;
}
