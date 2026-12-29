import { spawnSync } from "node:child_process";
import { accountSpellings, canonicalAccount } from "nw-tracker-contracts/formats/identifiers";
import { keychainItemModifiedAt, keychainSecretFromSecurityOutput, keychainStoreCommand, plainKeychainName, securityFailureNote } from "nw-tracker-contracts/formats/keychainSecret";

/** One call of the `security` command: its arguments, and what to type on its stdin. Tests hand in a fake. */
export type SecurityRun = (args: readonly string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const runSecurity: SecurityRun = (args, input) => {
  const r = spawnSync("security", [...args], { input, encoding: "utf8" });
  if (r.error) throw new Error(`the security command could not run: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** The exit status of `security find-generic-password` when the item does not exist. */
const SECURITY_ITEM_NOT_FOUND = 44;

/** Its exit status when the Keychain would have to ask for its password and cannot (errSecInteractionNotAllowed, -25308, cut to a byte). */
const SECURITY_INTERACTION_NOT_ALLOWED = 36;

/** The Keychain is locked for this session, as it is over SSH: a person unlocks it, and nothing is wrong with the item. */
export class KeychainLockedError extends Error {
  constructor(what: string) {
    super(
      `${what}: the Mac's Keychain is locked in this session, as it is over SSH. Unlock it in this same window with ` +
        "«security unlock-keychain» (it asks for the Mac's login password) and run the command again, or run it in Terminal on the Mac itself."
    );
    this.name = "KeychainLockedError";
  }
}

/** The error of a failed `security` call. `why` must hold nothing `security` printed about a write. */
const keychainFailure = (what: string, status: number | null, why: string): Error =>
  status === SECURITY_INTERACTION_NOT_ALLOWED ? new KeychainLockedError(what) : new Error(`${what}: ${why}`);

/** The account an item is under, as `find-generic-password` prints it among the attributes. */
const ACCOUNT_ATTRIBUTE = /^\s*"acct"<blob>="([^"]+)"\s*$/m;

/**
 * `find-generic-password` for an account, whatever its spelling: `-a` matches letter for letter
 * (and `add-generic-password -U` under another capital makes a second item). The given spelling is
 * asked first, then the others that can be listed (`accountSpellings`); an e-mail's capitals cannot,
 * so the service's first item is compared too, which finds one among several only when it is first.
 * `account` is the spelling the answer is about: the given one when there is no item.
 */
function findItem(run: SecurityRun, service: string, account: string, flags: readonly string[] = []) {
  const find = (spelling: string) => ({ account: spelling, ...run(["find-generic-password", "-s", service, "-a", spelling, ...flags]) });
  let missing: ReturnType<typeof find> | null = null;
  for (const spelling of accountSpellings(account)) {
    const found = find(spelling);
    if (found.status !== SECURITY_ITEM_NOT_FOUND) return found;
    missing ??= found;
  }
  if (account.includes("@")) {
    const first = run(["find-generic-password", "-s", service]);
    if (first.status !== 0 && first.status !== SECURITY_ITEM_NOT_FOUND) return { account, ...first };
    const other = first.status === 0 ? ACCOUNT_ATTRIBUTE.exec(first.stdout)?.[1] : undefined;
    if (other !== undefined && canonicalAccount(other) === canonicalAccount(account)) return find(other);
  }
  return missing!;
}

/**
 * When the Keychain item was last modified — read from its attributes, without `-w`, so the secret
 * itself never leaves the Keychain here. Null when the item is missing or its date cannot be read; any other failure of `security` throws.
 */
export function readKeychainItemModifiedAt(service: string, account: string, run: SecurityRun = runSecurity): Date | null {
  const r = findItem(run, service, account);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  // A locked Keychain or no GUI session is not «missing» and must not read as it.
  if (r.status !== 0) throw keychainFailure(`Keychain item "${service}"/"${account}" could not be read`, r.status, securityFailureNote(r.stderr));
  return keychainItemModifiedAt(r.stdout);
}

/** The account of a service's first item, for a service that keeps one; null when there is none. */
export function keychainAccountOf(service: string, run: SecurityRun = runSecurity): string | null {
  const r = run(["find-generic-password", "-s", service]);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  if (r.status !== 0) throw keychainFailure(`Keychain item "${service}" could not be looked up`, r.status, securityFailureNote(r.stderr));
  return ACCOUNT_ATTRIBUTE.exec(r.stdout)?.[1] ?? null;
}

/**
 * A Keychain item's secret, or null when there is no such item; any other failure throws.
 *
 * Read with `-g`, never `-w`: `-g` says whether the secret is printed in hexadecimal, `-w` prints the
 * bare digits of one with an accent or an «ñ», which read as a password made of those digits
 * (`keychainSecret.ts` in the contracts). What `security` prints never goes into an error.
 */
export function readKeychainSecretIfPresent(service: string, account: string, run: SecurityRun = runSecurity): string | null {
  const r = findItem(run, service, account, ["-g"]);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  if (r.status !== 0) throw keychainFailure(`Keychain item "${service}"/"${account}" could not be read`, r.status, securityFailureNote(r.stderr));
  const secret = keychainSecretFromSecurityOutput(r.stderr);
  if (!secret) throw new Error(`Keychain item "${service}"/"${account}" is empty.`);
  return secret;
}

/**
 * Read a secret from the macOS Keychain; `npm run setup` stores them. By hand (the flagless `-w`
 * prompts, so the password never lands in shell history):
 *   security add-generic-password -s nw-tracker-santander -a "<RUT>" -w
 *
 * The value is passed straight to Playwright's `fill()` and is never logged or written to disk.
 */
export function readKeychainSecret(service: string, account: string, run: SecurityRun = runSecurity): string {
  const secret = readKeychainSecretIfPresent(service, account, run);
  if (secret === null) {
    throw new Error(
      `Keychain item not found (service "${service}", account "${account}").\n` +
        `Store it with npm run setup, or:\n  security add-generic-password -s ${service} -a "${account}" -w`
    );
  }
  return secret;
}

/** What the setup wizard does to the Keychain: find an item, write one, remove one. It hands no secret back. */
export type KeychainStore = {
  /** The account the item is under (it may spell `account` differently), or null when there is none. */
  storedAccount(service: string, account: string): string | null;
  /** Write an item; one already there under another spelling is the one written. */
  store(service: string, account: string, secret: string): void;
  /** Delete an item; one that is not there is left so. */
  remove(service: string, account: string): void;
};

/**
 * The macOS Keychain through `security`. A secret is written on `security -i`'s stdin
 * (`keychainStoreCommand`), then read back: the item must hold what was written.
 */
export function keychainStore(run: SecurityRun = runSecurity): KeychainStore {
  const find = (service: string, account: string) => findItem(run, plainKeychainName("service", service), plainKeychainName("account", account));
  const storedAccount = (service: string, account: string): string | null => {
    const r = find(service, account);
    if (r.status === 0) return r.account;
    if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
    throw keychainFailure(`Keychain item "${service}"/"${account}" could not be looked up`, r.status, securityFailureNote(r.stderr));
  };
  return {
    storedAccount,
    remove(service, account) {
      // A lookup that fails leaves the given spelling, and the delete says what is wrong.
      const r = run(["delete-generic-password", "-s", service, "-a", find(service, account).account]);
      if (r.status !== 0 && r.status !== SECURITY_ITEM_NOT_FOUND) {
        throw keychainFailure(`Keychain item "${service}"/"${account}" could not be removed`, r.status, securityFailureNote(r.stderr));
      }
    },
    store(service, account, secret) {
      // Refused before anything runs.
      keychainStoreCommand(service, account, secret);
      const at = storedAccount(service, account) ?? account;
      const written = run(["-i"], keychainStoreCommand(service, at, secret));
      if (written.status !== 0) throw keychainFailure(`Keychain item "${service}"/"${account}" could not be stored`, written.status, `security -i exited ${written.status ?? "by signal"}`);
      const back = run(["find-generic-password", "-s", service, "-a", at, "-g"]);
      if (back.status !== 0 || keychainSecretFromSecurityOutput(back.stderr) !== secret) {
        throw new Error(`the Keychain item "${service}"/"${account}" does not read back as written`);
      }
    },
  };
}
