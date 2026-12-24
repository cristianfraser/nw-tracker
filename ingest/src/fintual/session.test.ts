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
    expect(events).toEqual(["open", "form me@example.com 10", "probe cookie-value"]);
  });

  it("sends no password when the browser is still signed in", async () => {
    const { deps, events } = fakeSite(["app"], 0);
    expect(await signInToFintual(CREDS, deps)).toEqual({ cookie: "cookie-value", passwordSent: false });
    expect(events).toEqual(["open", "probe cookie-value"]);
  });

  it("types a one-time code once when the page asks for one", async () => {
    const { deps, events } = fakeSite(["form", "code", "code", "app"], 4);
    await signInToFintual(CREDS, deps);
    expect(events).toEqual(["open", "form me@example.com 10", "code 123456", "probe cookie-value"]);
  });

  it("does not take a visitor's cookie for a session: it waits until a request with it is answered", async () => {
    const { deps, events } = fakeSite(["app"], 3);
    await signInToFintual(CREDS, deps);
    expect(events.filter((e) => e.startsWith("probe"))).toHaveLength(3);
  });

  it("never sends the password a second time, and says the form is still there", async () => {
    const { deps, events } = fakeSite(["form"], 99);
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow(/did not finish within 10 s: the sign-in form is still shown after the password was sent once/);
    expect(events.filter((e) => e.startsWith("form"))).toHaveLength(1);
  });

  it("gives up on a refused code and on a page it does not recognise, with the reason", async () => {
    await expect(signInToFintual(CREDS, fakeSite(["form", "code"], 99).deps)).rejects.toThrow(/the code field is still shown/);
    await expect(signInToFintual(CREDS, fakeSite(["unknown"], 99).deps)).rejects.toThrow(/neither the sign-in form nor the app/);
    await expect(signInToFintual(CREDS, fakeSite(["app"], 99).deps)).rejects.toThrow(/not answered as signed in/);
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
