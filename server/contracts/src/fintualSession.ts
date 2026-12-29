/**
 * Fintual's web session: the one way ingest is signed in there (the server never is). A sign-in in Chrome
 * (`fetch:fintual-session`, `ingest/src/fintual/session.ts`) leaves the site's login cookies in one
 * Keychain item as `name=value; …`; each command that reads the site sends it to `/gql/` and renews it here.
 *
 * What the site does, seen in a signed-in browser and in its public web bundle (2026-12-24):
 * - `monolith_token` is what a request is let in by, and lives five minutes;
 * - when `/gql/` answers 401 the page sends `POST /abff/auth/refresh` with its cookies, once however
 *   many requests wait for it, and repeats the request once. That answer 401 is an ended session;
 * - `auth_refresh_token` is what renews, and lives seven days; each renewal sets a new one with seven
 *   more, so a session in use does not end by age. The old one may stop working, so the cookies an
 *   answer sets are kept before anything else is sent.
 *
 * No password is ever sent from here: an ended session is {@link FintualSignInNeededError}, and
 * ingest's own sign-in (`ingest/src/fintual/signInGate.ts`) or a person's replaces it.
 */

export const FINTUAL_GQL_URL = "https://fintual.cl/gql/";
export const FINTUAL_REFRESH_URL = "https://fintual.cl/abff/auth/refresh";

/** The Keychain item the session is kept in. */
export const FINTUAL_SESSION_KEYCHAIN = { service: "nw-tracker-fintual-session", account: "cookie" } as const;
export const FINTUAL_SESSION_COMMAND = "npm run fetch:fintual-session -w nw-tracker-ingest";

export const FINTUAL_ACCESS_COOKIE = "monolith_token";
export const FINTUAL_REFRESH_COOKIE = "auth_refresh_token";
/**
 * The login cookies a browser sends to `/gql/`. The two `*_service_jwt` ones are left out: they
 * belong to other paths of the site, and with them the item is longer than `security -i` takes.
 */
const SESSION_COOKIES: readonly string[] = [FINTUAL_REFRESH_COOKIE, FINTUAL_ACCESS_COOKIE, "uid", "email"];

/** The cookie of sessions copied by hand before the site changed its login; a value with no name is one of those. */
const LEGACY_COOKIE = "_fintual_session_cookie";

export type FintualCookie = { name: string; value: string };

/** Nobody is signed in to Fintual any more (or ever was): only a new sign-in helps. */
export class FintualSignInNeededError extends Error {
  override name = "FintualSignInNeededError";
  constructor(readonly reason: string) {
    super(`${reason}. Sign in with \`${FINTUAL_SESSION_COMMAND}\`.`);
  }
}

/** A stored session as a `Cookie` header: `name=value` pairs as they are, a bare value under the old cookie's name. */
export function fintualCookieHeader(stored: string): string {
  const text = stored.trim().replace(/^["']|["']$/g, "");
  // Refused here: `fetch` repeats a header value it cannot send in its error.
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error("The Fintual session kept here has a line break or another control character: it cannot be sent");
  return text === "" || text.includes("=") ? text : `${LEGACY_COOKIE}=${text}`;
}

function parseCookies(header: string): FintualCookie[] {
  return header.split(";").flatMap((pair) => {
    const at = pair.indexOf("=");
    return at <= 0 ? [] : [{ name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim() }];
  });
}

const cookieValue = (header: string, name: string): string | null => parseCookies(header).find((c) => c.name === name)?.value || null;

/** The session to keep out of a browser's cookies, or null when the cookie that lets a request in is not among them. */
export function fintualSessionFromCookies(cookies: readonly FintualCookie[]): string | null {
  const kept = SESSION_COOKIES.flatMap((name) => cookies.find((c) => c.name === name && c.value !== "") ?? []);
  return kept.some((c) => c.name === FINTUAL_ACCESS_COOKIE) ? kept.map((c) => `${c.name}=${c.value}`).join("; ") : null;
}

/** The header with the login cookies of `setCookies` (`Set-Cookie` lines) in place of its own. */
function withSetCookies(header: string, setCookies: readonly string[]): string {
  const set = setCookies.flatMap((line) => parseCookies(line.split(";")[0] ?? "")).filter((c) => SESSION_COOKIES.includes(c.name) && c.value !== "");
  const kept = parseCookies(header).filter((c) => !set.some((s) => s.name === c.name));
  return [...kept, ...set].map((c) => `${c.name}=${c.value}`).join("; ");
}

/** Sent before it runs out, so a request does not arrive with a token that ended on the way. */
const EXPIRY_MARGIN_MS = 15_000;

/** Whether the access token's own `exp` has passed. A token that states none is tried: the site answers 401 to an ended one. */
function accessTokenEnded(header: string, now: Date): boolean {
  const token = cookieValue(header, FINTUAL_ACCESS_COOKIE);
  if (token === null) return true;
  try {
    // json-ok: only a number under «exp» is used
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown } | null;
    return typeof claims?.exp === "number" && claims.exp * 1000 - EXPIRY_MARGIN_MS <= now.getTime();
  } catch {
    return false;
  }
}

export type FintualSessionStore = {
  /** The session as kept now, or null when nobody signed in. */
  read(): string | null;
  /** Keep a renewed session; null where the session is not ours to rewrite (a value a person put in `.env`). */
  write: ((session: string) => void) | null;
};

export type FintualSessionDeps = {
  store: FintualSessionStore;
  /** Sends the renewal. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

const REFRESH_TIMEOUT_MS = 30_000;
/** How long the other process may take to keep the session it has just renewed. */
const OTHER_PROCESS_MS = 2_000;

export type FintualSession = {
  /**
   * The answer to `request`, sent with the session's cookies: renewed first when they have run out,
   * and once more after a 401. Throws {@link FintualSignInNeededError} when nobody is signed in.
   */
  send(request: (cookie: string) => Promise<Response>): Promise<Response>;
};

/**
 * One per process: its requests share one renewal. The other process renews the same item on its
 * own, so a refused renewal looks at the item again before the session is called ended.
 */
export function fintualSession(deps: FintualSessionDeps): FintualSession {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let renewing: Promise<string> | null = null;

  const read = (): string => {
    const stored = deps.store.read();
    if (stored === null || stored.trim() === "") throw new FintualSignInNeededError("No Fintual session is kept here: nobody has signed in");
    return fintualCookieHeader(stored);
  };

  const renew = async (used: string): Promise<string> => {
    const kept = read();
    if (kept !== used && !accessTokenEnded(kept, now())) return kept;
    const res = await deps.fetch(FINTUAL_REFRESH_URL, {
      method: "POST",
      headers: { Accept: "application/json", Origin: "https://fintual.cl", Referer: "https://fintual.cl/f/home/", Cookie: kept },
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    await res.text();
    if (res.status === 401) {
      await sleep(OTHER_PROCESS_MS);
      const again = read();
      if (again !== kept) return again;
      throw new FintualSignInNeededError("The Fintual session has ended: Fintual refused to renew it (HTTP 401)");
    }
    if (!res.ok) throw new Error(`Fintual session renewal: HTTP ${res.status}`);
    const renewed = withSetCookies(kept, res.headers.getSetCookie());
    if (cookieValue(renewed, FINTUAL_ACCESS_COOKIE) === cookieValue(kept, FINTUAL_ACCESS_COOKIE)) {
      throw new Error(`Fintual session renewal: HTTP ${res.status} without a new ${FINTUAL_ACCESS_COOKIE}`);
    }
    deps.store.write?.(renewed);
    return renewed;
  };

  const renewable = (cookie: string): boolean => deps.store.write !== null && cookieValue(cookie, FINTUAL_REFRESH_COOKIE) !== null;
  const renewOnce = (used: string): Promise<string> => (renewing ??= renew(used).finally(() => (renewing = null)));

  return {
    async send(request) {
      let cookie = read();
      if (renewable(cookie) && accessTokenEnded(cookie, now())) cookie = await renewOnce(cookie);
      const res = await request(cookie);
      if (res.status !== 401) return res;
      if (!renewable(cookie)) {
        throw new FintualSignInNeededError(
          deps.store.write === null
            ? "The Fintual session in the root .env (FINTUAL_COOKIE) has ended (HTTP 401): delete that line, it is read before the one a sign-in keeps"
            : "The Fintual session has ended (HTTP 401) and holds nothing to renew it with"
        );
      }
      await res.text();
      const second = await request(await renewOnce(cookie));
      if (second.status === 401) throw new FintualSignInNeededError("The Fintual session was renewed and still refused (HTTP 401)");
      return second;
    },
  };
}
