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

/** How long the page has to start listening to the button, and a click to open the form. */
const READY_MS = 20_000;
const FORM_OPEN_MS = 20_000;
const OPEN_CLICKS = 3;
/** A click again, which a form drawn late over the button would hold back. */
const CLICK_AGAIN_MS = 5_000;

/**
 * Wait until the page listens to the button. The server draws it, and React takes it over once its scripts
 * have run, marking the element with its handlers (`__reactProps$…`); a plain link needs no script. In
 * `waitForFunction`, which sees the page's own marks under both drivers (`wait.ts`).
 */
async function openerIsReady(page: Page): Promise<boolean> {
  return page
    .waitForFunction(
      (name) =>
        [...document.querySelectorAll<HTMLElement>("a, button, [role=button], [role=link]")].some(
          (el) =>
            new RegExp(name, "i").test(el.innerText || el.getAttribute("aria-label") || "") &&
            (el.hasAttribute("href") || Object.keys(el).some((k) => k.startsWith("__reactProps$"))),
        ),
      LOGIN_LINK.source,
      { timeout: READY_MS },
    )
    .then(
      () => true,
      (err: unknown) => {
        if (err instanceof Error && err.name === "TimeoutError") return false;
        throw err;
      },
    );
}

/**
 * Open the form, in this page or one it opened. A click before the page listens is lost without a trace (the
 * first sign-in on a new browser profile, whose scripts are not cached, 2026-12-25), so the click waits
 * for the page, and is made again if no form came of it. Only this button is ever clicked twice; the
 * form is submitted once.
 */
async function openSignInForm(page: Page, link: Locator): Promise<{ page: Page; frame: Frame } | null> {
  if (!(await link.count())) return null;
  if (!(await openerIsReady(page))) log(`the page shows no sign of listening to its sign-in button after ${READY_MS / 1000} s — clicking all the same`);
  for (let click = 1; click <= OPEN_CLICKS; click++) {
    log(`opening the sign-in form via «${(await link.innerText()).trim().slice(0, 40)}»${click > 1 ? ` (click ${click}: the one before opened nothing)` : ""}`);
    if (click === 1) await link.click();
    else await link.click({ timeout: CLICK_AGAIN_MS }).catch((err: Error) => log(`the button did not take click ${click}: ${err.message.split("\n")[0]}`));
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

