import fs from "node:fs";
import path from "node:path";
import type { FrameLocator, Page } from "playwright-core";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import zlib from "node:zlib";
import type { Recorder } from "../capture.js";
import { maskTokens } from "../trace.js";
import { log } from "../log.js";
import { redactUrl, redactUrlsIn } from "../redactUrl.js";

/** Playwright's wording when the page, context or browser process is gone (crash included). */
export const BROWSER_GONE_PATTERN = /Target page, context or browser has been closed|Target crashed|Browser closed|browser has been closed/i;

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether an error means the browser itself is gone — the run's relaunch logic must see those. */
export function browserGoneError(page: Page, err: unknown): boolean {
  return page.isClosed() || BROWSER_GONE_PATTERN.test(errorMessage(err));
}

/**
 * The visible text of a page or frame, for a failure's diagnostic. Every `body` it has: the bank's
 * pages have held two, where `locator("body").innerText()` refuses to pick one. `allInnerTexts` takes
 * no timeout of its own, hence the race. Never throws.
 */
export async function bodyText(root: Page | FrameLocator, what: string, timeoutMs = 2_000): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const texts = await Promise.race([
      root.locator("body").allInnerTexts(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    return texts.length > 0 ? texts.join("\n") : `(${what} unreadable: no body)`;
  } catch (err) {
    return `(${what} unreadable: ${errorMessage(err).split("\n")[0]})`;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a failed step leaves behind: a screenshot and the page's visible text under
 * `cfraser/scraper-diagnostics/`, as a failed login does. The window is parked off-screen, so the
 * error alone («element is not visible», 2026-10-02 checking movements) says nothing about what
 * the bank showed. Never throws: a diagnostic must not replace the step's own error.
 */
export async function saveStepDiagnostics(page: Page, stepName: string, reason: string, recorder?: Recorder): Promise<void> {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = path.join(ensureDir(path.join(resolveCfraserDir(), "scraper-diagnostics")), `santander-${stepName}-${stamp}`);
    const pageText = await bodyText(page, "page");
    fs.writeFileSync(`${base}.txt`, [`reason: ${redactUrlsIn(reason)}`, `url: ${redactUrl(page.url())}`, "", "--- page text ---", pageText, ""].join("\n"));
    await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 10_000 });
    // Every call of the run so far (request and response, redacted as recorded): names the failing
    // call, which may be one the page made itself.
    if (recorder) {
      fs.writeFileSync(`${base}-calls.json.gz`, zlib.gzipSync(maskTokens(JSON.stringify(recorder.calls, null, 1))));
    }
    log(`  diagnostics: ${base}.png / .txt${recorder ? " / -calls.json.gz" : ""}`);
  } catch (err) {
    log(`  (step diagnostics failed: ${errorMessage(err)})`);
  }
}
