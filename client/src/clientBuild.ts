import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

import { apiBase } from "./apiBase";

/**
 * Reload an open tab onto a newer client build after a deploy — only once the server is up.
 *
 * The server says which build it serves on the live-quotes stamp poll (`client_build`,
 * server/src/clientBuild.ts): the content-hashed `/assets/` URLs its index.html loads. This tab's
 * own build is the same URLs in the document it was loaded from, read once at boot (Vite adds
 * stylesheet links of lazy chunks later). When they differ the tab is stale. A deploy restarts
 * the server, and a tab that reloads while it is down lands on the browser's error page and
 * never recovers, so every reload goes through a gate: `GET /api/health` (not through
 * `request()`, no API version header; one probe in flight, shared). Up = HTTP 200 and a JSON
 * body with `ok: true`; a network error, a proxy's 502 or a non-JSON body is down. The health
 * body also names the build the server serves now (`client_build`): the tab's own (a rollback)
 * clears the stale state and nothing reloads, another build becomes the one to reload for, a
 * missing one keeps the build the stamp poll named.
 *
 * Triggers, never under a form being filled: the next in-app navigation (probe once; up →
 * reload at once, down → stay stale until the next trigger), a read (GET) that fails while the
 * tab is stale (response or network error; same single probe), and the tab being hidden (probe;
 * while it stays hidden and the server is down, probe again after 2 s, 4 s, 8 s … capped at
 * 30 s, until up or the tab is visible again). A server that serves no client (the Vite dev
 * server owns it) and the dev document state no build.
 *
 * One reload per served build (sessionStorage, written right before the reload): if the build
 * loaded after it still differs, the tab stays and warns instead of reloading again.
 *
 * A request the server refuses as `client_outdated` (the client was built for another
 * `API_VERSION`, contracts `apiConstants.ts`) reloads at once, under a form too: the server just
 * answered.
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

let ownBuildId = import.meta.env.PROD ? ownBuildIdFromDocument() : null;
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

/** Test seam: the tab's own build id (read from the document at boot in production) and a clean state. */
export function resetClientBuildForTests(own: string | null): void {
  ownBuildId = own;
  staleFor = null;
  reloading = false;
  stopHiddenRetry();
}

type HealthReading = { up: boolean; servedBuild: string | null };

/**
 * A probe answers within this or counts as down: a reload decided long after its trigger (a
 * server busy rebuilding caches) could land under a form the user started filling meanwhile.
 */
const HEALTH_PROBE_TIMEOUT_MS = 3_000;

let probeInFlight: Promise<HealthReading> | null = null;
let reloading = false;

async function readHealth(): Promise<HealthReading> {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/api/health`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
  } catch {
    // Infrastructure: a server that cannot be reached (or does not answer in time) is down.
    return { up: false, servedBuild: null };
  }
  if (res.status !== 200) return { up: false, servedBuild: null };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { up: false, servedBuild: null };
  }
  if (body == null || typeof body !== "object" || (body as { ok?: unknown }).ok !== true) {
    return { up: false, servedBuild: null };
  }
  const build = (body as { client_build?: unknown }).client_build;
  return { up: true, servedBuild: typeof build === "string" ? build : null };
}

/** One probe at a time: callers while it is in flight share its answer. */
function probeServer(): Promise<HealthReading> {
  probeInFlight ??= readHealth().finally(() => {
    probeInFlight = null;
  });
  return probeInFlight;
}

/**
 * Probe the server; when it is up and this tab is still stale for the build it serves, reload
 * onto it. Resolves to whether the server answered (so a caller can retry when it did not).
 */
async function reloadIfServerUp(): Promise<boolean> {
  if (staleFor == null || reloading) return true;
  const health = await probeServer();
  if (!health.up) return false;
  if (health.servedBuild != null) {
    if (health.servedBuild === ownBuildId) {
      staleFor = null;
      return true;
    }
    if (readReloadedFor() === health.servedBuild) {
      console.warn(
        `nw-tracker: the server serves client build «${health.servedBuild}» but this tab still loaded «${ownBuildId}» after reloading for it; not reloading again`
      );
      staleFor = null;
      return true;
    }
    staleFor = health.servedBuild;
  }
  if (staleFor == null || reloading) return true;
  reloading = true;
  try {
    sessionStorage.setItem(RELOADED_FOR_KEY, staleFor);
  } catch {
    // Without sessionStorage the guard against a reload loop is lost; reloading is still right.
  }
  window.location.reload();
  return true;
}

const HIDDEN_RETRY_FIRST_MS = 2_000;
const HIDDEN_RETRY_MAX_MS = 30_000;
let hiddenRetryTimer: ReturnType<typeof setTimeout> | null = null;

export function stopHiddenRetry(): void {
  if (hiddenRetryTimer != null) clearTimeout(hiddenRetryTimer);
  hiddenRetryTimer = null;
}

/** Probe now and, while the tab stays hidden and the server is down, again with a growing gap. */
export function reloadStaleTabWhenHidden(delayMs = HIDDEN_RETRY_FIRST_MS): void {
  stopHiddenRetry();
  void reloadIfServerUp().then((answered) => {
    if (answered || staleFor == null || document.visibilityState !== "hidden") return;
    hiddenRetryTimer = setTimeout(() => {
      hiddenRetryTimer = null;
      if (document.visibilityState === "hidden") reloadStaleTabWhenHidden(Math.min(delayMs * 2, HIDDEN_RETRY_MAX_MS));
    }, delayMs);
  });
}

/** An in-app navigation happened: probe once and reload if the server is up. */
export function reloadStaleTabOnNavigation(): void {
  void reloadIfServerUp();
}

/**
 * A read (GET) this stale tab sent failed (an error response, or none at all): the server it
 * reached likely answers a shape this client cannot use, or is mid-restart. Fire one health
 * probe and reload if the server is up. A failed write keeps its error (the form stays; a
 * breaking change is refused by the API version instead).
 */
export function reloadStaleTabAfterFailedRead(): void {
  if (staleFor == null) return;
  void reloadIfServerUp();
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

/** Mount once inside the router: reloads a stale tab on navigation or when it is hidden, if the server is up. */
export function useReloadOnNewClientBuild(): void {
  const location = useLocation();
  const current = `${location.pathname}${location.search}`;
  const previous = useRef(current);
  // The navigation reload probes /api/health before reloading a stale tab; it is not a data fetch.
  // react-doctor-disable-next-line react-doctor/no-fetch-in-effect
  useEffect(() => {
    if (previous.current === current) return;
    previous.current = current;
    reloadStaleTabOnNavigation();
  }, [current]);
  // Visibility handler of the health-probed reload: the probe is the point, not data fetching.
  // react-doctor-disable-next-line react-doctor/no-fetch-in-effect
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") reloadStaleTabWhenHidden();
      else stopHiddenRetry();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stopHiddenRetry();
    };
  }, []);
}
