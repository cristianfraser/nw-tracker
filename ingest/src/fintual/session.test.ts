import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FintualSignInNeededError, type FintualSession } from "nw-tracker-contracts/fintualSession";
import { fintualSessionStore, signedInAgainWhenEnded } from "./gql.js";
import { signInToFintual, type FintualPageState, type FintualSignInDeps } from "./session.js";

const CREDS = { email: "me@example.com", password: "typed-pass" };

/**
 * A sign-in page that shows `states` in turn (the last one stays), with a clock that only `sleep`
 * moves. The session exists from the first load; `signedInFrom` is the number of
 * states after which a request with it is answered as signed in.
 */
function fakeSite(states: FintualPageState[], signedInFrom: number) {
  const events: string[] = [];
  let reads = 0;
  let clock = 0;
  const deps: FintualSignInDeps = {
    page: {
      open: async () => void events.push("open"),
      openSignIn: async () => void events.push("open sign-in"),
      state: async () => states[Math.min(reads++, states.length - 1)] ?? "unknown",
      submitCredentials: async (email, password) => void events.push(`form ${email} ${password.length}`),
      submitCode: async (code) => void events.push(`code ${code}`),
      session: async () => "cookie-value",
      cookieNames: async () => ["_ga", "monolith_token"],
    },
    probe: async (cookie) => {
      events.push(`probe ${cookie}`);
      return reads >= signedInFrom;
    },
    attended: false,
    assertCodeReadable: async () => undefined,
    code: async () => "123456",
    sleep: async (ms) => void (clock += ms),
    now: () => new Date(clock),
    log: () => undefined,
    timeoutMs: 10_000,
    settleMs: 4_000,
    pollMs: 1_000,
  };
  return { deps, events };
}

describe("signInToFintual", () => {
  it("sends the form once and is done when the app answers as signed in", async () => {
    const { deps, events } = fakeSite(["unknown", "form", "form", "unknown", "app"], 5);
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "cookie-value", passwordSent: true });
    expect(events.filter((e) => !e.startsWith("probe"))).toEqual(["open", "form me@example.com 10"]);
  });

  it("sends no password when the browser is still signed in", async () => {
    const { deps, events } = fakeSite(["app"], 0);
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "cookie-value", passwordSent: false });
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
    await expect(signInToFintual(CREDS, fakeSite(["form"], 99).deps)).rejects.toMatchObject({
      reason: "password_refused",
      failureClass: { class: "needs_owner", kind: "credentials_rejected" },
    });
  });

  it("sends no password where the code could not be read", async () => {
    const { deps, events } = fakeSite(["form"], 99);
    deps.assertCodeReadable = async () => {
      throw new Error("no mail here");
    };
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow("no mail here");
    expect(events.filter((e) => e.startsWith("form"))).toEqual([]);
  });

  it("gives up on a refused code and on a page it does not recognise, with the reason", async () => {
    await expect(signInToFintual(CREDS, fakeSite(["form", "code"], 99).deps)).rejects.toMatchObject({ reason: "code_refused", message: expect.stringMatching(/still asks after the code from the mail was typed once/) as string });
    await expect(signInToFintual(CREDS, fakeSite(["unknown"], 99).deps)).rejects.toThrow(/the page shows neither/);
    await expect(signInToFintual(CREDS, fakeSite(["app"], 99).deps)).rejects.toThrow(/not answered as signed in/);
  });
});

/**
 * A page a person can act on: `view` and `signedIn` are what the browser shows now. The wait for
 * the code stays open until it is withdrawn.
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
      openSignIn: async () => void (events.push("open sign-in"), (site.view = "form")),
      state: async () => site.view,
      submitCredentials: async () => void (events.push("form"), (site.view = "code")),
      submitCode: async (code) => void (events.push(`code ${code}`), (site.view = "app"), (site.signedIn = true)),
      session: async () => (site.signedIn ? "session-cookie" : null),
      cookieNames: async () => ["_ga", "uid"],
    },
    probe: async (cookie) => cookie === "session-cookie",
    attended: false,
    assertCodeReadable: async () => undefined,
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
    settleMs: 4_000,
    pollMs: 1_000,
  };
  return { deps, events, logs, site, whenIdle: (run: () => void) => void (onSleep = run) };
}

describe("signInToFintual with a person at the window", () => {
  it("ends its wait for the mail when the code is typed in the window, and reads the session", async () => {
    const { deps, events, site, whenIdle } = livePage("form");
    let sleeps = 0;
    whenIdle(() => {
      if (++sleeps === 3) Object.assign(site, { view: "app", signedIn: true });
    });
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "session-cookie", passwordSent: true });
    expect(events).toEqual(["form", "asked", "withdrawn"]);
  });

  it("when the mail cannot be read, leaves an attended window open for the code, and says why only at the end", async () => {
    const typed = livePage("form");
    Object.assign(typed.deps, { attended: true, code: async () => Promise.reject(new Error("no inbox could be read")) });
    let sleeps = 0;
    typed.whenIdle(() => void (++sleeps === 4 && Object.assign(typed.site, { view: "app", signedIn: true })));
    expect((await signInToFintual(CREDS, typed.deps)).passwordSent).toBe(true);
    expect(typed.logs.filter((l) => l.includes("no inbox could be read"))).toHaveLength(1);

    for (const [attended, waited] of [[true, 10_000], [false, 0]] as const) {
      const { deps } = livePage("form");
      Object.assign(deps, { attended, code: async () => Promise.reject(new Error("no inbox could be read")) });
      await expect(signInToFintual(CREDS, deps)).rejects.toThrow("no inbox could be read");
      expect(deps.now().getTime()).toBeGreaterThanOrEqual(waited);
      if (!attended) expect(deps.now().getTime()).toBeLessThan(5_000);
    }
  });

  it("sends nothing to a browser already signed in, even where a password field is visible", async () => {
    const { deps, events } = livePage("form", true);
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "session-cookie", passwordSent: false });
    expect(events).toEqual([]);
  });

  it("types the code read from the mail", async () => {
    const { deps, events } = livePage("form");
    deps.code = async () => "654321";
    await signInToFintual(CREDS, deps);
    expect(events).toEqual(["form", "code 654321"]);
  });

  it("asks for a code mailed since before the form was sent, however long the send took", async () => {
    const { deps } = livePage("form");
    const submit = deps.page.submitCredentials;
    deps.page.submitCredentials = async (email, password) => {
      await deps.sleep(5_000);
      await submit(email, password);
    };
    let asked: Date | null = null;
    deps.code = async (requestedAt) => {
      asked = requestedAt;
      return "654321";
    };
    await signInToFintual(CREDS, deps);
    expect(asked).toEqual(new Date(0));
  });

  it("names the code when none is read, and ends the wait", async () => {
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
});

describe("a page of the app without a session", () => {
  const passwords = (events: string[]) => events.filter((e) => e.startsWith("form")).length;

  it("fails soon after the sign-in, naming the cookies the browser holds and never a value", async () => {
    const { deps, events, logs, site } = livePage("form");
    deps.code = async () => "654321";
    deps.page.submitCode = async () => void (site.view = "app");
    const started = deps.now().getTime();
    const error = await signInToFintual(CREDS, deps).catch((err: unknown) => String(err));
    expect(error).toMatch(/after 4 s no session cookie found: the browser holds _ga, uid, not monolith_token/);
    expect(deps.now().getTime() - started).toBeLessThan(10_000);
    expect(passwords(events)).toBe(1);
    expect(logs.filter((l) => l.includes("no session cookie found"))).toHaveLength(1);
  });

  it("says so when it holds one Fintual does not take, asked about a few times only", async () => {
    const { deps, events } = fakeSite(["form", "app"], 99);
    const logs: string[] = [];
    deps.log = (line) => void logs.push(line);
    await expect(signInToFintual(CREDS, deps)).rejects.toThrow(/after 4 s a request with the browser's session is not answered as signed in/);
    expect(logs.join("\n")).not.toContain("cookie-value");
    expect(events.filter((e) => e.startsWith("probe"))).toHaveLength(3);
  });

  it("waits for the app to renew what an earlier sign-in left, and sends no password", async () => {
    const { deps, events, site, whenIdle } = livePage("app");
    let sleeps = 0;
    whenIdle(() => void (++sleeps === 2 && (site.signedIn = true)));
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "session-cookie", passwordSent: false });
    expect(events).toEqual([]);
  });

  it("asks for the form once when the app does not renew it, and sends the password once", async () => {
    const { deps, events } = livePage("app");
    deps.code = async () => "654321";
    expect(await signInToFintual(CREDS, deps)).toEqual({ session: "session-cookie", passwordSent: true });
    expect(events).toEqual(["open sign-in", "form", "code 654321"]);
  });
});

describe("signedInAgainWhenEnded", () => {
  /** A session that has ended until `signIn` runs. */
  function ended(stored: string | null, opts: { env?: boolean; stays?: boolean } = {}) {
    let signedIn = false;
    let signIns = 0;
    const session: FintualSession = {
      send: async (request) => {
        if (!signedIn) throw new FintualSignInNeededError("The Fintual session has ended");
        return request("cookie");
      },
    };
    const store = { read: () => stored, write: opts.env ? null : () => undefined };
    const again = signedInAgainWhenEnded(session, store, async () => {
      signIns += 1;
      await Promise.resolve();
      signedIn = !opts.stays;
    });
    return { send: () => again.send(async () => new Response("ok")), signIns: () => signIns };
  }

  it("signs in once for all the requests that found it ended, and sends each again", async () => {
    const site = ended("a=1");
    const answers = await Promise.all([site.send(), site.send(), site.send()]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(site.signIns()).toBe(1);
  });

  it("gives up after one when the new session is refused too", async () => {
    const site = ended("a=1", { stays: true });
    await expect(site.send()).rejects.toThrow(FintualSignInNeededError);
    expect(site.signIns()).toBe(1);
  });

  it("does not sign in where nobody ever did, nor over .env's session", async () => {
    for (const site of [ended(null), ended("a=1", { env: true })]) {
      await expect(site.send()).rejects.toThrow(FintualSignInNeededError);
      expect(site.signIns()).toBe(0);
    }
  });
});

describe("fintualSessionStore", () => {
  beforeEach(() => vi.stubEnv("FINTUAL_COOKIE", ""));
  afterEach(() => vi.unstubAllEnvs());

  it("reads and renews the Keychain's session", () => {
    let kept = "stored-value";
    const store = fintualSessionStore(() => kept, (session) => void (kept = session));
    expect(store.read()).toBe("stored-value");
    store.write?.("renewed");
    expect(store.read()).toBe("renewed");
  });

  it("reads .env's FINTUAL_COOKIE first while it is set, and never rewrites it", () => {
    vi.stubEnv("FINTUAL_COOKIE", "env-value");
    const never = (): never => {
      throw new Error("the Keychain was used");
    };
    const store = fintualSessionStore(never, never);
    expect(store.read()).toBe("env-value");
    expect(store.write).toBeNull();
  });
});
