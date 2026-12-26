import fs from "node:fs";
import path from "node:path";
import type { IngestStepFailureClass } from "nw-tracker-contracts";
import type { FrameLocator, Locator, Page } from "playwright-core";
import { ENDPOINT, HOME_URL, SELECTOR, STC_LOGIN_URL, TEXT } from "./routes.js";
import type { Recorder } from "../capture.js";
import { countApiCalls } from "../wait.js";
import { log, logStep } from "../log.js";
import { gotoOnceMore } from "../navigation.js";
import { ClassifiedStepError } from "../stepFailure.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { bodyText } from "./stepSupport.js";
import { clearLoginLatch, recordCredentialsRejected, recordLoginChallenge } from "./loginLatch.js";
import { redactUrl, redactUrlsIn, urlForLog } from "../redactUrl.js";

/** How long the first click on the login button may wait before overlays are swept again. */
const OPEN_PANEL_FIRST_TRY_MS = 10_000;
/** How long the second click on the login button may wait, once overlays were swept again. */
const OPEN_PANEL_RETRY_MS = 15_000;
/**
 * How long the panel's form may stay unrendered (the frame's grey placeholders) before the homepage
 * is loaded again and the panel reopened, once: nothing has been typed yet, so a reload is safe.
 */
const LOGIN_FORM_STALL_MS = 30_000;
/** How long the login form has to render once the panel is open; restarts after a retried card. */
const LOGIN_FORM_TIMEOUT_MS = 45_000;
/** Pause between polls for the form, the private-app redirect and the connection-error card. */
const LOGIN_FORM_POLL_MS = 500;
/** How long the connection-error card has to leave the page after «Volver a intentar» is clicked. */
const CONNECTION_RETRY_SETTLE_MS = 10_000;
/** Upper bound on overlay sweeps — a dialog that re-opens itself must not loop the run. */
const MAX_OVERLAY_DISMISSALS = 3;
/** How long the private app has to take over the window after the login form is submitted. */
const LOGIN_REDIRECT_TIMEOUT_MS = 90_000;
/**
 * How long a person has to answer the bank's confirmation request (approve it in the bank's app, or
 * type its code in the window) before the login gives up.
 */
const CONFIRMATION_WAIT_MS = 180_000;
/**
 * How long a confirmation request must stand before a login with nobody there fails on it. The
 * wording is a guess, and the latch it leaves ends only by hand: text that passes by while a login
 * goes through (5-7 s) must not fail that login.
 */
const CONFIRMATION_SETTLE_MS = 15_000;
/** Pause between polls of the URL and of the rejection toast while that redirect is pending. */
const LOGIN_REDIRECT_POLL_MS = 500;
/** How much of the login frame's text the failure message quotes; the full text goes to the file. */
const LOGIN_FAILURE_EXCERPT_CHARS = 240;
/** How long the public homepage has to show its login button once its document is parsed. */
const OPEN_PANEL_VISIBLE_TIMEOUT_MS = 30_000;
/**
 * How long the private app's landing page has to make its product-summary call after the redirect.
 * It arrives 6–7 s after the form is submitted (run 268; the 02:57 capture of 2026-10-10 alike).
 */
const LANDING_WAIT_MS = 20_000;
/** How long the directly opened two-step login page has to show its fields before the homepage is tried. */
const DIRECT_LOGIN_TIMEOUT_MS = 20_000;
/** How long a two-step login page button has to take a click (it is disabled until its field is filled). */
const IDENTITY_BUTTON_TIMEOUT_MS = 10_000;
/** Pause between polls for the landing page's call. */
const LANDING_POLL_MS = 250;
/** Range of the pause after each key when the login types key by key (`SANTANDER_LOGIN_KEYSTROKES`). */
const KEY_PAUSE_MIN_MS = 70;
const KEY_PAUSE_MAX_MS = 180;

/**
 * How the login puts the RUT and clave into their fields: `fill` sets each value at once (no key
 * events); `keystrokes` presses each key with a human pause between them (`SANTANDER_LOGIN_KEYSTROKES`,
 * an experiment: a value that arrives with no key events is an automation tell, and the bank turns
 * some sessions away right after the clave is sent).
 */
export type FieldTyping = "fill" | "keystrokes";

/**
 * Put `text` into a cleared field. Key by key, a RUT is typed without its separators: the field
 * formats it as it goes, and the callers compare it without them (`normalizeRut`).
 */
async function enterText(field: Locator, text: string, typing: FieldTyping, kind: "rut" | "secret"): Promise<void> {
  if (typing === "fill") {
    await field.fill(text);
    return;
  }
  const keys = kind === "rut" ? text.replace(/[.\-\s]/g, "") : text;
  for (const key of keys) {
    // The RUT field's formatter can move the caret to the start while a slow page re-renders, so
    // every later key lands in front of the first («23.456.78K-1» for «12.345.678-K»): each key
    // goes at the end.
    if (kind === "rut") await field.press("End");
    await field.pressSequentially(key);
    await field.page().waitForTimeout(KEY_PAUSE_MIN_MS + Math.random() * (KEY_PAUSE_MAX_MS - KEY_PAUSE_MIN_MS));
  }
}
/**
 * How long the window may sit on the private app's own login page after the two-step page's
 * «Ingresar» before the login is read as bounced. Successful logins reach a private route in 5–7 s;
 * the bounces of 2026-12-09/10 stayed there for good.
 */
const IDENTITY_BOUNCE_SETTLE_MS = 15_000;

/** Times a RUT is typed into a cleared field before its mismatch fails the login. */
const RUT_ENTRY_ATTEMPTS = 2;

/**
 * Clear the RUT field, type the RUT and leave it (the field reformats on blur); typed again once when
 * the field does not hold it. Returns what the field holds after the last attempt, for the caller to
 * compare (`normalizeRut`).
 */
async function enterRut(field: Locator, rut: string, typing: FieldTyping): Promise<string> {
  let landed = "";
  for (let attempt = 1; attempt <= RUT_ENTRY_ATTEMPTS; attempt++) {
    // Clear before typing: a browser-autofilled value left in place gets merged with the typed one by
    // the field's formatter, producing an invalid RUT and an unexplained login failure.
    await field.click();
    await field.clear();
    await enterText(field, rut, typing, "rut");
    await field.blur();
    landed = await field.inputValue();
    if (normalizeRut(landed) === normalizeRut(rut)) return landed;
    if (attempt < RUT_ENTRY_ATTEMPTS) logStep("the RUT field did not take the RUT: typing it again");
  }
  return landed;
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
}

/**
 * Close whatever sits over the homepage header before the login button is clicked: the fraud-warning
 * banner and any marketing modal (see `SELECTOR.closeModal`). Each dismissal is logged, so a run
 * that met a new overlay says so instead of just being slower.
 *
 * Modals go first: a modal's overlay covers the whole page, banner included, so a click on the
 * banner's close control while one is open waits out its timeout (2026-12-07, «Santander.cl está
 * evolucionando para ti», every login from 10:30 Chile on).
 */
async function dismissOverlays(page: Page): Promise<void> {
  await dismissModals(page);
  const notice = page.locator(SELECTOR.closeNotice).first();
  if ((await notice.count()) > 0 && (await notice.isVisible())) {
    await notice.click();
    log("dismissed the fraud-warning banner");
  }
}

async function dismissModals(page: Page): Promise<void> {
  for (let i = 0; i < MAX_OVERLAY_DISMISSALS; i++) {
    const close = page.locator(SELECTOR.closeModal).first();
    if ((await close.count()) === 0 || !(await close.isVisible())) return;
    const title = (await close.locator("xpath=ancestor::*[@role='dialog'][1]").innerText().catch(() => ""))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !/^cerrar/i.test(line))[0];
    await close.click();
    log(`dismissed a modal dialog${title ? ` («${title}»)` : ""}`);
    await page.waitForTimeout(300);
  }
}

/** Compare RUTs regardless of the field's on-blur formatting ("123456785" ≡ "12.345.678-5"). */
function normalizeRut(value: string): string {
  return value.replace(/[.\-\s]/g, "").toUpperCase();
}

export function isLoggedIn(page: Page): boolean {
  return isPrivateAppUrl(page.url());
}

/** The bank's two-step login page (`/stc/login` on the private-app host, first served 2026-12-08). */
export function isIdentityLoginUrl(url: string): boolean {
  try {
    return new URL(url).pathname.startsWith("/stc/login");
  } catch {
    return false;
  }
}

/** A private-app route, i.e. a logged-in session (pure twin of `isLoggedIn`). */
export function isPrivateAppUrl(url: string): boolean {
  return url.includes("#/private/");
}

/**
 * The private app's own login page (`…/Private_new/frame/#/public/login`), where the bank sends a
 * login it turns away without a toast — the panel's iframe form, never the two-step page.
 */
export function isPrivateAppLoginUrl(url: string): boolean {
  // Not the panel iframe's own `#/public/login-frame/…` document.
  return /#\/public\/login(?:[?/]|$)/.test(url);
}

/**
 * Whether the landing page has done what the steps need of it: the window is on a private route
 * AND the product summary (`cruceProductosOnline`) has been requested since `baselineCount` — the
 * cupo and deposit-balance readers take that call's latest instance, and it is the one call every
 * login makes. Pure, so the wait's decision is unit-tested.
 */
export function landingPageReady(args: { loggedIn: boolean; productSummaryCalls: number; baselineCount: number }): boolean {
  return args.loggedIn && args.productSummaryCalls > args.baselineCount;
}

/**
 * Wait for the private app's landing page after a redirect into it, bounded by `LANDING_WAIT_MS`.
 *
 * A `networkidle` settle (20 s) would run to its timeout every night: the SPA's
 * analytics traffic never goes idle. The product-summary call is the proof the landing page loaded;
 * when it does not come but the window is on a private route the session is still usable (the
 * readers of that call report its absence themselves), so the run continues and says so.
 */
async function waitForLandingPage(
  page: Page,
  frame: FrameLocator,
  recorder: Recorder,
  baselineCount: number,
  route: LoginRoute,
  confirmation: Confirmation,
): Promise<void> {
  const callsBefore = recorder.calls.length;
  let deadline = Date.now() + LANDING_WAIT_MS;
  const ready = () =>
    landingPageReady({
      loggedIn: isLoggedIn(page),
      productSummaryCalls: countApiCalls(recorder.calls, ENDPOINT.productSummary),
      baselineCount,
    });
  while (!ready() && Date.now() < deadline) {
    // The panel's redirect only proves the bank's host: it can lead to the two-step page, asking to confirm.
    if (route !== "saved_session" && isIdentityLoginUrl(page.url()) && (await confirmedByPerson(page, frame, page, confirmation))) {
      deadline = Date.now() + LANDING_WAIT_MS;
    }
    await page.waitForTimeout(LANDING_POLL_MS);
  }
  if (ready()) return;
  if (!isLoggedIn(page)) {
    // The private app bounced the session to its own login page (2026-10-31, twice): the redirect
    // happened, so neither the toast nor the timeout branch of `waitForLoginRedirect` saw it. The API
    // calls the app made meanwhile (endpoint and status only) say which one turned the session away.
    const calls = recorder.calls
      .slice(callsBefore)
      .map((call) => `${call.receivedAt} ${call.status} ${urlForLog(call.url)}`);
    const { base } = await saveLoginDiagnostics(page, frame, "the private app sent the session back to its login page", [
      "--- API calls since the redirect ---",
      ...(calls.length > 0 ? calls : ["(none)"]),
    ]);
    throw new LoginBouncedError(route, `Landed on ${redactUrl(page.url())} after submitting — expected a /private/ route. Evidence in ${base}.{png,txt}`);
  }
  log(`(landing page made no ${ENDPOINT.productSummary} call within ${LANDING_WAIT_MS / 1000}s — continuing, the session is on a private route)`);
}

/**
 * Which way a login went: the two-step page (`loginOnIdentityPage`), the homepage panel's iframe,
 * or a still-valid session of the saved profile (nothing typed).
 */
export type LoginRoute = "two_step" | "panel" | "saved_session";

/**
 * The private app sent a login back to its own login page (see `waitForLandingPage`,
 * `loginOnIdentityPage`). The caller retries it once in a fresh browser (`runSantander`'s
 * `openSession`).
 */
export class LoginBouncedError extends Error {
  override name = "LoginBouncedError";
  constructor(
    readonly route: LoginRoute,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The bank asked a person to confirm the login and nobody did (or the login ended otherwise after the
 * request). The clave was not refused, and it must not be sent again on account of this: no caller
 * retries it, in this browser or another.
 */
export class LoginChallengeError extends ClassifiedStepError {
  constructor(message: string, options?: { cause?: unknown }) {
    super({ class: "needs_owner", kind: "login_challenge" }, message, options);
    this.name = "LoginChallengeError";
  }
}

/** One login's confirmation request: whether a person is there to answer it, and whether the bank made it. */
type Confirmation = { readonly attended: boolean; asked: boolean };

/** The homepage showed no login button: nothing was typed, so another route may still be tried. */
class HomepageLoginUnavailableError extends Error {
  override name = "HomepageLoginUnavailableError";
}

function redirectedToPrivateApp(page: Page): boolean {
  return page.url().includes("mibanco.santander.cl");
}

/** The rejection toast's text when one is showing, else null. Looked for in the frame, then the page. */
async function loginRejectionText(page: Page, frame: FrameLocator): Promise<string | null> {
  for (const scope of [frame, page]) {
    const toast = scope.getByText(TEXT.loginRejected).first();
    // The frame is torn down when the redirect lands mid-poll; a locator error then means "no toast".
    const text = await toast
      .isVisible()
      .then((visible) => (visible ? toast.innerText({ timeout: 2_000 }) : null))
      .catch(() => null);
    if (text) return text.replace(/\s+/g, " ").trim();
  }
  return null;
}

/**
 * The connection-error card's heading when the login panel is showing one, else null. The card
 * replaces the iframe in the top-level page, so it is looked for there only.
 */
async function loginPanelConnectionErrorText(page: Page): Promise<string | null> {
  const card = page.getByText(TEXT.loginPanelConnectionError).first();
  const text = await card
    .isVisible()
    .then((visible) => (visible ? card.innerText({ timeout: 2_000 }) : null))
    .catch(() => null);
  return text ? text.replace(/\s+/g, " ").trim() : null;
}

/**
 * What a failed login leaves behind: a screenshot and the login frame's visible text, under
 * `cfraser/scraper-diagnostics/`. The nightly run is unattended and the window is parked off-screen,
 * so without this a failure is only ever «no redirect after 90s» — which is what 2026-09-12 and
 * 09-13 read, two nights in a row, with the toast check silent and nothing to say what the bank had
 * actually shown. Input values are not part of `innerText`, so the clave never reaches the file.
 */
async function saveLoginDiagnostics(
  page: Page,
  frame: FrameLocator,
  reason: string,
  extra: readonly string[] = [],
): Promise<{ base: string; frameText: string }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.join(ensureDir(path.join(resolveCfraserDir(), "scraper-diagnostics")), `santander-login-${stamp}`);
  const frameText = await bodyText(frame, "login frame");
  const title = await page.title().catch(() => "");
  // The rejection toast renders in the top-level page beside the iframe, so the page text is what
  // carries it — the frame alone read «RUT Clave Ingresar» on 2026-09-14 while the toast sat next to it.
  const pageText = await bodyText(page, "page");
  fs.writeFileSync(
    `${base}.txt`,
    [
      `reason: ${redactUrlsIn(reason)}`,
      `url: ${redactUrl(page.url())}`,
      `title: ${title}`,
      ...(extra.length > 0 ? ["", ...extra] : []),
      "",
      "--- login frame text ---",
      frameText,
      "",
      "--- page text ---",
      pageText,
      "",
    ].join("\n"),
  );
  await page.screenshot({ path: `${base}.png` }).catch((err: unknown) => {
    log(`(login screenshot failed: ${firstLine(err)})`);
  });
  return { base, frameText };
}

function excerpt(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > LOGIN_FAILURE_EXCERPT_CHARS ? `${collapsed.slice(0, LOGIN_FAILURE_EXCERPT_CHARS)}…` : collapsed;
}

/** Fails the login with the bank's words when its rejection toast is showing (latching a wrong clave). */
async function throwIfLoginRejected(page: Page, frame: FrameLocator): Promise<void> {
  const rejection = await loginRejectionText(page, frame);
  if (!rejection) return;
  const { base } = await saveLoginDiagnostics(page, frame, `rejected: ${rejection}`);
  const message = `The bank rejected the login: «${rejection}» — evidence in ${base}.{png,txt}`;
  if (TEXT.loginCredentialsRejected.test(rejection)) {
    recordCredentialsRejected(rejection);
    throw new ClassifiedStepError({ class: "needs_owner", kind: "credentials_rejected" }, message);
  }
  throw new Error(message);
}

/**
 * Whether the bank asked to confirm the login and a person did: false when `scope` shows no request
 * (or this login's was already answered), true once the window is on a private route.
 *
 * The request latches further logins off as soon as it is seen (`loginLatch.ts`, as a confirmation,
 * never as a refused clave), so a run killed while it waits leaves the latch too; the login that
 * goes through clears it. With nobody there the login fails once the request has stood for
 * `CONFIRMATION_SETTLE_MS`; one that leaves the page before is none. With someone there it waits
 * `CONFIRMATION_WAIT_MS` and looks only at where the window is: a mistyped code's «datos
 * incorrectos» is not a refused clave, and the person may still correct it.
 */
async function confirmedByPerson(page: Page, frame: FrameLocator, scope: Page | FrameLocator, confirmation: Confirmation): Promise<boolean> {
  if (confirmation.asked) return false;
  const request = scope.getByText(TEXT.identityChallenge).first();
  if (!(await request.isVisible().catch(() => false))) return false;
  const words = (await request.innerText({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, " ").trim();
  if (!confirmation.attended) {
    const settled = Date.now() + CONFIRMATION_SETTLE_MS;
    while (Date.now() < settled) {
      await page.waitForTimeout(LOGIN_REDIRECT_POLL_MS);
      if (!(await request.isVisible().catch(() => false))) return false;
    }
  }
  confirmation.asked = true;
  recordLoginChallenge(words, { announce: !confirmation.attended });
  const fail = async (reason: string, message: string): Promise<never> => {
    const { base } = await saveLoginDiagnostics(page, frame, `${reason}: ${words}`, ["--- visible controls ---", ...(await pageControls(page))]);
    throw new LoginChallengeError(`${message} (on ${redactUrl(page.url())}) — evidence in ${base}.{png,txt}`);
  };
  if (!confirmation.attended) {
    await fail(
      "asks for a confirmation",
      `The bank asks to confirm the login («${words}») after the clave — an unattended run cannot answer it. ` +
        `Run the fetch by hand with \`--force\` while at hand: it waits ${CONFIRMATION_WAIT_MS / 1000}s for you to confirm`,
    );
  }
  log(
    `WAITING FOR YOU: the bank asks to confirm this login («${words}»). Approve it in the Santander app on your phone, ` +
      `or type the code it sent in the Chrome window — waiting up to ${CONFIRMATION_WAIT_MS / 1000}s`,
  );
  const deadline = Date.now() + CONFIRMATION_WAIT_MS;
  while (!isLoggedIn(page)) {
    if (Date.now() >= deadline) {
      await fail(
        "confirmation not answered",
        `Waited ${CONFIRMATION_WAIT_MS / 1000}s for the bank's confirmation request («${words}») to be approved, and the login did not go through. ` +
          `The clave was not refused. Logins stay off until one is confirmed: run the fetch again with \`--force\` when you can approve it`,
      );
    }
    await page.waitForTimeout(LOGIN_REDIRECT_POLL_MS);
  }
  log("the login was confirmed");
  return true;
}

/**
 * The page's visible inputs and buttons, one line each: tag, id, name, type and a button's text —
 * never an input's value, so the clave cannot reach the diagnostics file. For a page whose markup the
 * scraper does not know yet (the two-step login's later steps), this is what the next fix is written from.
 */
async function pageControls(page: Page): Promise<string[]> {
  return page
    .evaluate(() =>
      Array.from(document.querySelectorAll("input, button, [role=button]"))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const input = el instanceof HTMLInputElement ? el : null;
          const text = input ? "" : (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
          return [
            el.tagName.toLowerCase(),
            el.id ? `#${el.id}` : "",
            el.getAttribute("name") ? `name=${el.getAttribute("name")}` : "",
            input ? `type=${input.type}` : "",
            el.getAttribute("data-testid") ? `testid=${el.getAttribute("data-testid")}` : "",
            el.getAttribute("aria-label") ? `aria=«${el.getAttribute("aria-label")}»` : "",
            text ? `«${text}»` : "",
          ]
            .filter(Boolean)
            .join(" ");
        }),
    )
    .catch((err: unknown) => [`(controls unreadable: ${firstLine(err)})`]);
}

/**
 * Log in on the bank's two-step page (`isIdentityLoginUrl`): the RUT under «Continuar», then the
 * clave under «Ingresar», then the private app. The page is top-level, so every locator is the page's;
 * `frame` is only handed to the diagnostics (it reads «unreadable» there). A remembered user skips
 * step one (the page opens on the clave). A confirmation step after the clave (push, SMS or e-mail
 * code) is `confirmedByPerson`'s.
 */
async function loginOnIdentityPage(
  page: Page,
  frame: FrameLocator,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
): Promise<void> {
  logStep("logging in (two-step login page)");
  const rutInput = page.locator(SELECTOR.identityRut);
  const passInputs = page.locator(`${SELECTOR.identityPass}:visible`);
  const submitButtons = page.getByRole("button", { name: TEXT.identitySubmit });
  // Every exit leaves the screenshot, the page text and the visible controls (never a value).
  const fail = async (reason: string, message: string, failureClass?: IngestStepFailureClass): Promise<never> => {
    const { base, frameText } = await saveLoginDiagnostics(page, frame, `two-step login: ${reason}`, [
      "--- visible controls ---",
      ...(await pageControls(page)),
    ]);
    const full = `${message} (on ${redactUrl(page.url())}). It shows: «${excerpt(frameText)}» — evidence in ${base}.{png,txt}`;
    throw failureClass ? new ClassifiedStepError(failureClass, full) : new Error(full);
  };

  if ((await passInputs.count().catch(() => 0)) === 0) {
    const landed = await enterRut(rutInput, rut, typing);
    if (normalizeRut(landed) !== normalizeRut(rut)) {
      await fail(
        "RUT field mismatch",
        `The two-step login's RUT field holds "${landed}" after typing it ${RUT_ENTRY_ATTEMPTS} times — expected "${rut}"`,
        { class: "transient", kind: "form_input" },
      );
    }
    await page
      .getByRole("button", { name: TEXT.identityContinue })
      .click({ timeout: IDENTITY_BUTTON_TIMEOUT_MS })
      .catch((err: unknown) => fail(`«Continuar» not clickable: ${firstLine(err)}`, `The two-step login's «Continuar» could not be clicked (${firstLine(err)})`));
  }

  const stepDeadline = Date.now() + LOGIN_FORM_TIMEOUT_MS;
  while ((await passInputs.count().catch(() => 0)) === 0) {
    await throwIfLoginRejected(page, frame);
    if (Date.now() >= stepDeadline) {
      await fail("no clave field after «Continuar»", `The two-step login page showed no clave field ${LOGIN_FORM_TIMEOUT_MS / 1000}s after «Continuar»`);
    }
    await page.waitForTimeout(LOGIN_FORM_POLL_MS);
  }

  // The clave step has not been seen by this scraper before 2026-12-08: the clave is typed only into
  // a screen of the expected shape — one password field, one «Ingresar» — and anything else (the
  // positional-clave variant the bank's copy also carries, «Introduzca las posiciones …») stops here
  // with the clave untyped and the controls on file. The controls are logged once either way.
  const controls = await pageControls(page);
  log(`two-step login, clave step controls: ${controls.join(" | ")}`);
  const passCount = await passInputs.count();
  const submitCount = await submitButtons.count();
  if (passCount !== 1 || submitCount !== 1) {
    await fail(
      `unexpected clave step (${passCount} password fields, ${submitCount} «Ingresar» buttons)`,
      `The two-step login's clave step has ${passCount} password fields and ${submitCount} «Ingresar» buttons — expected one of each; the clave was not typed`,
    );
  }

  const passInput = passInputs.first();
  await passInput.click();
  await passInput.clear();
  await enterText(passInput, password, typing, "secret");
  // Never compare or log the secret itself; length is enough to catch a merged autofill.
  const passLength = (await passInput.inputValue()).length;
  if (passLength !== password.length) {
    await fail("clave length mismatch", `The two-step login's clave field holds ${passLength} characters, expected ${password.length}`, {
      class: "transient",
      kind: "form_input",
    });
  }
  await passInput.blur();
  await submitButtons
    .first()
    .click({ timeout: IDENTITY_BUTTON_TIMEOUT_MS })
    .catch((err: unknown) => fail(`«Ingresar» not clickable: ${firstLine(err)}`, `The two-step login's «Ingresar» could not be clicked (${firstLine(err)})`));

  const deadline = Date.now() + LOGIN_REDIRECT_TIMEOUT_MS;
  let onAppLoginSince: number | null = null;
  while (!isLoggedIn(page)) {
    await throwIfLoginRejected(page, frame);
    // The bank sent the submitted login to the private app's own login page (2026-12-09 → 10, every
    // poll): a bounce, retried by the caller in a fresh browser through the homepage (`runSantander`).
    if (isPrivateAppLoginUrl(page.url())) {
      onAppLoginSince ??= Date.now();
      if (Date.now() - onAppLoginSince >= IDENTITY_BOUNCE_SETTLE_MS) {
        const { base } = await saveLoginDiagnostics(page, frame, "two-step login: bounced to the private app's login page", [
          "--- visible controls ---",
          ...(await pageControls(page)),
        ]);
        throw new LoginBouncedError(
          "two_step",
          `Landed on ${redactUrl(page.url())} ${IDENTITY_BOUNCE_SETTLE_MS / 1000}s after «Ingresar» on the two-step login page — expected a /private/ route. Evidence in ${base}.{png,txt}`,
        );
      }
    } else {
      onAppLoginSince = null;
    }
    if (await confirmedByPerson(page, frame, page, confirmation)) return;
    if (Date.now() >= deadline) {
      await fail("no private route after «Ingresar»", `No private-app route ${LOGIN_REDIRECT_TIMEOUT_MS / 1000}s after «Ingresar» on the two-step login page`);
    }
    await page.waitForTimeout(LOGIN_REDIRECT_POLL_MS);
  }
}

/**
 * A successful login redirects the whole window from the public site to the private app. When the
 * bank rejects the login it shows a toast over the form instead (`TEXT.loginRejected`) and the window
 * stays put — which would otherwise surface only as a 90-second navigation timeout with no hint of the cause.
 * The toast is checked while the redirect is pending, so a rejection fails within one poll and the
 * log carries the bank's own words; anything else ends in the timeout, and both outcomes leave the
 * frame's text and a screenshot behind (`saveLoginDiagnostics`) so the log says what was on screen.
 *
 * A request to confirm the login is looked for in the panel's frame only: the homepage around it
 * carries its own copy, whose fraud warnings speak of verification codes.
 */
async function waitForLoginRedirect(page: Page, frame: FrameLocator, confirmation: Confirmation): Promise<void> {
  const deadline = Date.now() + LOGIN_REDIRECT_TIMEOUT_MS;
  while (!redirectedToPrivateApp(page)) {
    await throwIfLoginRejected(page, frame);
    if (await confirmedByPerson(page, frame, frame, confirmation)) return;
    if (Date.now() >= deadline) {
      const { base, frameText } = await saveLoginDiagnostics(page, frame, "no redirect after the login form was submitted");
      throw new Error(
        `No redirect to the private app ${LOGIN_REDIRECT_TIMEOUT_MS / 1000}s after submitting the login form ` +
          `(still on ${redactUrl(page.url())}). The login frame shows: «${excerpt(frameText)}» — evidence in ${base}.{png,txt}`,
      );
    }
    await page.waitForTimeout(LOGIN_REDIRECT_POLL_MS);
  }
}

/**
 * The bank's edge serves a fake "Revisa tu conexión a internet" page to clients it considers bots —
 * headless Chrome is one of them (verified 2026-08-04: headless blocked, headed served the form).
 * Detected explicitly so the run fails with the real reason instead of a selector timeout.
 */
async function assertNotBotBlocked(page: Page): Promise<void> {
  const title = await page.title();
  if (!/internet connection error/i.test(title)) return;
  throw new Error(
    "Santander served its bot-detection page instead of the login form. " +
      "Run with a visible browser (drop --headless) — headless Chrome is blocked at the edge.",
  );
}

/**
 * Log in with RUT + Clave Digital through the public homepage's login button (`loginViaHomepage`),
 * which opens the panel's iframe or, since 2026-12-08 for some sessions, the bank's two-step page;
 * only a homepage that shows no login button (nothing typed) falls back to opening the two-step page
 * directly (`loginDirect`).
 *
 * The homepage goes first since 2026-12-15: opened directly, the two-step page bounced 84 of 88
 * hourly logins of 2026-12-11 → 14 back to the private app's login page (`LoginBouncedError`), each
 * costing about 99 s and a second clave submission before the retry, while the panel got in every
 * time it was reached.
 *
 * The persistent profile means a still-valid session skips this entirely. The password comes from
 * the Keychain and is only ever handed to `fill()` — it is never logged, stored, or echoed.
 *
 * No `networkidle` anywhere in here (since 2026-10-10): the public homepage and the private app
 * both keep analytics traffic flowing, so each settle only ever ran to its timeout — 8 s on the
 * homepage and 20 s after the redirect, every night. The login page is ready when its fields show, the homepage when its login button
 * is visible; the private app when the landing page has asked for the product summary
 * (`waitForLandingPage`, recorded through `recorder`).
 *
 * One attempt: a bounce throws `LoginBouncedError`, and the retry belongs to the caller, which
 * owns the browser (a retry in the browser that bounced often bounces again). Once the bank has
 * asked to confirm the login every failure is a `LoginChallengeError`, which nobody retries.
 * `attended`: a person is at the window to answer that request (`confirmedByPerson`).
 */
export async function login(
  page: Page,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  attended: boolean,
): Promise<void> {
  const confirmation: Confirmation = { attended, asked: false };
  try {
    await loginOnce(page, recorder, rut, password, typing, confirmation);
  } catch (err) {
    if (!confirmation.asked || err instanceof LoginChallengeError) throw err;
    throw new LoginChallengeError(`The login ended after the bank asked to confirm it: ${firstLine(err)}`, { cause: err });
  }
}

async function loginOnce(
  page: Page,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
): Promise<void> {
  // Before any page: a re-login mid-run already has the first landing's call on record.
  const productSummaryBaseline = countApiCalls(recorder.calls, ENDPOINT.productSummary);
  const frame = page.frameLocator(SELECTOR.loginFrame);
  try {
    await loginViaHomepage(page, frame, recorder, rut, password, typing, confirmation, productSummaryBaseline);
  } catch (err) {
    // A homepage with no login button (2026-12-08/09) typed nothing: the two-step page is tried.
    if (!(err instanceof HomepageLoginUnavailableError)) throw err;
    log(`${firstLine(err)} — trying the two-step login page instead`);
    if (await loginDirect(page, frame, recorder, rut, password, typing, confirmation, productSummaryBaseline)) return;
    throw err;
  }
}

/**
 * Open the two-step login page directly (`STC_LOGIN_URL`) and log in there. False — nothing typed —
 * when the page does not show its fields (or a still-valid session's private route) within
 * `DIRECT_LOGIN_TIMEOUT_MS`, or cannot be loaded: the caller then fails with the homepage's error. Once
 * the RUT is typed every failure throws, so a rejected clave or a confirmation prompt is never
 * submitted twice.
 */
async function loginDirect(
  page: Page,
  frame: FrameLocator,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
  productSummaryBaseline: number,
): Promise<boolean> {
  try {
    await page.goto(STC_LOGIN_URL, { waitUntil: "domcontentloaded" });
  } catch (err) {
    log(`two-step login page did not load (${firstLine(err)})`);
    return false;
  }
  await assertNotBotBlocked(page);
  const fields = page.locator(SELECTOR.identityRut).or(page.locator(SELECTOR.identityPass)).first();
  const deadline = Date.now() + DIRECT_LOGIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isLoggedIn(page)) {
      logStep("session still valid — skipping login");
      await waitForLandingPage(page, frame, recorder, productSummaryBaseline, "saved_session", confirmation);
      return true;
    }
    if (isIdentityLoginUrl(page.url()) && (await fields.isVisible().catch(() => false))) {
      await loginOnIdentityPage(page, frame, rut, password, typing, confirmation);
      await waitForLandingPage(page, frame, recorder, productSummaryBaseline, "two_step", confirmation);
      logStep("logged in");
      clearLoginLatch("the bank accepted the login");
      return true;
    }
    await page.waitForTimeout(LOGIN_FORM_POLL_MS);
  }
  log(`two-step login page showed no login fields within ${DIRECT_LOGIN_TIMEOUT_MS / 1000}s (on ${redactUrl(page.url())})`);
  return false;
}

/** The homepage path: its login button opens either the panel's iframe or the two-step page. */
async function loginViaHomepage(
  page: Page,
  frame: FrameLocator,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
  productSummaryBaseline: number,
): Promise<void> {
  await openLoginPanel(page, frame);
  const firstTry = await waitForPanelForm(page, frame, recorder, rut, password, typing, confirmation, productSummaryBaseline, LOGIN_FORM_STALL_MS);
  if (firstTry.outcome === "done") return;
  let formReady = firstTry.outcome === "form";
  if (!formReady) {
    // The panel opened but its form never rendered (2026-12-16: the frame stayed on its grey
    // placeholders). A fresh homepage gets a fresh frame; nothing has been typed, so this is safe.
    log(`login form not rendered ${LOGIN_FORM_STALL_MS / 1000}s after opening the panel (${await loginFrameState(page)}) — loading the homepage again`);
    await openLoginPanel(page, frame);
    const secondTry = await waitForPanelForm(page, frame, recorder, rut, password, typing, confirmation, productSummaryBaseline, LOGIN_FORM_TIMEOUT_MS);
    if (secondTry.outcome === "done") return;
    formReady = secondTry.outcome === "form";
  }
  if (!formReady) {
    // Whether the panel produced the iframe at all is the one fact the log needs: on 2026-09-21 the
    // click went through and this branch fired 45 s later with nothing saved, so the night was
    // unexplainable — the frame loads from the private-app host, and a stall there looks exactly like
    // a panel that never opened.
    const frameState = await loginFrameState(page);
    const { base, frameText } = await saveLoginDiagnostics(
      page,
      frame,
      `login form never appeared after opening the panel twice — ${frameState}`,
    );
    throw new Error(
      `Login form never appeared after opening the panel, on two homepage loads (${frameState}; still on ${redactUrl(page.url())}). ` +
        `The login frame shows: «${excerpt(frameText)}» — evidence in ${base}.{png,txt}`,
    );
  }
  await submitPanelForm(page, frame, recorder, rut, password, typing, confirmation, productSummaryBaseline);
}

/** Whether the homepage's login panel (or its iframe) is up: a click behind it is intercepted. */
async function loginPanelIsOpen(page: Page): Promise<boolean> {
  if ((await page.locator(SELECTOR.loginFrame).count().catch(() => 0)) > 0) return true;
  return page
    .locator(SELECTOR.loginPanel)
    .first()
    .isVisible()
    .catch(() => false);
}

async function loginFrameState(page: Page): Promise<string> {
  const frameElement = page.locator(SELECTOR.loginFrame).first();
  return (await frameElement.count().catch(() => 0)) === 0
    ? "no login iframe element in the page"
    : `login iframe present (src ${(await frameElement.getAttribute("src").catch(() => null)) ?? "unset"})`;
}

/**
 * Load the public homepage and click its login button. A blocked click is retried once after a
 * second overlay sweep — unless the panel opened anyway, since a second click would land behind it.
 */
async function openLoginPanel(page: Page, frame: FrameLocator): Promise<void> {
  await gotoOnceMore(page, "Santander homepage", HOME_URL, { waitUntil: "domcontentloaded" });
  await assertNotBotBlocked(page);

  logStep("opening login panel");
  const openPanel = page.locator(SELECTOR.openLoginPanel).first();
  // The button, not the network, says the homepage is usable. An overlay on top of it is still
  // "visible" to Playwright; the sweep below and the blocked-click retry deal with those.
  try {
    await openPanel.waitFor({ state: "visible", timeout: OPEN_PANEL_VISIBLE_TIMEOUT_MS });
  } catch (err) {
    const { base } = await saveLoginDiagnostics(page, frame, `login button never became visible: ${firstLine(err)}`);
    throw new HomepageLoginUnavailableError(
      `The homepage's login button was not visible ${OPEN_PANEL_VISIBLE_TIMEOUT_MS / 1000}s after it loaded ` +
        `(still on ${redactUrl(page.url())}) — evidence in ${base}.{png,txt}`,
    );
  }
  await dismissOverlays(page);
  try {
    await openPanel.click({ timeout: OPEN_PANEL_FIRST_TRY_MS });
    return;
  } catch (err) {
    if (await loginPanelIsOpen(page)) {
      log(`login button click reported blocked (${firstLine(err)}), but the login panel is open — not clicking again`);
      return;
    }
    // A modal that rendered after the first sweep intercepts the click for the whole timeout, so
    // sweep again and retry once before giving up with the real selector error.
    log(`login button click blocked (${firstLine(err)}) — dismissing overlays and retrying`);
  }
  await dismissOverlays(page);
  try {
    await openPanel.click({ timeout: OPEN_PANEL_RETRY_MS });
  } catch (err) {
    if (await loginPanelIsOpen(page)) {
      log(`login button click blocked again (${firstLine(err)}), but the login panel is open`);
      return;
    }
    throw err;
  }
}

/**
 * Wait for what opening the panel led to: the panel's form (`form`), a still-valid session or the
 * bank's two-step page, either of which this logs in through (`done`), or nothing within `timeoutMs`
 * (`stalled`).
 *
 * The panel can also render the bank's connection-error card in place of the iframe (2026-09-25, when
 * the frame's document failed to load right after a wake from hibernation): its «Volver a intentar» is
 * clicked once and the wait starts over. A card that comes back after that fails the login with the
 * bank's own words instead of running out the clock as «form never appeared».
 */
async function waitForPanelForm(
  page: Page,
  frame: FrameLocator,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
  productSummaryBaseline: number,
  timeoutMs: number,
): Promise<{ outcome: "form" | "done" | "stalled" }> {
  const rutInput = frame.locator(SELECTOR.loginRut);
  const started = Date.now();
  let deadline = started + timeoutMs;
  let connectionRetried = false;
  while (Date.now() < deadline) {
    if (isLoggedIn(page)) {
      logStep("session still valid — skipping login");
      // The landing page loads the same way; its product-summary call is what the steps read.
      await waitForLandingPage(page, frame, recorder, productSummaryBaseline, "saved_session", confirmation);
      return { outcome: "done" };
    }
    if (await rutInput.isVisible().catch(() => false)) {
      // Logged so the stall threshold can be sized from real nights.
      log(`login form ready ${Math.round((Date.now() - started) / 1000)}s after opening the panel`);
      return { outcome: "form" };
    }
    // Since 2026-12-08 the button can lead to the bank's two-step page instead of the panel's iframe.
    if (
      isIdentityLoginUrl(page.url()) &&
      (await page
        .locator(SELECTOR.identityRut)
        .or(page.locator(SELECTOR.identityPass))
        .first()
        .isVisible()
        .catch(() => false))
    ) {
      await loginOnIdentityPage(page, frame, rut, password, typing, confirmation);
      await waitForLandingPage(page, frame, recorder, productSummaryBaseline, "two_step", confirmation);
      logStep("logged in");
      clearLoginLatch("the bank accepted the login");
      return { outcome: "done" };
    }
    const connectionError = await loginPanelConnectionErrorText(page);
    if (connectionError) {
      if (connectionRetried) {
        const { base } = await saveLoginDiagnostics(page, frame, `connection-error card again after «Volver a intentar»: ${connectionError}`);
        throw new Error(
          `The login panel reported a connection error twice: «${connectionError}» — the login frame could not be ` +
            `loaded from the private-app host even after «Volver a intentar». Evidence in ${base}.{png,txt}`,
        );
      }
      connectionRetried = true;
      log(`login panel reported a connection error («${connectionError}») — clicking «Volver a intentar»`);
      const retry = page.getByText(TEXT.loginPanelRetry).first();
      await retry.click({ timeout: 5_000 }).catch(async (err: unknown) => {
        const { base } = await saveLoginDiagnostics(page, frame, `«Volver a intentar» could not be clicked: ${firstLine(err)}`);
        throw new Error(`The login panel's «Volver a intentar» could not be clicked (${firstLine(err)}) — evidence in ${base}.{png,txt}`);
      });
      // Give the retry time to replace the card; a card still there afterwards is the second one.
      await page
        .getByText(TEXT.loginPanelConnectionError)
        .first()
        .waitFor({ state: "hidden", timeout: CONNECTION_RETRY_SETTLE_MS })
        .catch(() => undefined);
      deadline = Date.now() + timeoutMs;
      continue;
    }
    await page.waitForTimeout(LOGIN_FORM_POLL_MS);
  }
  return { outcome: "stalled" };
}

/** Type RUT and clave into the panel's form, submit it and wait for the private app's landing page. */
async function submitPanelForm(
  page: Page,
  frame: FrameLocator,
  recorder: Recorder,
  rut: string,
  password: string,
  typing: FieldTyping,
  confirmation: Confirmation,
  productSummaryBaseline: number,
): Promise<void> {
  const rutInput = frame.locator(SELECTOR.loginRut);
  const passInput = frame.locator(SELECTOR.loginPass);

  logStep("logging in");

  // The RUT reformats on blur, so it is compared after it — without separators.
  const landed = await enterRut(rutInput, rut, typing);
  if (normalizeRut(landed) !== normalizeRut(rut)) {
    throw new ClassifiedStepError(
      { class: "transient", kind: "form_input" },
      `RUT field holds "${landed}" after typing it ${RUT_ENTRY_ATTEMPTS} times — expected "${rut}".`,
    );
  }

  await passInput.click();
  await passInput.clear();
  await enterText(passInput, password, typing, "secret");
  // Never compare or log the secret itself; length is enough to catch a merged autofill.
  const passLength = (await passInput.inputValue()).length;
  if (passLength !== password.length) {
    throw new ClassifiedStepError({ class: "transient", kind: "form_input" }, `Password field holds ${passLength} characters, expected ${password.length}.`);
  }
  await passInput.blur();

  await frame.locator(SELECTOR.loginSubmit).click();

  await waitForLoginRedirect(page, frame, confirmation);
  await waitForLandingPage(page, frame, recorder, productSummaryBaseline, "panel", confirmation);
  logStep("logged in");
  clearLoginLatch("the bank accepted the login");
}
