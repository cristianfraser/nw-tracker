import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Decrypt `from` into `to` with qpdf; throws when the password does not open it. The password
 * goes on stdin (`--password-file=-`, qpdf ≥ 10.2), never on the command line.
 */
export function decryptPdf(from: string, to: string, password: string): void {
  try {
    execFileSync("qpdf", ["--decrypt", "--password-file=-", from, to], { input: `${password}\n`, stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    fs.rmSync(to, { force: true });
    throw new Error(`qpdf could not decrypt ${path.basename(from)}: ${err instanceof Error ? err.message.split("\n").pop() : String(err)}`);
  }
}
