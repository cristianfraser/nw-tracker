import type { Page } from "playwright-core";
import { LOGIN_URL, SELECTOR, TEXT } from "./routes.js";
import { settle } from "../wait.js";
import { log, logStep } from "../log.js";
import { gotoOnceMore } from "../navigation.js";
import { ClassifiedStepError } from "../stepFailure.js";

/**
 * Log in with e-mail + password.
 *
 * Racional signs in with an e-mail, not a RUT — the only bank here that does. Same
 * clear-then-verify discipline as the other two: Chrome's password manager is disabled on the
 * profile, but an autofilled value left in a field would otherwise merge with the typed one and
 * fail authentication in a way that looks like a wrong password.
 *
 * The page hydrates after first paint, so every locator here waits rather than assuming the
 * field exists.
 */
export async function login(page: Page, email: string, password: string): Promise<void> {
  await gotoOnceMore(page, "Racional login", LOGIN_URL, { waitUntil: "domcontentloaded" });
  await settle(page);

  if (!page.url().includes("/login")) {
    await passPasskeyChallenge(page);
    logStep("session still valid — skipping login");
    return;
  }

  logStep("logging in");
  const emailInput = page.locator(SELECTOR.loginEmail).first();
  const passInput = page.locator(SELECTOR.loginPassword).first();
  await emailInput.waitFor({ state: "visible", timeout: 60_000 });

  // A browser that signed in before gets «¡Hola de nuevo, …!» (seen 2026-12-18): the e-mail is
  // prefilled and read-only, with «No soy …» to switch accounts, and only the password is asked.
  if (await emailInput.isEditable()) {
    await emailInput.click();
    await emailInput.clear();
    await emailInput.fill(email);
    await emailInput.blur();
    const landed = (await emailInput.inputValue()).trim();
    if (landed.toLowerCase() !== email.toLowerCase()) {
      throw new ClassifiedStepError({ class: "transient", kind: "form_input" }, `E-mail field holds "${landed}" after typing — expected "${email}".`);
    }
  } else {
    const remembered = (await emailInput.inputValue()).trim();
    if (remembered.toLowerCase() !== email.toLowerCase()) {
      throw new Error(`The sign-in page remembers another account ("${remembered}", read-only) — expected "${email}". Press «No soy …» in a supervised run.`);
    }
    log("sign-in page remembers this account — e-mail prefilled, typing only the password");
  }

  await passInput.click();
  await passInput.clear();
  await passInput.fill(password);
  // Never compare or log the value itself; length is enough to prove the field took it cleanly.
  const passLength = (await passInput.inputValue()).length;
  if (passLength !== password.length) {
    throw new ClassifiedStepError({ class: "transient", kind: "form_input" }, `Password field holds ${passLength} characters, expected ${password.length}.`);
  }
  await passInput.blur();

  await enableKeepSession(page);

  const submit = page.locator(SELECTOR.loginSubmit).first();
  await submit.waitFor({ state: "visible" });
  // The button starts disabled and enables on form validity; click() waits for it to enable,
  // which is also the clearest signal that both fields were accepted.
  await submit.click();

  await waitForLoginToLand(page);
  await settle(page, 20_000);
  await passPasskeyChallenge(page);
  logStep("logged in");
}

/** What a person runs at a terminal. An ordinary fetch, so what it reads is staged; the failed scheduled run started the 30-minute gap, which it skips. */
const BY_HAND_COMMAND = "npm run fetch:racional -w nw-tracker-ingest -- --min-interval=0";

/**
 * Since the 2026-11 rebuild Racional follows the password with «Confirma que eres tú — Usa la
 * llave de acceso de este equipo» at /passkey: a WebAuthn passkey prompt (fingerprint or the
 * device's password) whose only other button is «Cerrar sesión». A scheduled run cannot answer
 * it, and nothing here tries to: an unattended run fails with what a person has to do; a run at a
 * terminal waits up to 5 minutes for the person to confirm it, then reads as any other run.
 */
async function passPasskeyChallenge(page: Page): Promise<void> {
  if (!onPasskeyPage(page)) return;
  if (!process.stdout.isTTY) {
    throw new ClassifiedStepError(
      { class: "needs_owner", kind: "passkey" },
      "Racional asks for this device's passkey after the password («Confirma que eres tú»). " +
        `A scheduled run cannot answer it: run \`${BY_HAND_COMMAND}\` in a terminal at this machine's screen and confirm it, or change the account's sign-in settings.`,
    );
  }
  log("⏳ Racional asks for this device's passkey — confirm it in the window (waiting up to 5 min)");
  await page.waitForURL((url) => !url.pathname.startsWith("/passkey"), { timeout: 300_000 });
  await settle(page, 20_000);
  log("passkey confirmed");
}

function onPasskeyPage(page: Page): boolean {
  return new URL(page.url()).pathname.startsWith("/passkey");
}

/**
 * Tick «Mantener sesión» before submitting.
 *
 * This is what makes unattended runs possible at all: Racional e-mails a verification code on a
 * fresh session, and nobody is there to read it during the nightly run. Keeping the session alive in the
 * persistent profile means the code is asked for once, during the supervised first run.
 */
async function enableKeepSession(page: Page): Promise<void> {
  const toggle = page.getByText(TEXT.keepSession).first();
  if ((await toggle.count()) === 0) {
    log("«Mantener sesión» control not found — the session may not survive to the next run");
    return;
  }
  const control = page.locator(SELECTOR.keepSession).first();
  const alreadyOn = await control
    .first()
    .evaluate((el) => el.getAttribute("aria-checked") === "true" || (el as HTMLInputElement).checked === true)
    .catch(() => false);
  if (alreadyOn) {
    log("«Mantener sesión» already enabled");
    return;
  }
  await toggle.click();
  log("«Mantener sesión» enabled — the session should outlive this run");
}

/**
 * Wait for the app to leave /login, tolerating the e-mailed verification step.
 *
 * The code cannot be read by the fetcher (it arrives in e-mail), so this deliberately does not
 * try: it detects the challenge and gives a supervised run a long window to type it, while an
 * unattended one fails immediately with an instruction rather than hanging until timeout.
 */
async function waitForLoginToLand(page: Page): Promise<void> {
  const landed = page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 60_000 });
  try {
    await landed;
    return;
  } catch {
    /* still on /login — check whether a verification code is being asked for */
  }

  const challenge = await page
    .getByText(TEXT.verificationCode)
    .first()
    .count()
    .catch(() => 0);
  if (challenge === 0) {
    throw new Error("Login did not complete and no verification prompt appeared — check the password.");
  }

  if (!process.stdout.isTTY) {
    throw new Error(
      "Racional asked for the e-mailed verification code, and this run is unattended. " +
        `Run \`${BY_HAND_COMMAND}\` yourself once in a terminal, enter the code, and ` +
        "make sure «Mantener sesión» stays ticked so scheduled runs reuse the session.",
    );
  }
  log("⏳ Racional sent a verification code by e-mail — enter it in the window (waiting up to 5 min)");
  await page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 300_000 });
}
