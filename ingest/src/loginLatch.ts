import fs from "node:fs";
import path from "node:path";
import { credentialReplacedSince, loginLatchText, parseLoginLatch, type LoginLatchKind, type LoginLatchRecord } from "nw-tracker-contracts/formats/loginLatch";
import { readKeychainItemModifiedAt } from "./keychain.js";
import { log } from "./log.js";
import { resolveCfraserDir } from "./paths.js";

/**
 * A credentials rejection is remembered between runs, per site.
 *
 * When a site answers the login with «the data is wrong» the stored clave no longer matches
 * (Santander, 2026-09-12 → 09-14: three nightly attempts in a row, the Keychain item unchanged
 * since 08-05, the same clave having logged in fine on 09-11 22:38). An unattended runner that
 * keeps presenting a wrong clave every night is exactly how a bank ends up blocking it, so the
 * rejection latches further logins OFF. The latch is not a silent skip: every run still fails the
 * step with a message naming the rejection and the fix, so the nightly notification keeps firing
 * until someone acts. It clears itself once the Keychain item is modified after the rejection (the
 * only fix that can help), on a successful login, or for one run with `--force`.
 *
 * A confirmation step after the clave (a push, an SMS or e-mail code) latches too: an unattended
 * run cannot answer it, and logging in hourly into it would send the user a confirmation request
 * every time. A new clave does not answer it, so the Keychain item never clears that latch: a run
 * with `--force` started by hand (the user at the machine to confirm) does, once it logs in.
 */
export type LoginLatchSpec = {
  /** File under `cfraser/`, e.g. `.santander-login-rejected.json`. */
  fileName: string;
  /** Who rejected the login, as the messages say it («the bank», «MetLife»). */
  site: string;
  /** What was rejected («RUT/Clave Digital»). */
  credentials: string;
  /** How a person tries once regardless; `--force` when left out. */
  byHand?: string;
};

export type LoginLatch = {
  path(): string;
  /** Whether a rejection is on file (the runner's veto reads it without the Keychain). */
  isLatched(): boolean;
  /**
   * Why the login is latched, for the run report's state (`bank-login:<bank>` on the server); null
   * when it is not, or when the latch file does not read (the fetch step throws naming the file).
   */
  latchKind(): LoginLatchKind | null;
  recordCredentialsRejected(message: string): void;
  /** The site asked to confirm the login after the clave (see above). `announce: false` while someone is being asked to: they are told what to do instead. */
  recordChallenge(message: string, opts?: { announce: boolean }): void;
  clear(reason: string): void;
  /** Throw before any browser opens when the last login was a credentials rejection (see above). */
  assertNotLatched(keychainService: string, account: string, force: boolean, readModifiedAt?: (service: string, account: string) => Date | null): void;
};

export function loginLatch(spec: LoginLatchSpec): LoginLatch {
  const file = () => path.join(resolveCfraserDir(), spec.fileName);

  function read(): LoginLatchRecord | null {
    const f = file();
    return fs.existsSync(f) ? parseLoginLatch(fs.readFileSync(f, "utf8"), f) : null;
  }

  function write(latch: LoginLatchRecord): void {
    fs.writeFileSync(file(), loginLatchText(latch));
  }

  function clear(reason: string): void {
    const f = file();
    if (!fs.existsSync(f)) return;
    fs.unlinkSync(f);
    log(`login latch cleared — ${reason}`);
  }

  return {
    path: file,
    isLatched: () => fs.existsSync(file()),
    latchKind() {
      try {
        return read()?.kind ?? null;
      } catch {
        // A malformed latch still latches (`isLatched`); `assertNotLatched` fails the step naming it.
        return null;
      }
    },
    recordCredentialsRejected(message) {
      write({ at: new Date().toISOString(), message, kind: "credentials" });
      log(`${spec.site} rejected the credentials — logins are latched off until the Keychain item is updated (${file()})`);
    },
    recordChallenge(message, { announce } = { announce: true }) {
      write({ at: new Date().toISOString(), message, kind: "challenge" });
      if (announce) log(`${spec.site} asked to confirm the login — logins are latched off until a run with --force logs in (${file()})`);
    },
    clear,
    assertNotLatched(keychainService, account, force, readModifiedAt = readKeychainItemModifiedAt) {
      const latch = read();
      if (!latch) return;
      if (latch.kind === "challenge") {
        if (force) {
          log(`--force: logging in despite the confirmation step of ${latch.at}`);
          return;
        }
        throw new Error(
          `Not logging in: ${spec.site} asked to confirm the login on ${latch.at} («${latch.message}»), which an ` +
            `unattended run cannot answer, and each new login would ask again. Run the fetch by hand with ` +
            `\`--force\` while at hand: it waits for you to confirm, and the latch clears once that login succeeds.`,
        );
      }
      const modified = readModifiedAt(keychainService, account);
      if (credentialReplacedSince(latch, modified)) {
        clear(`the Keychain item was updated at ${modified.toISOString()}, after the rejection of ${latch.at}`);
        return;
      }
      if (force) {
        log(`--force: logging in despite the credentials rejection of ${latch.at}`);
        return;
      }
      throw new Error(
        `Not logging in: ${spec.site} rejected the ${spec.credentials} on ${latch.at} («${latch.message}»), and the ` +
          `Keychain item has not changed since. Presenting a wrong clave every night risks ${spec.site} blocking it. ` +
          `Log in by hand to confirm the current clave, store it with ` +
          `\`security add-generic-password -U -s ${keychainService} -a "${account}" -w\` and the latch clears itself ` +
          `on the next run; \`${spec.byHand ?? "--force"}\` tries once regardless.`,
      );
    },
  };
}
