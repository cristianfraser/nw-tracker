/**
 * Signing in to Fintual's website for its session cookie, which every `/gql/` read needs and which
 * no API hands out (`POST /api/access_tokens` gives a token the `/gql/` endpoint does not take).
 *
 * `signInToFintual` is the whole decision, over a page it cannot see (`FintualSignInPage`) and a
 * probe. It follows the page, not a list of steps: a person at the window can do any of them (the
 * code, a captcha, a form laid out differently), so each look acts on what is there now, and a
 * browser that is or becomes signed in ends it, a question for a code withdrawn. It sends the
 * password ONCE (a few refused sign-ins may lock the account), types one code, and is done only
 * when a request made with the cookie is answered as signed in: a visitor has a cookie too.
 *
 * The cookie is kept in the Keychain (`FINTUAL_SESSION_KEYCHAIN`), never in a file.
 */

/** The Keychain item of the Fintual password: the account is the sign-in e-mail. */
export const FINTUAL_KEYCHAIN_SERVICE = "nw-tracker-fintual";
/** The Keychain item the session cookie's value is kept in. The server reads the same one (`fintualCredentials.ts`). */
export const FINTUAL_SESSION_KEYCHAIN = { service: "nw-tracker-fintual-session", account: "cookie" } as const;
/** The session cookie's name, as the browser sends it (seen in the site's requests). */
export const FINTUAL_COOKIE_NAME = "_fintual_session_cookie";

/**
 * What the sign-in page shows: its form, a field for a one-time code, a page of the signed-in app, or
 * something else (still loading, an interstitial).
 */
export type FintualPageState = "form" | "code" | "app" | "unknown";

export type FintualSignInPage = {
  /** Open the sign-in address; a browser that is still signed in lands in the app. */
  open(): Promise<void>;
  state(): Promise<FintualPageState>;
  /** Fill the form and send it. */
  submitCredentials(email: string, password: string): Promise<void>;
  /** Type the one-time code and send it. */
  submitCode(code: string): Promise<void>;
  /** The session cookie's value as the browser holds it now, or null. */
  sessionCookie(): Promise<string | null>;
};

export type FintualSignInDeps = {
  page: FintualSignInPage;
  /** Whether a request made with this cookie value is answered as signed in. */
  probe(cookieValue: string): Promise<boolean>;
  /**
   * The one-time code for a request made at `requestedAt`: typed by the person, or read from the
   * mail. `signal` aborts when the code is not needed any more.
   */
  code(requestedAt: Date, signal: AbortSignal): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  log(line: string): void;
  /** How long each wait may take: the one for the form, for the code, and after each of them. */
  timeoutMs?: number;
  pollMs?: number;
};

export type FintualSignInResult = {
  /** The cookie's value (never logged). */
  cookie: string;
  /** False when the browser was still signed in and no password was sent. */
  passwordSent: boolean;
};

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 1_500;

/** What is being waited for, by what the page shows and what was already sent. */
function waitingFor(state: FintualPageState, passwordSent: boolean, codeSent: boolean): string {
  if (state === "form" && passwordSent) return "the sign-in form to go away: it is still shown after the password was sent once, so Fintual may have refused it (it is not sent again)";
  if (state === "code" && codeSent) return "the code field to go away: it is still shown after the code was typed once, so Fintual may have refused it";
  if (state === "app") return "a signed-in session: the page left the sign-in, but a request with its cookie is not answered as signed in";
  return "the sign-in form or the app: the page shows neither";
}

export async function signInToFintual(creds: { email: string; password: string }, deps: FintualSignInDeps): Promise<FintualSignInResult> {
  const { page } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineFromNow = (): number => deps.now().getTime() + timeoutMs;
  const timedOut = (what: string): Error => new Error(`Fintual sign-in did not finish: waited ${Math.round(timeoutMs / 1000)} s for ${what}.`);

  let asked: string | null = null;
  let answered: string | null = null;
  /** The session cookie when a request with it is answered, else null. */
  const session = async (state: FintualPageState): Promise<string | null> => {
    const cookie = await page.sessionCookie();
    if (cookie === null || cookie === answered) return cookie;
    // While the form or the code field shows, a cookie is asked about once: signing in changes it.
    if ((state === "form" || state === "code") && cookie === asked) return null;
    asked = cookie;
    if (!(await deps.probe(cookie))) return null;
    answered = cookie;
    return cookie;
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

  /** Ask for the code and type it; false when the page moved on before there was one to type. */
  const enterCode = async (requestedAt: Date): Promise<boolean> => {
    deps.log("Fintual asks for a one-time code");
    const deadline = deadlineFromNow();
    const withdraw = new AbortController();
    const got: { answer?: { code: string } | { error: unknown } } = {};
    const settled = deps.code(requestedAt, withdraw.signal).then(
      (code) => void (got.answer = { code }),
      (error: unknown) => void (got.answer = { error })
    );
    while (got.answer === undefined) {
      await Promise.race([settled, deps.sleep(pollMs)]);
      if (got.answer !== undefined) break;
      const state = await page.state();
      if (state === "app" || state === "form" || (await session(state)) !== null) {
        withdraw.abort();
        deps.log("Fintual: the page moved on in the window, the code is not needed here any more");
        return false;
      }
      if (deps.now().getTime() >= deadline) {
        withdraw.abort();
        throw timedOut("the one-time code, typed here or in the Chrome window");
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
  for (;;) {
    const state = await page.state();
    const cookie = await session(state);
    if (cookie !== null) {
      deps.log(passwordSent ? "Fintual: signed in" : "Fintual: the browser was already signed in");
      return { cookie, passwordSent };
    }
    if (state === "form" && !passwordSent) {
      deps.log("Fintual: sending the sign-in form");
      // Set first: a send that fails half-way is never tried again.
      passwordSent = true;
      await send("sending the sign-in form", "form", () => page.submitCredentials(creds.email, creds.password));
      requestedAt = deps.now();
      deadline = deadlineFromNow();
    } else if (state === "code" && !codeSent) {
      codeSent = await enterCode(requestedAt);
      deadline = deadlineFromNow();
    } else {
      const what = waitingFor(state, passwordSent, codeSent);
      if (what !== logged) deps.log(`Fintual: waiting for ${what}`);
      logged = what;
      if (deps.now().getTime() >= deadline) throw timedOut(what);
    }
    await deps.sleep(pollMs);
  }
}
