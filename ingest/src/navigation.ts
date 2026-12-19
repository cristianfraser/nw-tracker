import type { Page, Response } from "playwright-core";
import { log } from "./log.js";

/**
 * Load a page, once more when the first load times out. A site's page now and then never reaches
 * «domcontentloaded» within the navigation timeout while the runs before and after load it in
 * seconds (Santander's homepage 2026-12-17 02:30, AFP UNO's 2026-12-18 22:00). Only a timeout is
 * retried, since an HTTP or network error answers the same way twice, and never more than once, so
 * a site that is really down still fails its step within two timeouts. Use it only for a plain load
 * that submits nothing, so loading it again cannot repeat an action.
 */
export async function loadOnceMore<T>(label: string, goto: () => Promise<T>): Promise<T> {
  try {
    return await goto();
  } catch (err) {
    if (!(err instanceof Error) || err.name !== "TimeoutError") throw err;
    log(`${label}: page did not load (${err.message.split("\n")[0]}) — loading it once more`);
    return await goto();
  }
}

/** `page.goto` through `loadOnceMore`. */
export function gotoOnceMore(
  page: Page,
  label: string,
  url: string,
  opts: Parameters<Page["goto"]>[1],
): Promise<Response | null> {
  return loadOnceMore(label, () => page.goto(url, opts));
}
