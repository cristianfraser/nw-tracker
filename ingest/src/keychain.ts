import { execFileSync, spawnSync } from "node:child_process";
import { keychainSecretFromSecurityOutput, securityFailureNote } from "nw-tracker-contracts/formats/keychainSecret";

/** One call of the `security` command: its arguments, and what to type on its stdin. Tests hand in a fake. */
export type SecurityRun = (args: readonly string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const runSecurity: SecurityRun = (args, input) => {
  const r = spawnSync("security", [...args], { input, encoding: "utf8" });
  if (r.error) throw new Error(`the security command could not run: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** The exit status of `security find-generic-password` when the item does not exist. */
const SECURITY_ITEM_NOT_FOUND = 44;

/**
 * When the Keychain item was last modified — read from its attributes, without `-w`, so the secret
 * itself never leaves the Keychain here. Null when the item is missing or its date cannot be read; any other failure of `security` throws.
 * `security` prints it as `"mdat"<timedate>=0x… "20260805030915Z\000"`.
 */
export function readKeychainItemModifiedAt(service: string, account: string): Date | null {
  let out: string;
  try {
    out = execFileSync("security", ["find-generic-password", "-s", service, "-a", account], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    // `security` exits 44 (errSecItemNotFound) when there is no such item; anything else (a locked
    // Keychain, no GUI session) is not «missing» and must not read as it.
    if (typeof err === "object" && err !== null && "status" in err && err.status === SECURITY_ITEM_NOT_FOUND) return null;
    throw new Error(
      `Keychain item "${service}"/"${account}" could not be read: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
    );
  }
  const m = /"mdat"<timedate>=\S+\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(out);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
}

/**
 * A Keychain item's secret, or null when there is no such item; any other failure throws.
 *
 * Read with `-g`, never `-w`: `-g` says whether the secret is printed in hexadecimal, `-w` prints the
 * bare digits of one with an accent or an «ñ», which read as a password made of those digits
 * (`keychainSecret.ts` in the contracts). What `security` prints never goes into an error.
 */
export function readKeychainSecretIfPresent(service: string, account: string, run: SecurityRun = runSecurity): string | null {
  const r = run(["find-generic-password", "-s", service, "-a", account, "-g"]);
  if (r.status === SECURITY_ITEM_NOT_FOUND) return null;
  if (r.status !== 0) throw new Error(`Keychain item "${service}"/"${account}" could not be read: ${securityFailureNote(r.stderr)}`);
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

/** What the setup wizard does to the Keychain: ask whether an item exists, write one, remove one. It hands no secret back. */
export type KeychainStore = {
  has(service: string, account: string): boolean;
  store(service: string, account: string, secret: string): void;
  /** Delete an item; one that is not there is left so. */
  remove(service: string, account: string): void;
};

/** A service or account name goes into a `security -i` command line: only characters that need no quoting. */
function plainName(what: string, value: string): string {
  if (!/^[A-Za-z0-9@._+-]+$/.test(value)) throw new Error(`Keychain ${what} ${JSON.stringify(value)} has a character a Keychain item name here may not hold`);
  return value;
}

/**
 * The longest command `security -i` takes, its newline included. It cuts a longer line there, stores
 * the item with half its secret and runs the rest as another command, whose text it prints.
 */
const SECURITY_COMMAND_MAX = 4095;

/**
 * Why a secret cannot be kept in the Keychain, or null. Any text is read back as itself (accents and
 * «ñ» included: `readKeychainSecretIfPresent`); a line break or another control character is refused
 * because no site's password field takes one, so it can only be a paste gone wrong.
 */
export function keychainSecretProblem(secret: string): string | null {
  if (!secret) return "an empty secret is not stored";
  return /[\u0000-\u001f\u007f]/.test(secret) ? "it has a line break or another character no password field takes" : null;
}

/**
 * The macOS Keychain through `security`. A secret is written as a command on `security -i`'s stdin,
 * in hexadecimal (`-X`): it never reaches a process argument list, and no character of it needs
 * quoting. The item is then read back and must hold what was written. What `security` prints about a
 * write never goes into an error: it can repeat the command.
 */
export function keychainStore(run: SecurityRun = runSecurity): KeychainStore {
  const find = (service: string, account: string, withSecret: boolean) =>
    run(["find-generic-password", "-s", plainName("service", service), "-a", plainName("account", account), ...(withSecret ? ["-g"] : [])]);
  return {
    has(service, account) {
      const r = find(service, account, false);
      if (r.status === 0) return true;
      if (r.status === SECURITY_ITEM_NOT_FOUND) return false;
      throw new Error(`Keychain item "${service}"/"${account}" could not be looked up: ${r.stderr.trim().split("\n")[0] ?? ""}`);
    },
    remove(service, account) {
      const r = run(["delete-generic-password", "-s", plainName("service", service), "-a", plainName("account", account)]);
      if (r.status !== 0 && r.status !== SECURITY_ITEM_NOT_FOUND) {
        throw new Error(`Keychain item "${service}"/"${account}" could not be removed: ${r.stderr.trim().split("\n")[0] ?? ""}`);
      }
    },
    store(service, account, secret) {
      const problem = keychainSecretProblem(secret);
      if (problem !== null) throw new Error(`the secret of the Keychain item "${service}"/"${account}" was not stored: ${problem}`);
      const hex = Buffer.from(secret, "utf8").toString("hex");
      const command = `add-generic-password -U -s ${plainName("service", service)} -a ${plainName("account", account)} -X ${hex}\n`;
      if (command.length > SECURITY_COMMAND_MAX) {
        throw new Error(`the secret of the Keychain item "${service}"/"${account}" was not stored: its ${hex.length / 2} bytes are more than one security command takes`);
      }
      const written = run(["-i"], command);
      if (written.status !== 0) throw new Error(`security -i exited ${written.status ?? "by signal"} writing the Keychain item "${service}"/"${account}"`);
      const back = find(service, account, true);
      if (back.status !== 0 || keychainSecretFromSecurityOutput(back.stderr) !== secret) {
        throw new Error(`the Keychain item "${service}"/"${account}" does not read back as written`);
      }
    },
  };
}
