import type { IngestStepFailureClass } from "nw-tracker-contracts";
import { FINTUAL_ACCESS_COOKIE } from "nw-tracker-contracts/fintualSession";
import { ClassifiedStepError } from "../stepFailure.js";

/**
 * Signing in to Fintual's website for its session, which every `/gql/` read needs and which no API
 * hands out (the one that gave a token, `POST /api/access_tokens`, answers 404 «No route matches» on 2026-12-24).
 *
 * `signInToFintual` is the whole decision, over a page it cannot see (`FintualSignInPage`) and a
 * probe. It follows the page, not a list of steps: a person at the window can do any of them (the
 * code, a captcha, a form laid out differently), so each look acts on what is there now, and a
 * browser that is or becomes signed in ends it, the wait for a code given up. The code is read from
 * the mail (`codeMail.ts`) and never asked for: where it could not be read, no password is sent. It
 * sends the password ONCE (a few refused sign-ins may lock the account), types one code, and is done only
 * when a request made with the session's cookies is answered as signed in. A page of the signed-in
 * app with no such session is given `settleMs`, not the time a person needs: nobody can act on it.
 *
 * What the session's cookies are, how it is kept and how it is renewed: contracts `fintualSession.ts`.
 */

/** The Keychain item of the Fintual password: the account is the sign-in e-mail. */
export const FINTUAL_KEYCHAIN_SERVICE = "nw-tracker-fintual";

/** Stopped before the password was sent: no try of Fintual's. */
type FintualNothingSent = "mail_not_set_up" | "inbox_not_open";

/**
 * What stopped a sign-in: the code cannot be read on this installation (nothing was sent), the form
 * or the code was still asked for after it was sent, or no code was read.
 */
export type FintualSignInFailure = FintualNothingSent | "password_refused" | "code_not_read" | "code_refused";

const FAILURE_CLASS: Record<FintualSignInFailure, IngestStepFailureClass> = {
  mail_not_set_up: { class: "needs_owner", kind: "login_challenge" },
  inbox_not_open: { class: "needs_owner", kind: "login_challenge" },
  password_refused: { class: "needs_owner", kind: "credentials_rejected" },
  code_not_read: { class: "needs_owner", kind: "login_challenge" },
  code_refused: { class: "needs_owner", kind: "login_challenge" },
};

export class FintualSignInError extends ClassifiedStepError {
  constructor(
    readonly reason: FintualSignInFailure,
    message: string,
    options: { cause?: unknown; /** A later run may pass it by itself. */ passing?: boolean } = {}
  ) {
    super(options.passing ? { class: "transient", kind: "timeout" } : FAILURE_CLASS[reason], message, { cause: options.cause });
    this.name = "FintualSignInError";
  }

  get nothingSent(): boolean {
    return this.reason === "mail_not_set_up" || this.reason === "inbox_not_open";
  }
}

/**
 * What the sign-in page shows: its form, a field for a one-time code, a page of the signed-in app, or
 * something else (still loading, an interstitial).
 */
export type FintualPageState = "form" | "code" | "app" | "unknown";

export type FintualSignInPage = {
  /** Open the app where the browser may still be signed in (its page renews the session itself), else the sign-in address. */
  open(): Promise<void>;
  /** Open the sign-in address. */
  openSignIn(): Promise<void>;
  state(): Promise<FintualPageState>;
  /** Fill the form and send it. */
  submitCredentials(email: string, password: string): Promise<void>;
  /** Type the one-time code and send it. */
  submitCode(code: string): Promise<void>;
  /** The session as the browser holds it now (`fintualSessionFromCookies`), or null. */
  session(): Promise<string | null>;
  /** The names of the site's cookies the browser holds, for the log. */
  cookieNames(): Promise<string[]>;
};

export type FintualSignInDeps = {
  page: FintualSignInPage;
  /** Whether a request made with this session is answered as signed in. */
  probe(session: string): Promise<boolean>;
  /** Rejects where the one-time code could not be read here: asked before the password is sent. */
  assertCodeReadable(): Promise<void>;
  /** The one-time code mailed for a request made at `requestedAt`. `signal` aborts when it is not needed any more. */
  code(requestedAt: Date, signal: AbortSignal): Promise<string>;
  /** Somebody is at the window: a code that could not be read may still be typed there, so the wait goes on to its end. */
  attended: boolean;
  sleep(ms: number): Promise<void>;
  now(): Date;
  log(line: string): void;
  /** How long each wait may take: the one for the form, for the code, and after each of them. */
  timeoutMs?: number;
  /** How long a page of the app may show before a session is found. */
  settleMs?: number;
  pollMs?: number;
};

export type FintualSignInResult = {
  /** The session to keep (never logged). */
  session: string;
  /** False when the browser was still signed in and no password was sent. */
  passwordSent: boolean;
};

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_SETTLE_MS = 30_000;
const DEFAULT_POLL_MS = 1_500;
/** How often one session is asked about in the app: it changes when the site signs in or renews it. */
const PROBES_PER_SESSION = 3;

/** What is being waited for, by what the page shows and what was already sent. */
function waitingFor(state: FintualPageState, passwordSent: boolean, codeSent: boolean): { what: string; failure: FintualSignInFailure | null } {
  if (codeSent && (state === "code" || state === "form")) {
    return {
      what: "the sign-in to go on after the code: the page still asks after the code from the mail was typed once, so Fintual may have refused it (it is not typed again; a new try gets a new code)",
      failure: "code_refused",
    };
  }
  if (state === "form" && passwordSent) {
    return {
      what: "the sign-in form to go away: it is still shown after the password was sent once, so Fintual may have refused it (it is not sent again; check the password, and store the right one with npm run setup)",
      failure: "password_refused",
    };
  }
  return { what: "the sign-in form or the app: the page shows neither", failure: null };
}

export async function signInToFintual(creds: { email: string; password: string }, deps: FintualSignInDeps): Promise<FintualSignInResult> {
  const { page } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settleMs = deps.settleMs ?? DEFAULT_SETTLE_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineFromNow = (): number => deps.now().getTime() + timeoutMs;
  const timedOut = (what: string, failure: FintualSignInFailure | null): Error => {
    const message = `Fintual sign-in did not finish: waited ${Math.round(timeoutMs / 1000)} s for ${what}.`;
    return failure === null ? new Error(message) : new FintualSignInError(failure, message);
  };

  let asked = { session: "", times: 0 };
  /** The browser's session when a request with it is answered, else null. */
  const provenSession = async (state: FintualPageState): Promise<string | null> => {
    const session = await page.session();
    if (session === null) return null;
    if (session !== asked.session) asked = { session, times: 0 };
    // While the form or the code field shows, once: signing in changes it.
    if (asked.times >= (state === "form" || state === "code" ? 1 : PROBES_PER_SESSION)) return null;
    asked.times += 1;
    return (await deps.probe(session)) ? session : null;
  };
  /** Why a page of the app is not a session yet: the browser has none, or Fintual does not take it. */
  const unsettled = async (): Promise<string> => {
    if ((await page.session()) !== null) return "a request with the browser's session is not answered as signed in";
    return `no session cookie found: the browser holds ${(await page.cookieNames()).join(", ") || "no cookie of the site"}, not ${FINTUAL_ACCESS_COOKIE}`;
  };

  /** Fill and send; a failure after the page left that step is the person having done it first. */
  const send = async (what: string, step: FintualPageState, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if ((await page.state()) !== step) return deps.log(`Fintual: the page moved on while ${what}`);
      // The first line only: the browser driver's call log repeats what it was typing.
      throw new Error(`Fintual sign-in: ${what} failed: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
    }
  };

  /** A session proven while the code was waited for. */
  let found: string | null = null;

  /** Read the code and type it; false when the page moved on before there was one to type. */
  const enterCode = async (requestedAt: Date): Promise<boolean> => {
    deps.log("Fintual asks for a one-time code");
    const deadline = deadlineFromNow();
    const withdraw = new AbortController();
    const got: { answer?: { code: string } | { error: unknown } } = {};
    const settled = deps.code(requestedAt, withdraw.signal).then(
      (code) => void (got.answer = { code }),
      (error: unknown) => void (got.answer = { error })
    );
    let unread: { error: unknown } | null = null;
    for (;;) {
      await (unread === null ? Promise.race([settled, deps.sleep(pollMs)]) : deps.sleep(pollMs));
      if (got.answer !== undefined && unread === null) {
        if (!("error" in got.answer) || !deps.attended) break;
        unread = got.answer;
        deps.log(`${unread.error instanceof Error ? unread.error.message : String(unread.error)} The window stays open for now.`);
      }
      const state = await page.state();
      const session = await provenSession(state);
      if (session !== null) found = session;
      if (state === "app" || state === "form" || session !== null) {
        withdraw.abort();
        deps.log("Fintual: the page moved on in the window, the code is not needed here any more");
        return false;
      }
      if (deps.now().getTime() >= deadline) {
        withdraw.abort();
        if (unread !== null) throw unread.error;
        throw timedOut("the one-time code from the mail", "code_not_read");
      }
    }
    const answer = got.answer;
    if ("error" in answer) throw answer.error;
    if ((await page.state()) !== "code") return false;
    await send("typing the code", "code", () => page.submitCode(answer.code));
    return true;
  };

  await page.open();
  let passwordSent = false;
  let codeSent = false;
  let requestedAt = deps.now();
  let deadline = deadlineFromNow();
  let logged = "";
  /** Since when a page of the app shows without a session. */
  let appSince: number | null = null;
  let signInOpened = false;
  for (;;) {
    const state = await page.state();
    const session: string | null = found ?? (await provenSession(state));
    if (session !== null) {
      deps.log(passwordSent ? "Fintual: signed in" : "Fintual: the browser was already signed in");
      return { session, passwordSent };
    }
    appSince = state === "app" ? (appSince ?? deps.now().getTime()) : null;
    if (state === "form" && !passwordSent) {
      await deps.assertCodeReadable();
      deps.log("Fintual: sending the sign-in form");
      // Set first: a send that fails half-way is never tried again.
      passwordSent = true;
      // Before the send, which may outlast the mail: a code mailed meanwhile is this sign-in's.
      requestedAt = deps.now();
      await send("sending the sign-in form", "form", () => page.submitCredentials(creds.email, creds.password));
      deadline = deadlineFromNow();
    } else if (state === "code" && !codeSent) {
      codeSent = await enterCode(requestedAt);
      deadline = deadlineFromNow();
    } else if (appSince !== null) {
      const why = await unsettled();
      if (why !== logged) deps.log(`Fintual: the page is the signed-in app, but ${why}`);
      logged = why;
      if (deps.now().getTime() - appSince >= settleMs) {
        if (passwordSent || signInOpened) throw new Error(`Fintual sign-in: the page is the signed-in app, but after ${Math.round(settleMs / 1000)} s ${why}.`);
        // The browser was once signed in and is not any more: the form is asked for, once.
        signInOpened = true;
        appSince = null;
        await page.openSignIn();
        deadline = deadlineFromNow();
      }
    } else {
      const { what, failure } = waitingFor(state, passwordSent, codeSent);
      if (what !== logged) deps.log(`Fintual: waiting for ${what}`);
      logged = what;
      if (deps.now().getTime() >= deadline) throw timedOut(what, failure);
    }
    await deps.sleep(pollMs);
  }
}
