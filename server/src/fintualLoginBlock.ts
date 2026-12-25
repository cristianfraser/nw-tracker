/**
 * The block on the server's Fintual sign-in (`POST /api/access_tokens`, `fintualApiLib.ts`): a refused
 * e-mail or password is not sent again until the stored one changes, because the sync asks every 15
 * minutes (or less) and a run of wrong passwords can lock the account. The rule is the one of
 * ingest's bank logins (contracts `formats/loginLatch.ts`).
 *
 * The block is a file beside the saved session (`syncFilesDir`), written even by a dry run: the
 * password was refused all the same. It ends when the stored credential is newer than the refusal
 * (`fintualCredentialChangedAt`), or when a person deletes the file. A saved token that still works
 * needs no password and is used meanwhile.
 *
 * What a person sees is the condition {@link FINTUAL_LOGIN_CONDITION_KEY}, raised by the refusal only
 * (not again by each blocked sync) and resolved by the next sync that has a session and no block.
 * While it is open the same failures raise no `sync:fintual` (`syncSourceFailures.ts`).
 */
import fs from "node:fs";
import path from "node:path";
import { credentialReplacedSince, loginLatchText, parseLoginLatch, type LoginLatchRecord } from "nw-tracker-contracts/formats/loginLatch";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { syncFilesDir } from "./syncFilesDir.js";

export const FINTUAL_LOGIN_CONDITION_KEY = "fintual-login";
const FINTUAL_LOGIN_TITLE = "Fintual sign-in refused";

/** Fintual refused the e-mail or password: the sign-in is blocked from here on. */
export class FintualLoginRefusedError extends Error {
  override name = "FintualLoginRefusedError";
}

export function fintualLoginBlockPath(): string {
  return path.join(syncFilesDir(), ".fintual-login-rejected.json");
}

function readBlock(): LoginLatchRecord | null {
  const file = fintualLoginBlockPath();
  return fs.existsSync(file) ? parseLoginLatch(fs.readFileSync(file, "utf8"), file) : null;
}

export function blockFintualLogin(message: string): void {
  const file = fintualLoginBlockPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, loginLatchText({ at: new Date().toISOString(), message, kind: "credentials" }), "utf8");
}

export function clearFintualLoginBlock(): void {
  fs.rmSync(fintualLoginBlockPath(), { force: true });
}

const whatToDo = (): string =>
  `Sign in at fintual.cl by hand to confirm the e-mail and password, then store them again with npm run setup (its Fintual step), ` +
  `or correct FINTUAL_EMAIL and FINTUAL_PASSWORD in the repo-root .env and restart the server, where the sign-in is kept there. ` +
  `If they are right, delete ${fintualLoginBlockPath()}: the next sync tries them once more.`;

/** Throws while the sign-in is blocked; ends the block when the credential (`changedAt`, asked only then) is newer than the refusal. */
export function assertFintualLoginNotBlocked(changedAt: () => Date | null): void {
  const block = readBlock();
  if (block === null) return;
  if (credentialReplacedSince(block, changedAt())) {
    clearFintualLoginBlock();
    console.log(`sync: Fintual — the stored sign-in changed after the refusal of ${block.at}; trying it.`);
    return;
  }
  throw new Error(`not signing in: Fintual refused the stored e-mail or password on ${block.at} (${block.message}), and it has not changed since. ${whatToDo()}`);
}

/** The condition after one sync's sign-in: raised by a refusal, resolved by a session with no block standing. */
export function settleFintualLoginCondition(outcome: { error: unknown } | "signed_in", dryRun: boolean): void {
  if (outcome === "signed_in") {
    if (readBlock() === null) resolveAppMessages(FINTUAL_LOGIN_CONDITION_KEY, dryRun);
  } else if (outcome.error instanceof FintualLoginRefusedError) {
    raiseConditionOnce(
      FINTUAL_LOGIN_CONDITION_KEY,
      FINTUAL_LOGIN_TITLE,
      `Fintual refused the stored e-mail or password, so the server has stopped sending it: repeating a wrong password can lock the account. ` +
        `The goals are not read meanwhile. ${whatToDo()}`,
      // The global sync scheduler is no queue job.
      { jobId: null, dryRun }
    );
  }
}
