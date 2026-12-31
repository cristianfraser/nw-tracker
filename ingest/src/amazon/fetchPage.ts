/**
 * Amazon's track page through a signed-in Chrome (docs/deliveries-plan.md D4 step 3). The page's
 * link asks for a fresh sign-in whatever session there is, so the run signs in when the page sends
 * it to the sign-in form: the e-mail and the password from Keychain `nw-tracker-amazon` (the account
 * is the e-mail), then the page itself. A code, a «confirm it is you» step or a bot check is never
 * answered: the run stops, with a screenshot in `cfraser/scraper-diagnostics/`, and a person signs
 * in. The sign-in form's ids (`ap_email`, `continue`, `ap_password`, `signInSubmit`) are Amazon's
 * long-standing ones and are checked on the first supervised run.
 */
import path from "node:path";
import type { Page } from "playwright-core";
import { firstPage, launchBrowser } from "../browser.js";
import { keychainAccountOf, readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { saveClaveUnicaDiagnostics } from "../claveUnica/login.js";
import { ClassifiedStepError } from "../stepFailure.js";

const AMAZON_KEYCHAIN_SERVICE = "nw-tracker-amazon";

const trackUrl = (orderRef: string) => `https://www.amazon.com/progress-tracker/package?orderId=${encodeURIComponent(orderRef)}&packageIndex=0`;
const PAGE_STATE = 'script[data-a-state*="page-state"]';
const CHALLENGE = /\/ap\/(?:cvf|mfa|challenge|forgotpassword)|captcha/i;
const WAIT_MS = 45_000;

function profileDir(): string {
  return ensureDir(path.join(resolveCfraserDir(), ".amazon-browser-profile"));
}

async function stop(page: Page, what: string, failure: ConstructorParameters<typeof ClassifiedStepError>[0]): Promise<never> {
  const evidence = await saveClaveUnicaDiagnostics(page, "amazon-login");
  throw new ClassifiedStepError(failure, `Amazon sign-in: ${what} (${evidence})`);
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  const emailField = page.locator("#ap_email, input[name=email]").first();
  if (await emailField.isVisible().catch(() => false)) {
    await emailField.fill(email);
    await page.locator("#continue, input#continue, span#continue input").first().click();
  }
  const passwordField = page.locator("#ap_password").first();
  await passwordField.waitFor({ state: "visible", timeout: WAIT_MS });
  await passwordField.fill(password);
  log("Amazon sign-in: e-mail and password filled — signing in");
  await page.locator("#signInSubmit").first().click();
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const url = page.url();
    if (CHALLENGE.test(url)) await stop(page, "Amazon asks for a code, a confirmation or a bot check", { class: "needs_owner", kind: "login_challenge" });
    const error = await page.locator("#auth-error-message-box").first().innerText({ timeout: 500 }).catch(() => "");
    if (error.trim() !== "") await stop(page, `Amazon refused the sign-in («${error.trim().split("\n")[0]}»)`, { class: "needs_owner", kind: "credentials_rejected" });
    if (!/\/ap\//.test(url)) return;
  }
  await stop(page, `not signed in ${WAIT_MS / 1000} s after the click`, { class: "transient", kind: "timeout" });
}

/** The track page's HTML for each order, in one browser session (one sign-in at most). */
export async function fetchAmazonTrackPages(orderRefs: readonly string[], opts: { background: boolean }): Promise<Map<string, string>> {
  const account = keychainAccountOf(AMAZON_KEYCHAIN_SERVICE);
  if (account == null) throw new ClassifiedStepError({ class: "needs_owner", kind: "not_set_up" }, `no Keychain item «${AMAZON_KEYCHAIN_SERVICE}»: add it with security add-generic-password -s ${AMAZON_KEYCHAIN_SERVICE} -a <amazon e-mail> -w`);
  const password = readKeychainSecret(AMAZON_KEYCHAIN_SERVICE, account);
  const context = await launchBrowser({ profileDir: profileDir(), headless: false, background: opts.background });
  const pages = new Map<string, string>();
  try {
    const page = await firstPage(context);
    for (const order of orderRefs) {
      await page.goto(trackUrl(order), { waitUntil: "domcontentloaded" });
      if (/\/ap\/|signin/i.test(page.url())) {
        await signIn(page, account, password);
        // The sign-in returns to the page asked for.
        if (!/progress-tracker/.test(page.url())) await page.goto(trackUrl(order), { waitUntil: "domcontentloaded" });
      }
      await page.locator(PAGE_STATE).first().waitFor({ state: "attached", timeout: WAIT_MS });
      pages.set(order, await page.content());
    }
  } finally {
    await context.close();
  }
  return pages;
}
