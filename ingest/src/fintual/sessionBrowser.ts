/**
 * The real halves of the Fintual sign-in (`session.ts`): the page in the installed Chrome, the probe
 * against `/gql/`, the code mail, and the Keychain on both ends (password in, session out).
 *
 * `SITE` is what the unattended run of 2026-12-24 found true: the form was filled and sent once, the
 * code read from its mail and typed, and the browser reached the signed-in home. Where the site
 * changes, the person can finish the step by hand in the window and the session is still collected.
 */
import type { Page } from "playwright-core";
import { FINTUAL_REFRESH_COOKIE, FINTUAL_SESSION_KEYCHAIN, fintualSessionFromCookies } from "nw-tracker-contracts/fintualSession";
import { firstPage, launchBrowser } from "../browser.js";
import { waitForMailedCode } from "../email/codeMail.js";
import { keychainStore, readKeychainSecret, type KeychainStore } from "../keychain.js";
import { log } from "../log.js";
import { resolveFintualProfileDir } from "../paths.js";
import { fintualGql } from "./gql.js";
import {
  FINTUAL_KEYCHAIN_SERVICE,
  signInToFintual,
  type FintualPageState,
  type FintualSignInPage,
  type FintualSignInResult,
} from "./session.js";

const SITE = {
  homeUrl: "https://fintual.cl/f/home/",
  signInUrl: "https://fintual.cl/f/sign-in/",
  /** A path that is still the sign-in, whatever it shows. */
  signInPath: /sign-in|sign_in|login/i,
  email: 'input[type="email"], input[name="email"], input[autocomplete="username"]',
  password: 'input[type="password"]',
  submit: 'button[type="submit"]',
  code: 'input[autocomplete="one-time-code"], input[name*="code" i], input[name*="otp" i]',
  /** The code mail, read only by a run with nobody at the terminal. */
  codeMailSender: "fintual",
  codeMailSubject: /c[oó]digo/i,
  codeInMail: /(?<!\d)(\d{6})(?!\d)/,
  codeValidityMs: 10 * 60_000,
} as const;

const visible = (page: Page, selector: string): Promise<boolean> => page.locator(selector).first().isVisible();

/** How long one field or click may take: a field that left the page hands control back to the sign-in's loop. */
const FIELD_TIMEOUT_MS = 5_000;
const OPEN_TIMEOUT_MS = 60_000;

function browserPage(page: Page): FintualSignInPage {
  page.setDefaultTimeout(FIELD_TIMEOUT_MS);
  const send = async (): Promise<void> => {
    const submit = page.locator(SITE.submit).first();
    if (await submit.isVisible()) await submit.click();
    else await page.keyboard.press("Enter");
  };
  const siteCookies = () => page.context().cookies("https://fintual.cl");
  const goTo = async (url: string): Promise<void> => {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS });
  };
  return {
    async open() {
      // The app's own page renews a session whose access token ran out, and sends an ended one to the sign-in.
      const renewable = (await siteCookies()).some((c) => c.name === FINTUAL_REFRESH_COOKIE);
      await goTo(renewable ? SITE.homeUrl : SITE.signInUrl);
    },
    openSignIn: () => goTo(SITE.signInUrl),
    async state(): Promise<FintualPageState> {
      if (await visible(page, SITE.password)) return "form";
      if (await visible(page, SITE.code)) return "code";
      const url = new URL(page.url());
      return url.hostname.endsWith("fintual.cl") && !SITE.signInPath.test(url.pathname) ? "app" : "unknown";
    },
    async submitCredentials(email, password) {
      const emailInput = page.locator(SITE.email).first();
      // A form that asks only the password (the browser remembers the account) has no e-mail field to fill.
      if ((await emailInput.isVisible()) && (await emailInput.isEditable())) {
        await emailInput.fill(email);
        const landed = (await emailInput.inputValue()).trim();
        if (landed.toLowerCase() !== email.toLowerCase()) throw new Error(`Fintual sign-in: the e-mail field holds "${landed}" after typing, expected "${email}"`);
      }
      const passInput = page.locator(SITE.password).first();
      await passInput.fill(password);
      // Never compare or log the value itself: its length proves the field took it.
      const length = (await passInput.inputValue()).length;
      if (length !== password.length) throw new Error(`Fintual sign-in: the password field holds ${length} characters, expected ${password.length}`);
      await send();
    },
    async submitCode(code) {
      await page.locator(SITE.code).first().fill(code);
      await send();
    },
    session: async () => fintualSessionFromCookies(await siteCookies()),
    cookieNames: async () => (await siteCookies()).map((c) => c.name).sort(),
  };
}

const PROBE_TIMEOUT_MS = 30_000;

/** Whether Fintual says who is signed in with this session: the question its own app asks to know (`me`, null for a visitor). */
async function probeFintualSession(session: string): Promise<boolean> {
  const operation = "NwTrackerSessionProbe";
  try {
    const data = (await fintualGql(operation, `query ${operation} { me { id } }`, {}, {
      session: { send: (request) => request(session) },
      referer: SITE.homeUrl,
      timeoutMs: PROBE_TIMEOUT_MS,
    })) as { me?: unknown } | null;
    if (data?.me != null) return true;
    log("Fintual session probe: answered as a visitor");
  } catch (err) {
    log(`Fintual session probe: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
  }
  return false;
}

/** The one-time code from the mail, for a run with nobody there to type it. */
function mailedFintualCode(requestedAt: Date): Promise<string> {
  return waitForMailedCode({
    label: "Fintual",
    sender: SITE.codeMailSender,
    subject: SITE.codeMailSubject,
    extractCode: (text) => SITE.codeInMail.exec(text)?.[1] ?? null,
    validityMs: SITE.codeValidityMs,
    requestedAt,
  });
}

/**
 * Sign in as `email` with the password the Keychain holds and keep the session there.
 * `askCode` is how a person at the terminal gives a one-time code (its signal withdraws the
 * question); without it the code mail is read.
 * The window is visible when someone is there, parked off-screen otherwise.
 */
export async function fintualSignInAndStore(opts: {
  email: string;
  askCode?: (signal: AbortSignal) => Promise<string>;
  keychain?: KeychainStore;
}): Promise<Pick<FintualSignInResult, "passwordSent">> {
  const password = readKeychainSecret(FINTUAL_KEYCHAIN_SERVICE, opts.email);
  const askCode = opts.askCode;
  const context = await launchBrowser({ profileDir: resolveFintualProfileDir(), headless: false, background: askCode === undefined });
  try {
    const result = await signInToFintual(
      { email: opts.email, password },
      {
        page: browserPage(await firstPage(context)),
        probe: probeFintualSession,
        // A mail wait that is no longer needed runs out on its own; the sign-in does not wait for it.
        code: askCode ? (_requestedAt, signal) => askCode(signal) : mailedFintualCode,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => new Date(),
        log,
      }
    );
    (opts.keychain ?? keychainStore()).store(FINTUAL_SESSION_KEYCHAIN.service, FINTUAL_SESSION_KEYCHAIN.account, result.session);
    return { passwordSent: result.passwordSent };
  } finally {
    await context.close();
  }
}
