/**
 * The kernel's wall around a document replay (macOS `sandbox-exec`): whatever the steps run (Python,
 * qpdf, curl), nothing leaves the machine, nothing reaches another nw-tracker on it, and nothing
 * outside the work folder is written.
 */
import fs from "node:fs";

export type SandboxRules = {
  /** The one port of this machine that may be reached: the replay's server. */
  serverPort: number;
  workDir: string;
  /** Never written: this checkout, the main one, the capture. */
  readOnly: readonly string[];
  /** Never read: `.env`, the live `cfraser/` and database, the Keychain. */
  unreadable: readonly string[];
};

const quoted = (p: string) => `"${p.replace(/["\\]/g, "\\$&")}"`;
/** The kernel matches resolved paths: a link (`/tmp`) in a rule would match nothing. */
const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);

/** A later rule wins, so the work folder's comes last. */
export function sandboxProfile(r: SandboxRules): string {
  const work = quoted(real(r.workDir));
  return [
    "(version 1)",
    "(allow default)",
    "(deny network-outbound)",
    `(allow network-outbound (remote ip "localhost:${r.serverPort}"))`,
    "(allow network-outbound (remote unix-socket))",
    '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
    // The browsers only: git itself runs from Xcode's folder there.
    '(deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/osascript") (regex #"^/Applications/(Google Chrome|Chromium|Firefox|Safari)"))',
    // Setuid, so refused inside: a step's leftover processes are found with it.
    '(allow process-exec* (with no-sandbox) (literal "/bin/ps"))',
    ...r.readOnly.map((p) => `(deny file-write* (subpath ${quoted(real(p))}))`),
    ...r.unreadable.map((p) => `(deny file-read* file-write* (subpath ${quoted(real(p))}))`),
    `(allow file-read* file-write* (subpath ${work}))`,
    "",
  ].join("\n");
}
