import { describe, expect, it } from "vitest";
import { fintualSessionCookie } from "./gql.js";
import { signInToFintual, type FintualPageState, type FintualSignInDeps } from "./session.js";

const CREDS = { email: "me@example.com", password: "typed-pass" };

/**
 * A sign-in page that shows `states` in turn (the last one stays), with a clock that only `sleep`
 * moves. The cookie exists from the first load, as a visitor's does; `signedInFrom` is the number of
 * states after which a request with it is answered as signed in.
 */
function fakeSite(states: FintualPageState[], signedInFrom: number) {
  const events: string[] = [];
  let reads = 0;
  let clock = 0;
  const deps: FintualSignInDeps = {
    page: {
      open: async () => void events.push("open"),
      state: async () => states[Math.min(reads++, states.length - 1)] ?? "unknown",
      submitCredentials: async (email, password) => void events.push(`form ${email} ${password.length}`),
      submitCode: async (code) => void events.push(`code ${code}`),
      sessionCookie: async () => "cookie-value",
    },
    probe: async (cookie) => {
      events.push(`probe ${cookie}`);
      return reads >= signedInFrom;
    },
    code: async () => "123456",
    sleep: async (ms) => void (clock += ms),
    now: () => new Date(clock),
    log: () => undefined,
    timeoutMs: 10_000,
    pollMs: 1_000,
  };
  return { deps, events };
}

describe("signInToFintual", () => {
  it("sends the form once and is done when the app answers as signed in", async () => {
    const { deps, events } = fakeSite(["unknown", "form", "form", "unknown", "app"], 5);
    expect(await signInToFintual(CREDS, deps)).toEqual({ cookie: "cookie-value", passwordSent: true });
    expect(events.filter((e) => !e.startsWith("probe"))).toEqual(["open", "form me@example.com 10"]);
  });

  it("sends no password when the browser is still signed in", async () => {
    const { deps, events } = fakeSite(["app"], 0);
    expect(await signInToFintual(CREDS, deps)).toEqual({ cookie: "cookie-value", passwordSent: false });
    expect(events).toEqual(["open", "probe cookie-value"]);
  });

  it("types a one-time code once when the page asks for one", async () => {
    const { deps, events } = fakeSite(["form", "code", "code", "code", "app"], 5);
    await signInToFintual(CREDS, deps);
    expect(events.filter((e) => !e.startsWith("probe"))).toEqual(["open", "form me@example.com 10", "code 123456"]);
  });

  it("does not take a visitor's cookie for a session: it waits until a request with it is answered", async () => {
    const { deps, events } = fakeSite(["app"], 3);
    await signInToFintual(CREDS, deps);
    expect(events.filter((e) => e.startsWith("probe"))).toHaveLength(3);
  });

  it("never sends the password a second time, and says the form is still there", async () => {
    const { deps, events } = fakeSite(["form"], 99);
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow(/waited 10 s for the sign-in form to go away: it is still shown after the password was sent once/);
    expect(events.filter((e) => e.startsWith("form"))).toHaveLength(1);
  });

  it("gives up on a refused code and on a page it does not recognise, with the reason", async () => {
    await expect(signInToFintual(CREDS, fakeSite(["form", "code"], 99).deps)).rejects.toThrow(/the code field to go away/);
    await expect(signInToFintual(CREDS, fakeSite(["unknown"], 99).deps)).rejects.toThrow(/the page shows neither/);
    await expect(signInToFintual(CREDS, fakeSite(["app"], 99).deps)).rejects.toThrow(/not answered as signed in/);
  });
});

/**
 * A page a person can act on: `view` and `signedIn` are what the browser shows now. A code prompt
 * that stays open until it is answered or withdrawn.
 */
function livePage(view: FintualPageState, signedIn = false) {
  const site = { view, signedIn };
  const events: string[] = [];
  const logs: string[] = [];
  let clock = 0;
  /** Run at each sleep: what the person does in the window meanwhile. */
  let onSleep: () => void = () => {};
  const deps: FintualSignInDeps = {
    page: {
      open: async () => {},
      state: async () => site.view,
      submitCredentials: async () => void (events.push("form"), (site.view = "code")),
      submitCode: async (code) => void (events.push(`code ${code}`), (site.view = "app"), (site.signedIn = true)),
      sessionCookie: async () => (site.signedIn ? "session-cookie" : "visitor-cookie"),
    },
    probe: async (cookie) => cookie === "session-cookie",
    code: (_requestedAt, signal) =>
      new Promise((_resolve, reject) => {
        events.push("asked");
        signal.addEventListener("abort", () => {
          events.push("withdrawn");
          reject(new Error("aborted"));
        });
      }),
    sleep: async (ms) => {
      clock += ms;
      onSleep();
    },
    now: () => new Date(clock),
    log: (line) => void logs.push(line),
    timeoutMs: 10_000,
    pollMs: 1_000,
  };
  return { deps, events, logs, site, whenIdle: (run: () => void) => void (onSleep = run) };
}

describe("signInToFintual with a person at the window", () => {
  it("withdraws its question when the code is typed in the window, and reads the session", async () => {
    const { deps, events, site, whenIdle } = livePage("form");
    let sleeps = 0;
    whenIdle(() => {
      if (++sleeps === 3) Object.assign(site, { view: "app", signedIn: true });
    });
    expect(await signInToFintual(CREDS, deps)).toEqual({ cookie: "session-cookie", passwordSent: true });
    expect(events).toEqual(["form", "asked", "withdrawn"]);
  });

  it("sends nothing to a browser already signed in, even where a password field is visible", async () => {
    const { deps, events } = livePage("form", true);
    expect(await signInToFintual(CREDS, deps)).toEqual({ cookie: "session-cookie", passwordSent: false });
    expect(events).toEqual([]);
  });

  it("types the code the terminal gives", async () => {
    const { deps, events } = livePage("form");
    deps.code = async () => "654321";
    await signInToFintual(CREDS, deps);
    expect(events).toEqual(["form", "code 654321"]);
  });

  it("names the code when nobody gives one, and withdraws the question", async () => {
    const { deps, events } = livePage("form");
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow(/waited 10 s for the one-time code/);
    expect(events).toEqual(["form", "asked", "withdrawn"]);
  });

  it("goes on when a field is gone before it could be filled, and keeps what was typed out of the error", async () => {
    const gone = livePage("form");
    gone.deps.code = async () => "654321";
    gone.deps.page.submitCode = async () => {
      Object.assign(gone.site, { view: "app", signedIn: true });
      throw new Error("locator.fill: Timeout");
    };
    expect((await signInToFintual(CREDS, gone.deps)).passwordSent).toBe(true);

    const broken = livePage("form");
    broken.deps.code = async () => "654321";
    broken.deps.page.submitCode = async () => {
      throw new Error('locator.fill: Timeout 30000ms exceeded.\n  - fill("654321")');
    };
    const error = await signInToFintual(CREDS, broken.deps).catch((err: unknown) => String(err));
    expect(error).toMatch(/typing the code failed: locator\.fill: Timeout/);
    expect(error).not.toContain("654321");
  });

  it("logs what it waits for once, never the cookie", async () => {
    const { deps, logs } = livePage("app");
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow(/not answered as signed in/);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("cookie-value");
  });
});

describe("fintualSessionCookie", () => {
  const withEnv = (value: string | undefined, run: () => void): void => {
    const before = process.env.FINTUAL_COOKIE;
    // Set even when empty: the root .env is loaded without overriding what the environment already names.
    process.env.FINTUAL_COOKIE = value ?? "";
    try {
      run();
    } finally {
      if (before === undefined) delete process.env.FINTUAL_COOKIE;
      else process.env.FINTUAL_COOKIE = before;
    }
  };

  it("is the Keychain's cookie, as the header the site expects", () => {
    withEnv(undefined, () => expect(fintualSessionCookie(() => "stored-value")).toBe("_fintual_session_cookie=stored-value"));
  });

  it("reads .env's FINTUAL_COOKIE first while it is set, in either form", () => {
    const never = (): string => {
      throw new Error("the Keychain was read");
    };
    withEnv("env-value", () => expect(fintualSessionCookie(never)).toBe("_fintual_session_cookie=env-value"));
    withEnv('"a=1; b=2"', () => expect(fintualSessionCookie(never)).toBe("a=1; b=2"));
  });

  it("names the sign-in command when there is no session anywhere", () => {
    withEnv(undefined, () => expect(() => fintualSessionCookie(() => null)).toThrow(/npm run fetch:fintual-session -w nw-tracker-ingest/));
  });
});
