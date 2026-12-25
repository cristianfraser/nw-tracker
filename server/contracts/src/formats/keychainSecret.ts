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
