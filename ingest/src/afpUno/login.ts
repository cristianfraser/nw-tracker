import type { Frame, Locator, Page } from "playwright-core";
import { log } from "../log.js";

/** Links that lead to the private site's sign-in form. */
const LOGIN_LINK = /unonline|ingres|iniciar sesi|acceso|mi cuenta|sucursal virtual|clientes/i;

/** Visible password field in any frame of the page, with its frame. */
async function findPasswordField(page: Page): Promise<Frame | null> {
  for (const frame of page.frames()) {
    try {
      if (await frame.locator('input[type="password"]:visible').count()) return frame;
    } catch {
      // detached frame
    }
  }
  return null;
}

/**
 * Clicks on the button that opens the form, and how long each has to open it: long, because a click behind
 * a form still being drawn is refused by the browser.
 */
const OPEN_CLICKS = 3;
const FORM_OPEN_MS = 20_000;

/**
 * Click the button until the form is there, in this page or one it opened. The server draws the button
 * before the page's script listens to it, and a click in between is lost without a trace (the first
 * sign-in on a new browser profile, whose scripts are not cached, 2026-12-25): the form opening is the only
 * sign that the page was ready. Only this button is ever clicked twice; the form is submitted once.
 */
async function openSignInForm(page: Page, link: Locator): Promise<{ page: Page; frame: Frame } | null> {
  for (let click = 1; click <= OPEN_CLICKS && (await link.count()); click++) {
    log(`opening the sign-in form via «${(await link.innerText()).trim().slice(0, 40)}»${click > 1 ? ` (click ${click}: the one before opened nothing)` : ""}`);
    await link.click();
    for (let waited = 0; waited < FORM_OPEN_MS; waited += 500) {
      await page.waitForTimeout(500);
      for (const p of page.context().pages()) {
        const frame = await findPasswordField(p);
        if (frame) return { page: p, frame };
      }
    }
  }
  return null;
}

/**
 * Best effort: open the sign-in form from the homepage and fill RUT + clave. Returns false (and the
 * user signs in by hand) when no form is found — a capture must never guess its way through a page.
 * `beforeSubmit` runs with the form's page right before «Enter», so a caller waiting for the sign-in
 * answer starts its clock there: filling the form alone has taken up to 59 s.
 */
export async function tryLogin(page: Page, rut: string, clave: string, beforeSubmit?: (page: Page) => void): Promise<boolean> {
  // The homepage renders its header after load: wait for the form or the link that opens it.
  const link = page.getByRole("link", { name: LOGIN_LINK }).or(page.getByRole("button", { name: LOGIN_LINK })).first();
  let frame = await findPasswordField(page);
  for (let i = 0; i < 30 && !frame && !(await link.count()); i++) {
    await page.waitForTimeout(1_000);
    frame = await findPasswordField(page);
  }
  if (!frame) {
    const opened = await openSignInForm(page, link);
    if (opened) ({ page, frame } = opened);
  }
  if (!frame) return false;
  const password = frame.locator('input[type="password"]:visible').first();
  // The RUT field: the visible text-like input placed before the password field.
  const rutField = frame.locator('input:visible:not([type="password"]):not([type="hidden"]):not([type="checkbox"])').first();
  if (!(await rutField.count())) return false;
  // The drawer's fields are readonly until focused (an anti-autofill trick): click, as a person
  // does, wait for the field to accept input, then type.
  for (const [field, value] of [[rutField, rut], [password, clave]] as const) {
    await field.click();
    for (let i = 0; (await field.getAttribute("readonly")) !== null; i++) {
      if (i >= 50) throw new Error("AFP UNO: a sign-in field stayed readonly after a click");
      await page.waitForTimeout(100);
    }
    await field.fill("");
    await field.pressSequentially(value, { delay: 40 });
  }
  log("RUT and clave filled — submitting");
  beforeSubmit?.(page);
  await password.press("Enter");
  return true;
}

