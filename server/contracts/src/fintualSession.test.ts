/** The shared Fintual session, over a fake site: synthetic tokens, no network. */
import { describe, expect, it } from "vitest";
import { keychainStoreCommand } from "./formats/keychainSecret.js";
import {
  FINTUAL_REFRESH_URL,
  FINTUAL_SESSION_KEYCHAIN,
  FintualSignInNeededError,
  fintualCookieHeader,
  fintualSession,
  fintualSessionFromCookies,
} from "./fintualSession.js";

const NOW = new Date("2030-01-16T12:00:00Z");
const jwt = (label: string, livesS: number): string =>
  `h.${Buffer.from(JSON.stringify({ sub: label, exp: NOW.getTime() / 1000 + livesS })).toString("base64url")}.s`;
const FRESH = jwt("a", 300);
const ENDED = jwt("a", -60);
const RENEWED = jwt("b", 300);
const session = (access: string, refresh = "r1"): string => `auth_refresh_token=${refresh}; monolith_token=${access}; uid=7`;

/** The site: `accepts` are the access tokens it lets in; a renewal answers `refresh(cookie)`. */
function site(stored: string | null, opts: { accepts?: string[]; refresh?: (cookie: string) => Response; writable?: boolean } = {}) {
  const state = { stored, sent: [] as string[], renewals: 0, slept: 0 };
  const renewedAnswer = () =>
    new Response("{}", {
      headers: [
        ["Set-Cookie", `monolith_token=${RENEWED}; Path=/; HttpOnly; Max-Age=300`],
        ["Set-Cookie", "auth_refresh_token=r2; Path=/; HttpOnly"],
        ["Set-Cookie", "_ga=x; Path=/"],
      ],
    });
  const shared = fintualSession({
    store: { read: () => state.stored, write: opts.writable === false ? null : (value) => void (state.stored = value) },
    fetch: async (url, init) => {
      expect(url).toBe(FINTUAL_REFRESH_URL);
      expect(init.method).toBe("POST");
      state.renewals += 1;
      return (opts.refresh ?? renewedAnswer)((init.headers as Record<string, string>).Cookie ?? "");
    },
    now: () => NOW,
    sleep: async (ms) => void (state.slept += ms),
  });
  const request = async (cookie: string): Promise<Response> => {
    state.sent.push(cookie);
    const ok = (opts.accepts ?? [FRESH, RENEWED]).some((token) => cookie.includes(token));
    return new Response("{}", { status: ok ? 200 : 401 });
  };
  return { state, send: () => shared.send(request) };
}

describe("fintualSession", () => {
  it("sends the kept session as it is while it lasts", async () => {
    const { state, send } = site(session(FRESH));
    expect((await send()).status).toBe(200);
    expect(state).toMatchObject({ sent: [session(FRESH)], renewals: 0, stored: session(FRESH) });
  });

  it("renews one that ran out before sending, and keeps every login cookie the answer sets", async () => {
    const { state, send } = site(session(ENDED));
    expect((await send()).status).toBe(200);
    expect(state.sent).toEqual([state.stored]);
    expect(state.stored).toBe(`uid=7; monolith_token=${RENEWED}; auth_refresh_token=r2`);
  });

  it("renews after a 401 and sends once more; still refused, it is an ended session", async () => {
    const opaque = site(session("opaque"));
    expect((await opaque.send()).status).toBe(200);
    expect(opaque.state).toMatchObject({ renewals: 1 });
    expect(opaque.state.sent).toHaveLength(2);

    const refused = site(session(FRESH), { accepts: [] });
    await expect(refused.send()).rejects.toThrow(FintualSignInNeededError);
    expect(refused.state.sent).toHaveLength(2);
    expect(refused.state.renewals).toBe(1);
  });

  it("renews once for requests that wait together", async () => {
    const { state, send } = site(session("opaque"));
    await Promise.all([send(), send(), send()]);
    expect(state.renewals).toBe(1);
  });

  it("takes the session the other process renewed when its own renewal is refused", async () => {
    const fake = site(session(ENDED), {
      refresh: () => {
        fake.state.stored = session(RENEWED, "r2");
        return new Response("", { status: 401 });
      },
    });
    expect((await fake.send()).status).toBe(200);
    expect(fake.state.sent).toEqual([session(RENEWED, "r2")]);
  });

  it("reads what is kept on every send, so a session the other process renewed is never renewed from the old one", async () => {
    const { state, send } = site(session(FRESH));
    await send();
    state.stored = session(RENEWED, "r2");
    await send();
    const refreshed: string[] = [];
    const later = site(session(FRESH), { refresh: (cookie) => (refreshed.push(cookie), new Response("", { status: 503 })) });
    await later.send();
    later.state.stored = session(ENDED, "r3");
    await expect(later.send()).rejects.toThrow(/HTTP 503/);
    expect(state.sent).toEqual([session(FRESH), session(RENEWED, "r2")]);
    expect(refreshed).toEqual([session(ENDED, "r3")]);
  });

  it("names the sign-in command when nobody signed in, or Fintual refuses the renewal", async () => {
    await expect(site(null).send()).rejects.toThrow(/nobody has signed in\. Sign in with `npm run fetch:fintual-session -w nw-tracker-ingest`/);
    const ended = site(session(ENDED), { refresh: () => new Response("", { status: 401 }) });
    await expect(ended.send()).rejects.toThrow(FintualSignInNeededError);
    expect(ended.state).toMatchObject({ sent: [], stored: session(ENDED) });
  });

  it("does not call a session ended for a renewal that failed or set no new token, and prints no value", async () => {
    for (const answer of [new Response("", { status: 503 }), new Response("", { status: 404 }), new Response("{}")]) {
      const error: unknown = await site(session(ENDED), { refresh: () => answer }).send().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(FintualSignInNeededError);
      expect(String(error)).toMatch(/Fintual session renewal: HTTP/);
      expect(String(error)).not.toContain(ENDED);
    }
  });

  it("never renews a session a person put in .env, nor one from the old login", async () => {
    const env = site(session(ENDED), { writable: false });
    await expect(env.send()).rejects.toThrow(/FINTUAL_COOKIE.*delete that line/);
    const old = site("bare-value");
    await expect(old.send()).rejects.toThrow(/holds nothing to renew it with/);
    expect(old.state.sent).toEqual(["_fintual_session_cookie=bare-value"]);
    expect(env.state.renewals + old.state.renewals).toBe(0);
  });
});

describe("the session's cookies", () => {
  it("are the login cookies of /gql/, and none without the one that lets a request in", () => {
    const jar = [
      { name: "_ga", value: "x" },
      { name: "monolith_token", value: "m" },
      { name: "intracom_service_jwt", value: "j" },
      { name: "auth_refresh_token", value: "r" },
      { name: "uid", value: "7" },
    ];
    expect(fintualSessionFromCookies(jar)).toBe("auth_refresh_token=r; monolith_token=m; uid=7");
    expect(fintualSessionFromCookies(jar.filter((c) => c.name !== "monolith_token"))).toBeNull();
  });

  it("fit one Keychain command at the lengths the site uses, with room", () => {
    const kept = fintualSessionFromCookies([
      { name: "auth_refresh_token", value: "r".repeat(60) },
      { name: "monolith_token", value: "m".repeat(1200) },
      { name: "uid", value: "1".repeat(20) },
      { name: "email", value: "e".repeat(80) },
    ]);
    expect(() => keychainStoreCommand(FINTUAL_SESSION_KEYCHAIN.service, FINTUAL_SESSION_KEYCHAIN.account, kept ?? "")).not.toThrow();
  });

  it("are read as a header in either form a person pasted", () => {
    expect(fintualCookieHeader('"a=1; b=2"')).toBe("a=1; b=2");
    expect(fintualCookieHeader("value")).toBe("_fintual_session_cookie=value");
    // Refused without repeating the value.
    expect(() => fintualCookieHeader("a=secret\nb=2")).toThrow(/^(?!.*secret).*control character/);
  });
});
