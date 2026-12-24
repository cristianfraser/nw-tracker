/**
 * The real halves of the Fintual sign-in (`session.ts`): the page in the installed Chrome, the probe
 * against `/gql/`, the code mail, and the Keychain on both ends (password in, cookie out).
 *
 * ONE supervised run has reached Fintual: the form was found and sent, and a code step was seen.
 * No run has finished a sign-in, so the probe (`probeFintualSession`), which now decides everything,
 * is untried, as is every address, selector and mail pattern in `UNVERIFIED` beyond that: correct
 * them here from what a run at the machine's screen shows
 * (`npm run fetch:fintual-session -w nw-tracker-ingest`). Where a guess is wrong the person can
 * finish the step by hand in the window and the cookie is still collected.
 */
import type { Page } from "playwright-core";
import { firstPage, launchBrowser } from "../browser.js";
import { waitForMailedCode } from "../email/codeMail.js";
import { keychainStore, readKeychainSecret, type KeychainStore } from "../keychain.js";
import { log } from "../log.js";
import { resolveFintualProfileDir } from "../paths.js";
import { fintualGql } from "./gql.js";
import {
  FINTUAL_COOKIE_NAME,
  FINTUAL_KEYCHAIN_SERVICE,
  FINTUAL_SESSION_KEYCHAIN,
  signInToFintual,
  type FintualPageState,
  type FintualSignInPage,
  type FintualSignInResult,
} from "./session.js";

/** UNVERIFIED, each one: see the header. */
const UNVERIFIED = {
  /** The sign-in address; a signed-in browser is expected to be sent on to the app from it. */
  signInUrl: "https://fintual.cl/f/sign-in/",
  /** A path that is still the sign-in, whatever it shows. */
  signInPath: /sign-in|sign_in|login/i,
  email: 'input[type="email"], input[name="email"], input[autocomplete="username"]',
  password: 'input[type="password"]',
  submit: 'button[type="submit"]',
  /** Whether Fintual asks for a code at all is not known. */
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
    const submit = page.locator(UNVERIFIED.submit).first();
    if (await submit.isVisible()) await submit.click();
    else await page.keyboard.press("Enter");
  };
  return {
    async open() {
      await page.goto(UNVERIFIED.signInUrl, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS });
    },
    async state(): Promise<FintualPageState> {
      if (await visible(page, UNVERIFIED.password)) return "form";
      if (await visible(page, UNVERIFIED.code)) return "code";
      const url = new URL(page.url());
      return url.hostname.endsWith("fintual.cl") && !UNVERIFIED.signInPath.test(url.pathname) ? "app" : "unknown";
    },
    async submitCredentials(email, password) {
      const emailInput = page.locator(UNVERIFIED.email).first();
      // A form that asks only the password (the browser remembers the account) has no e-mail field to fill.
      if ((await emailInput.isVisible()) && (await emailInput.isEditable())) {
        await emailInput.fill(email);
        const landed = (await emailInput.inputValue()).trim();
        if (landed.toLowerCase() !== email.toLowerCase()) throw new Error(`Fintual sign-in: the e-mail field holds "${landed}" after typing, expected "${email}"`);
      }
      const passInput = page.locator(UNVERIFIED.password).first();
      await passInput.fill(password);
      // Never compare or log the value itself: its length proves the field took it.
      const length = (await passInput.inputValue()).length;
      if (length !== password.length) throw new Error(`Fintual sign-in: the password field holds ${length} characters, expected ${password.length}`);
      await send();
    },
    async submitCode(code) {
      await page.locator(UNVERIFIED.code).first().fill(code);
      await send();
    },
    async sessionCookie() {
      const cookies = await page.context().cookies("https://fintual.cl");
      return cookies.find((c) => c.name === FINTUAL_COOKIE_NAME)?.value ?? null;
    },
  };
}

const PROBE_TIMEOUT_MS = 30_000;

/**
 * A request only a signed-in session gets an answer to. UNVERIFIED: that a visitor's cookie is
 * answered with an HTTP or GraphQL error, or a null wallet, and not with a wallet.
 */
async function probeFintualSession(cookieValue: string): Promise<boolean> {
  const operation = "NwTrackerSessionProbe";
  try {
    const data = (await fintualGql(operation, `query ${operation} { stocksWallet { id } trxClCashBalance { amountClp } }`, {}, {
      cookie: `${FINTUAL_COOKIE_NAME}=${cookieValue}`,
      referer: "https://fintual.cl/f/",
      timeoutMs: PROBE_TIMEOUT_MS,
    })) as { stocksWallet?: unknown; trxClCashBalance?: unknown } | null;
    return data != null && (data.stocksWallet != null || data.trxClCashBalance != null);
  } catch (err) {
    log(`Fintual session probe: not signed in yet (${err instanceof Error ? err.message.slice(0, 120) : String(err)})`);
    return false;
  }
}

/** The one-time code from the mail, for a run with nobody there to type it. */
function mailedFintualCode(requestedAt: Date): Promise<string> {
  return waitForMailedCode({
    label: "Fintual",
    sender: UNVERIFIED.codeMailSender,
    subject: UNVERIFIED.codeMailSubject,
    extractCode: (text) => UNVERIFIED.codeInMail.exec(text)?.[1] ?? null,
    validityMs: UNVERIFIED.codeValidityMs,
    requestedAt,
  });
}

/**
 * Sign in as `email` with the password the Keychain holds and keep the session cookie there.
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
    (opts.keychain ?? keychainStore()).store(FINTUAL_SESSION_KEYCHAIN.service, FINTUAL_SESSION_KEYCHAIN.account, result.cookie);
    return { passwordSent: result.passwordSent };
  } finally {
    await context.close();
  }
}
