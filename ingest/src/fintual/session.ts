/**
 * Signing in to Fintual's website for its session cookie, which every `/gql/` read needs and which
 * no API hands out (`POST /api/access_tokens` gives a token the `/gql/` endpoint does not take).
 *
 * `signInToFintual` is the whole decision, over a page it cannot see (`FintualSignInPage`) and a
 * probe: it sends the password ONCE, types a one-time code ONCE if the page asks for one, and is
 * done only when a request made with the cookie is answered as signed in. Whatever it does not
 * recognise it waits through, so a person at the window can finish a step it cannot (a captcha, a
 * form laid out differently) and the cookie is still collected. It never sends the password a
 * second time: a few refused sign-ins may lock the account.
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
  /** The one-time code for a request made at `requestedAt`: typed by the person, or read from the mail. */
  code(requestedAt: Date): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  log(line: string): void;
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

export async function signInToFintual(creds: { email: string; password: string }, deps: FintualSignInDeps): Promise<FintualSignInResult> {
  const { page } = deps;
  const deadline = deps.now().getTime() + (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  await page.open();
  let passwordSent = false;
  let codeSent = false;
  let requestedAt = deps.now();
  let state: FintualPageState = "unknown";
  for (;;) {
    state = await page.state();
    if (state === "form" && !passwordSent) {
      deps.log("Fintual: sending the sign-in form");
      await page.submitCredentials(creds.email, creds.password);
      passwordSent = true;
      requestedAt = deps.now();
    } else if (state === "code" && !codeSent) {
      deps.log("Fintual asks for a one-time code");
      await page.submitCode(await deps.code(requestedAt));
      codeSent = true;
    } else if (state === "app") {
      // The cookie exists before the sign-in too (the site gives one to a visitor), so only the probe says it is a session.
      const cookie = await page.sessionCookie();
      if (cookie !== null && (await deps.probe(cookie))) {
        deps.log(passwordSent ? "Fintual: signed in" : "Fintual: the browser was still signed in");
        return { cookie, passwordSent };
      }
    }
    if (deps.now().getTime() >= deadline) break;
    await deps.sleep(deps.pollMs ?? DEFAULT_POLL_MS);
  }
  const why =
    state === "form" && passwordSent
      ? "the sign-in form is still shown after the password was sent once: Fintual may have refused it (it is not sent again)"
      : state === "code" && codeSent
        ? "the code field is still shown after the code was typed once: Fintual may have refused it"
        : state === "form" || state === "code"
          ? `the page stayed on its ${state} step`
          : state === "app"
            ? "the page left the sign-in but a request with its cookie is not answered as signed in"
            : "the page shows neither the sign-in form nor the app";
  throw new Error(`Fintual sign-in did not finish within ${Math.round((deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s: ${why}.`);
}
