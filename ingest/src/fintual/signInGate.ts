/**
 * When Fintual may be signed in to. Each try sends the password and makes Fintual mail a code, and
 * three steps of a poll may find the session ended at once, each in its own process, over one Chrome
 * profile. So every sign-in passes here, and one nobody asked for is bounded:
 *
 * - one at a time: another process's is waited for, and the session it kept is used;
 * - at most one in {@link MIN_GAP_MS}, whatever came of the last such one, counted when it starts;
 * - none after {@link MAX_FAILURES} such failures in a row, until one by hand signs in or the stored password changes;
 * - none after a refused password (`fintualLoginLatch`), until the stored password changes or one by hand signs in.
 *
 * A sign-in stopped before the password was sent is none, and leaves the state as it was.
 * A person at a terminal (`attended`) is stopped by none of these but the first, and their sign-in is no
 * try of the tracker's: it starts no gap and counts no failure, so a session they saved that ends early is
 * signed in to again at once. One that works ends a run of failures and a refused password.
 * The state is `cfraser/.fintual-sign-in.json`; it holds failure messages, never a code or a password.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ingestStepFailureClassSchema } from "nw-tracker-contracts";
import { FINTUAL_SESSION_COMMAND } from "nw-tracker-contracts/fintualSession";
import { processAlive, withFileLockSync } from "../fileLock.js";
import { readKeychainItemModifiedAt } from "../keychain.js";
import { log } from "../log.js";
import { loginLatch } from "../loginLatch.js";
import { resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { readJsonStateFile } from "../stateFile.js";
import { ClassifiedStepError, stepFailureClassOf } from "../stepFailure.js";
import { FINTUAL_KEYCHAIN_SERVICE, FintualSignInError } from "./session.js";

const HOUR = 3_600_000;
export const MIN_GAP_MS = 12 * HOUR;
export const MAX_FAILURES = 3;
/** A sign-in kept this recently is the one a step that found the old session ended should use. */
const JUST_SIGNED_IN_MS = 5 * 60_000;
/** The step's own time limit, longer than any sign-in takes: a try older than this whose process id lives is another program's. */
const RUNNING_MS = 15 * 60_000;
const WAIT_FOR_OTHER_MS = 2_000;

export const fintualLoginLatch = loginLatch({
  fileName: ".fintual-login-rejected.json",
  site: "Fintual",
  credentials: "e-mail/password",
  byHand: FINTUAL_SESSION_COMMAND,
});

const stateSchema = z
  .object({
    /** The last try nobody asked for; a file from before 2026-12-26 may hold a person's here. */
    last_try_at: z.iso.datetime().nullable(),
    signed_in_at: z.iso.datetime().nullable(),
    /** Tries nobody asked for since the last sign-in that worked, the running one included: a process that dies has failed. */
    failures: z.number().int().nonnegative(),
    last_failure: z.object({ message: z.string(), failure_class: ingestStepFailureClassSchema.nullable() }).strict().nullable(),
    /** The process signing in now. */
    running_pid: z.number().int().positive().nullable(),
    /**
     * When it began, on file only while it runs, so that code from before 2026-12-26, which refuses a key
     * it does not know, still reads the file at rest; it also refuses a null `last_try_at`, and then the
     * file has to be deleted. A running try of that code has only `last_try_at`.
     */
    running_since: z.iso.datetime().optional(),
  })
  .strict();
type State = z.infer<typeof stateSchema>;

const stateFile = (): string => path.join(resolveCfraserDir(), ".fintual-sign-in.json");

function readState(): State | null {
  const raw = readJsonStateFile(stateFile());
  if (raw === null) return null;
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${stateFile()} is not the state of the Fintual sign-in: fix or delete it (${parsed.error.message.slice(0, 200)})`);
  return parsed.data;
}

/** The state with no sign-in running. */
function atRest(state: State): State {
  const { running_since: _began, ...rest } = state;
  return { ...rest, running_pid: null };
}

const writeState = (state: State): void => writeFileAtomic(stateFile(), `${JSON.stringify(state, null, 2)}\n`);

export type SignInGateDeps = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  passwordModifiedAt: (service: string, account: string) => Date | null;
  processAlive: (pid: number) => boolean;
};

const realDeps: SignInGateDeps = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  passwordModifiedAt: readKeychainItemModifiedAt,
  processAlive,
};

/** Throw where a sign-in nobody asked for may not be made now. */
function assertMayTry(state: State, modified: Date | null, deps: SignInGateDeps): void {
  if (state.last_try_at === null) return;
  const tried = Date.parse(state.last_try_at);
  // A password stored since is a new start.
  if (modified !== null && modified.getTime() > tried) return;
  const why = state.last_failure === null ? "" : ` («${state.last_failure.message}»)`;
  const failureClass = state.last_failure?.failure_class ?? null;
  if (state.failures >= MAX_FAILURES) {
    throw new ClassifiedStepError(
      failureClass?.class === "needs_owner" ? failureClass : { class: "needs_owner", kind: "login_challenge" },
      `Fintual needs a sign-in by hand: the tracker's last ${state.failures} tries failed, the last at ${state.last_try_at}${why}, and it makes no more by itself. Run \`${FINTUAL_SESSION_COMMAND}\`.`
    );
  }
  if (deps.now().getTime() - tried < MIN_GAP_MS) {
    // With no failure on file the tracker's try worked, or a person has signed in since it.
    const came = state.failures > 0 ? `failed${why}` : "was followed by a session that has ended already";
    throw new ClassifiedStepError(
      failureClass ?? { class: "transient", kind: "min_gap" },
      `Not signing in to Fintual again yet: the tracker's last try, at ${state.last_try_at}, ${came}. It tries once in ${MIN_GAP_MS / HOUR} h by itself; to sign in now run \`${FINTUAL_SESSION_COMMAND}\`.`
    );
  }
}

/**
 * Record that this process signs in now, before it does (`before` is the state until then); `busy` while
 * another one does, `signed_in` when one just has. `passwordModified` is asked before the lock, which is
 * held for milliseconds only: a slow Keychain would let another process take it over.
 */
function claim(attended: boolean, passwordModified: Date | null, deps: SignInGateDeps): { go: true; before: State | null } | "busy" | "signed_in" {
  const state = readState();
  const now = deps.now();
  if (state !== null) {
    const began = state.running_since ?? state.last_try_at;
    if (state.running_pid !== null && began !== null && now.getTime() - Date.parse(began) < RUNNING_MS && deps.processAlive(state.running_pid)) return "busy";
    if (!attended) {
      if (state.signed_in_at !== null && now.getTime() - Date.parse(state.signed_in_at) < JUST_SIGNED_IN_MS) return "signed_in";
      assertMayTry(state, passwordModified, deps);
    }
  }
  const startedAt = now.toISOString();
  const failures = state?.failures ?? 0;
  writeState({
    last_try_at: attended ? (state?.last_try_at ?? null) : startedAt,
    signed_in_at: state?.signed_in_at ?? null,
    failures: attended ? failures : failures + 1,
    last_failure: state?.last_failure ?? null,
    running_pid: process.pid,
    running_since: startedAt,
  });
  return { go: true, before: state };
}

/** Run `signIn` when the rules above let it; `passwordSent` is false too when another process has just signed in. */
export async function gatedFintualSignIn(
  opts: { email: string; attended: boolean },
  signIn: () => Promise<{ passwordSent: boolean }>,
  deps: SignInGateDeps = realDeps
): Promise<{ passwordSent: boolean }> {
  try {
    fintualLoginLatch.assertNotLatched(FINTUAL_KEYCHAIN_SERVICE, opts.email, opts.attended, deps.passwordModifiedAt);
  } catch (err) {
    throw new ClassifiedStepError({ class: "needs_owner", kind: "credentials_rejected" }, err instanceof Error ? err.message : String(err), { cause: err });
  }
  let before: State | null;
  for (let waited = false; ; waited = true) {
    const passwordModified = deps.passwordModifiedAt(FINTUAL_KEYCHAIN_SERVICE, opts.email);
    const claimed = withFileLockSync(stateFile(), () => claim(opts.attended, passwordModified, deps));
    if (claimed === "signed_in") return { passwordSent: false };
    if (claimed !== "busy") {
      before = claimed.before;
      break;
    }
    if (!waited) log("Fintual: another command is signing in: waiting for it");
    await deps.sleep(WAIT_FOR_OTHER_MS);
  }
  const finish = (change: (state: State) => State): void =>
    withFileLockSync(stateFile(), () => {
      const state = readState();
      if (state === null) throw new Error(`${stateFile()} is gone in the middle of a sign-in`);
      writeState(atRest(change(state)));
    });
  try {
    const result = await signIn();
    finish((state) => ({ ...state, signed_in_at: deps.now().toISOString(), failures: 0, last_failure: null }));
    fintualLoginLatch.clear("Fintual signed in");
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof FintualSignInError && err.nothingSent) {
      withFileLockSync(stateFile(), () => (before === null ? fs.rmSync(stateFile(), { force: true }) : writeState(atRest(before))));
      throw err;
    }
    // First: whatever happens next, a refused password is not sent again.
    if (err instanceof FintualSignInError && err.reason === "password_refused") fintualLoginLatch.recordCredentialsRejected(message);
    finish((state) => (opts.attended ? state : { ...state, last_failure: { message: message.slice(0, 400), failure_class: stepFailureClassOf(err) } }));
    throw err;
  }
}
