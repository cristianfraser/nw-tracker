/**
 * A Keychain secret as macOS's `security find-generic-password -g` prints it, on stderr:
 *
 *   password: "plain text"              every byte printable ASCII and none a backslash
 *   password: 0x70C3B1  "p\303\261"     any other byte: the whole secret in hexadecimal, then an escaped rendering
 *   password: 0x0A                      no printable byte at all
 *   password:                           an empty secret
 *
 * (`print_buffer` in Apple's SecurityTool, `keychain_utilities.c`; compared with a Mac's output.)
 * This form says which of the two it is. `-w` does not: it prints the bare hexadecimal digits of a
 * secret with an accent or an «ñ», which read as a password made of those digits. So every reader of
 * a Keychain secret reads `-g` through this rule; Python's is `ingest/python/keychain_secret.py`. Both assert
 * `server/contracts/data/keychainSecretOutputCases.json`.
 */

const PASSWORD_LINE = /^password: (.*)$/m;

/** The secret in `security … -g`'s stderr, decoded as UTF-8. Throws when the output has no readable password line. */
export function keychainSecretFromSecurityOutput(stderr: string): string {
  const line = PASSWORD_LINE.exec(stderr)?.[1];
  // Never quote the output in an error: it holds the secret.
  if (line === undefined) throw new Error("security printed no «password:» line");
  if (line === "") return "";
  const hex = /^0x((?:[0-9A-Fa-f]{2})+)(?: |  ".*")$/.exec(line)?.[1];
  if (hex !== undefined) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(hex, "hex"));
    } catch {
      throw new Error("the Keychain secret is not UTF-8 text");
    }
  }
  const quoted = /^"(.*)"$/.exec(line)?.[1];
  if (quoted === undefined) throw new Error("security's «password:» line is in a form this reader does not know");
  return quoted;
}

/**
 * When an item was last modified, from the attributes `security find-generic-password` prints on
 * stdout (`"mdat"<timedate>=0x… "20260805030915Z\000"`; no `-g` needed, so no secret is read). Null
 * when they state none.
 */
export function keychainItemModifiedAt(stdout: string): Date | null {
  const m = /"mdat"<timedate>=\S+\s+"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(stdout);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
}

/** Why `security` failed, from its stderr: its first line that is not the password's. Safe to put in an error. */
export function securityFailureNote(stderr: string): string {
  return stderr.split("\n").find((line) => line.trim() !== "" && !line.startsWith("password:"))?.trim() ?? "";
}

/** A service or account name goes into a `security -i` command line: only characters that need no quoting. */
export function plainKeychainName(what: string, value: string): string {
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
 * «ñ» included); a line break or another control character is refused because no site's password
 * field takes one, so it can only be a paste gone wrong.
 */
export function keychainSecretProblem(secret: string): string | null {
  if (!secret) return "an empty secret is not stored";
  return /[\u0000-\u001f\u007f]/.test(secret) ? "it has a line break or another character no password field takes" : null;
}

/**
 * The command that writes an item, for `security -i`'s stdin, the secret in hexadecimal (`-X`): it
 * never reaches a process argument list, and no character of it needs quoting. Throws, without the
 * secret, on one that cannot be kept. What `security` prints about a write can repeat the command:
 * never put it in an error, and read the item back.
 */
export function keychainStoreCommand(service: string, account: string, secret: string): string {
  const refused = (why: string): Error => new Error(`the secret of the Keychain item "${service}"/"${account}" was not stored: ${why}`);
  const problem = keychainSecretProblem(secret);
  if (problem !== null) throw refused(problem);
  const hex = Buffer.from(secret, "utf8").toString("hex");
  const command = `add-generic-password -U -s ${plainKeychainName("service", service)} -a ${plainKeychainName("account", account)} -X ${hex}\n`;
  if (command.length > SECURITY_COMMAND_MAX) throw refused(`its ${hex.length / 2} bytes are more than one security command takes`);
  return command;
}

/**
 * The stderr line `security … -g` prints for a secret: the same rule the other way, for the fakes
 * the Keychain tests hand in.
 *
 * @public read by test fakes in two workspaces, which knip does not follow from here
 */
export function securityPasswordOutput(secret: string): string {
  const bytes = [...Buffer.from(secret, "utf8")];
  const printable = (b: number): boolean => b >= 0x20 && b <= 0x7e && b !== 0x5c;
  const ascii = bytes.some(printable);
  const hex = bytes.some((b) => !printable(b));
  const escaped = bytes.map((b) => (printable(b) ? String.fromCharCode(b) : `\\${b.toString(8).padStart(3, "0")}`)).join("");
  return `password: ${hex ? `0x${Buffer.from(bytes).toString("hex").toUpperCase()}${ascii ? " " : ""} ` : ""}${ascii ? `"${escaped}"` : ""}\n`;
}
