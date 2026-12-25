/**
 * The macOS Keychain items `npm run setup` keeps, for the server's own secrets
 * (`fintualCredentials.ts`, `bcentralCredentials.ts`); only the Fintual session is written too. A secret is read with `security … -g` on
 * each use (the contracts' `keychainSecret.ts` says why not `-w`) and never stored or logged.
 * Off a Mac there is no Keychain: every item reads as absent.
 */
import { spawnSync } from "node:child_process";
import { keychainSecretFromSecurityOutput, keychainStoreCommand, securityFailureNote } from "nw-tracker-contracts/formats/keychainSecret";

/** One call of the `security` command: its arguments, and what to type on its stdin. Tests hand in a fake. */
export type SecurityRun = (args: readonly string[], input?: string) => { status: number | null; stdout: string; stderr: string };

export type KeychainDeps = { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; security: SecurityRun };

/** The exit status of `security find-generic-password` when the item does not exist. */
export const SECURITY_ITEM_NOT_FOUND = 44;

/** `security` waits for a person when the Keychain is locked, and this read holds the whole server meanwhile. */
const SECURITY_TIMEOUT_MS = 5_000;

const spawnSecurity: SecurityRun = (args, input) => {
  const r = spawnSync("security", [...args], { encoding: "utf8", input: input ?? "", stdio: ["pipe", "pipe", "pipe"], timeout: SECURITY_TIMEOUT_MS, killSignal: "SIGKILL" });
  if (r.error && "code" in r.error && r.error.code === "ETIMEDOUT") {
    return { status: null, stdout: "", stderr: `no answer in ${SECURITY_TIMEOUT_MS / 1000} s (is the Keychain locked?)` };
  }
  if (r.error) throw new Error(`the security command could not run: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

let systemSecurity = spawnSecurity;

/** The `security` behind {@link keychainDeps}: the test setup puts an empty Keychain here, so no test reads the machine's. @public */
export function useSecurityRun(run: SecurityRun): void {
  systemSecurity = run;
}

export const keychainDeps = (): KeychainDeps => ({ env: process.env, platform: process.platform, security: (args, input) => systemSecurity(args, input) });

/** A `security find-generic-password` answer, or null when there is no such item; any other failure throws. */
export function findKeychainItem(deps: KeychainDeps, what: string, args: readonly string[]): { stdout: string; stderr: string } | null {
  if (deps.platform !== "darwin") return null;
  const r = deps.security(["find-generic-password", ...args]);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  if (r.status !== 0) throw new Error(`The Keychain item of ${what} could not be read: ${securityFailureNote(r.stderr)}`);
  return r;
}

/** An item's secret, or null when there is no such item or it is empty. */
export function keychainItemSecret(deps: KeychainDeps, what: string, service: string, account: string): string | null {
  const found = findKeychainItem(deps, what, ["-s", service, "-a", account, "-g"]);
  return found === null ? null : keychainSecretFromSecurityOutput(found.stderr) || null;
}

/** Write an item and read it back: it must hold what was written. No error repeats what `security` printed. */
export function storeKeychainItem(deps: KeychainDeps, what: string, service: string, account: string, secret: string): void {
  const written = deps.security(["-i"], keychainStoreCommand(service, account, secret));
  if (written.status !== 0) throw new Error(`The Keychain item of ${what} could not be written: security exited ${written.status ?? "by signal"}`);
  if (keychainItemSecret(deps, what, service, account) !== secret) throw new Error(`The Keychain item of ${what} does not read back as written`);
}

/** The account of a service's item (`"acct"<blob>="…"` in its attributes), or null when there is no item. */
export function keychainItemAccount(deps: KeychainDeps, what: string, service: string): string | null {
  const found = findKeychainItem(deps, what, ["-s", service]);
  if (found === null) return null;
  const account = /^\s*"acct"<blob>="([^"]+)"\s*$/m.exec(found.stdout)?.[1];
  if (!account) throw new Error(`The Keychain item "${service}" names no account (the sign-in e-mail): run its step of npm run setup again.`);
  return account;
}
