import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

/**
 * Reload an open tab onto a newer client build after a deploy.
 *
 * The server says which build it serves on the live-quotes stamp poll (`client_build`,
 * server/src/clientBuild.ts): the content-hashed `/assets/` URLs its index.html loads. This tab's
 * own build is the same URLs in the document it was loaded from, read once at boot (Vite adds
 * stylesheet links of lazy chunks later). When they differ the tab is stale, and reloads on its
 * next in-app navigation or once it is hidden — never under a form being filled. A server that
 * serves no client (the Vite dev server owns it) and the dev document state no build.
 *
 * One reload per served build (sessionStorage): if the build loaded after it still differs, the
 * tab stays and warns instead of reloading on every navigation.
 *
 * Two cases reload sooner (both called from `request()` in api.ts): a read that fails while the
 * tab is stale reloads at once, and a request the server refuses as `client_outdated` (the
 * client was built for another `API_VERSION`, contracts `apiConstants.ts`) reloads at once,
 * under a form too.
 */

const RELOADED_FOR_KEY = "nw-tracker.clientBuildReloadedFor";
const API_VERSION_RELOADED_FOR_KEY = "nw-tracker.apiVersionReloadedFor";

/** Same rule as the server's: `/assets/` URLs only, once each, sorted and space-joined. */
export function clientBuildIdFromAssetUrls(urls: readonly string[]): string | null {
  const assets = [...new Set(urls.filter((u) => u.startsWith("/assets/")))].sort();
  return assets.length === 0 ? null : assets.join(" ");
}

function ownBuildIdFromDocument(): string | null {
  if (typeof document === "undefined") return null;
  const urls: string[] = [];
  for (const s of document.querySelectorAll<HTMLScriptElement>("script[src]")) {
    urls.push(s.getAttribute("src")!);
  }
  for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')) {
    urls.push(l.getAttribute("href")!);
  }
  return clientBuildIdFromAssetUrls(urls);
}

const ownBuildId = import.meta.env.PROD ? ownBuildIdFromDocument() : null;
let staleFor: string | null = null;

function readReloadedFor(): string | null {
  try {
    return sessionStorage.getItem(RELOADED_FOR_KEY);
  } catch {
    return null;
  }
}

/** Record the build the server serves (from each stamp poll). */
export function noteServedClientBuild(served: string | null | undefined): void {
  if (ownBuildId == null || served == null || served === ownBuildId) {
    staleFor = null;
    return;
  }
  if (staleFor === served) return;
  if (readReloadedFor() === served) {
    console.warn(
      `nw-tracker: the server serves client build «${served}» but this tab still loaded «${ownBuildId}» after reloading for it; not reloading again`
    );
    return;
  }
  staleFor = served;
}

/**
 * A read (GET) this stale tab sent failed: the server it reached likely answers a shape this
 * client cannot use, so reload now instead of waiting for the next navigation. A failed write
 * keeps its error (the form stays; a breaking change is refused by the API version instead).
 * Returns whether the tab reloads.
 */
export function reloadStaleTabAfterFailedRead(): boolean {
  if (staleFor == null) return false;
  reloadOntoServedBuild();
  return true;
}

/**
 * The server refused this client's API version (409 `client_outdated`, server `apiVersion.ts`):
 * reload at once, even under a form — every request it sends would be refused. Once per served
 * version (sessionStorage): if the client loaded after it is still outdated, it stays and warns.
 * Returns whether the tab reloads.
 */
export function reloadForOutdatedApiVersion(served: number | null): boolean {
  const key = served == null ? "unknown" : String(served);
  let reloadedFor: string | null = null;
  try {
    reloadedFor = sessionStorage.getItem(API_VERSION_RELOADED_FOR_KEY);
  } catch {
    // Without sessionStorage the guard against a reload loop is lost; reloading is still right.
  }
  if (reloadedFor === key) {
    console.warn(
      `nw-tracker: the server serves API version ${key} and this tab still runs another after reloading for it; not reloading again`
    );
    return false;
  }
  try {
    sessionStorage.setItem(API_VERSION_RELOADED_FOR_KEY, key);
  } catch {
    // As above.
  }
  window.location.reload();
  return true;
}

function reloadOntoServedBuild(): void {
  if (staleFor == null) return;
  try {
    sessionStorage.setItem(RELOADED_FOR_KEY, staleFor);
  } catch {
    // Without sessionStorage the guard against a reload loop is lost; reloading is still right.
  }
  window.location.reload();
}

/** Mount once inside the router: reloads a stale tab on navigation or when it is hidden. */
export function useReloadOnNewClientBuild(): void {
  const location = useLocation();
  const current = `${location.pathname}${location.search}`;
  const previous = useRef(current);
  useEffect(() => {
    if (previous.current === current) return;
    previous.current = current;
    reloadOntoServedBuild();
  }, [current]);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") reloadOntoServedBuild();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
}
