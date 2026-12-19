/**
 * Opens the bank's «cuotas sin interés en todo» promotion page in a real Chrome window (off-screen,
 * a profile of its own) and hands back its HTML. The bank's edge answers a plain HTTP client 403
 * and a headless Chrome too, so this is the one way in (docs/history/santander-promos-calendar-plan.md §2).
 */
import type { BrowserContext, Page } from "playwright-core";
import { launchBrowser } from "../browser.js";
import { log } from "../log.js";
import { resolveSantanderPromosProfileDir } from "../paths.js";
import { attachPageLog } from "../pageLog.js";
import type { TraceWriter } from "../trace.js";

/** The promotion's own page: every «todo» promo has been served from this address. */
export const SANTANDER_PROMO_URL = "https://banco.santander.cl/personas/tarjetas/promociones/todo-en-cuotas-sin-interes";

/** The page answered with an error status (or moved elsewhere): a wall or a page taken down, never retried. */
export class PromoPageRefused extends Error {}

export type PromoPageRead = {
  /** The page's HTML; null when the page is gone (404/410) or sends the visitor elsewhere: no promotion. */
  html: string | null;
};

const NAVIGATION_TIMEOUT_MS = 45_000;
const NETWORK_IDLE_TIMEOUT_MS = 15_000;
/** The wait before the one retry of a launch or navigation error. */
const RETRY_WAIT_MS = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readOnce(trace: TraceWriter | null, step: string): Promise<PromoPageRead> {
  const context: BrowserContext = await launchBrowser({ profileDir: resolveSantanderPromosProfileDir(), headless: false, background: true });
  let page: Page | null = null;
  try {
    page = context.pages()[0] ?? (await context.newPage());
    // Each attempt's window is its own page: the retry's is logged into the same trace.
    if (trace) attachPageLog(page, trace, { step: () => step });
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    await page.route("**/*", (route) => {
      const type = route.request().resourceType();
      return type === "image" || type === "media" || type === "font" ? route.abort() : route.continue();
    });
    const response = await page.goto(SANTANDER_PROMO_URL, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => {});
    // A short, uneven dwell, the way a person reading the page would.
    await page.waitForTimeout(1_500 + Math.random() * 1_500);
    const status = response?.status() ?? 0;
    if (status === 404 || status === 410) {
      await trace?.writeStepEnd(page, step, true);
      return { html: null };
    }
    if (status >= 400) throw new PromoPageRefused(`HTTP ${status} at ${SANTANDER_PROMO_URL}: a bot wall or a changed page`);
    const landed = new URL(page.url());
    const promoUrl = new URL(SANTANDER_PROMO_URL);
    if (landed.pathname !== promoUrl.pathname) {
      // The bank taking the page down sends the visitor to another of its pages: no promotion. A
      // redirect off the bank's host is a wall or a challenge, never a clean read.
      if (landed.host !== promoUrl.host) throw new PromoPageRefused(`redirected off the bank's site to ${landed.host}: a bot wall or a changed page`);
      await trace?.writeStepEnd(page, step, true);
      return { html: null };
    }
    const html = await page.content();
    await trace?.writeStepEnd(page, step, true);
    return { html };
  } catch (err) {
    // The frames and a screenshot of whatever the window showed (observation: never throws).
    if (page && !page.isClosed()) await trace?.writeStepEnd(page, step, false);
    throw err;
  } finally {
    await context.close();
  }
}

/**
 * One read, retried once after a launch or navigation error (Chrome that did not start, a page
 * that timed out: infrastructure). The first window is closed before the second launch, so the
 * profile is free. A refused page is never retried.
 */
export async function readSantanderPromoPage(trace: TraceWriter | null): Promise<PromoPageRead> {
  try {
    return await readOnce(trace, "read");
  } catch (err) {
    if (err instanceof PromoPageRefused) throw err;
    log(`promotion page read failed (${err instanceof Error ? err.message.split("\n")[0] : String(err)}); trying once more in ${RETRY_WAIT_MS / 1000} s`);
    await sleep(RETRY_WAIT_MS);
    return await readOnce(trace, "read-retry");
  }
}
