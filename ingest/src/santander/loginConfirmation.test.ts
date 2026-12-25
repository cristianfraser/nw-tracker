/**
 * The bank's request to confirm a login after the clave (`confirmedByPerson`), driven through `login`
 * on a scripted page: who is made to wait, what latches, and how often the clave is sent. The page's
 * wordings and stages are synthetic; no real one has been seen.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Recorder } from "../capture.js";
import { stepFailureClassOf } from "../stepFailure.js";
import { login, LoginBouncedError, LoginChallengeError } from "./login.js";
import { santanderLoginLatch } from "./loginLatch.js";
import { ENDPOINT, HOME_URL, SELECTOR, STC_LOGIN_URL } from "./routes.js";

const RUT = "12.345.678-5";
const CLAVE = "synthetic-clave";
const PRIVATE = "https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/main";
const APP_LOGIN = "https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login";
const REQUEST = "Por favor, confirma que eres tú";
const REFUSED = "Alguno de los datos es incorrecto, revisa tu RUT y Clave Digital";

/** The bank as a script: what shows, and what happens some time after the clave is sent. */
class FakeBank {
  url = "about:blank";
  pageText: string[] = [];
  frameText: string[] = [];
  submits = 0;
  calls: { endpoint: string; receivedAt: string; status: number }[] = [];
  private fields = new Map<string, string>();
  private submittedAt = 0;

  constructor(
    readonly route: "two_step" | "panel",
    /** Called on every tick with the milliseconds since the clave was sent. */
    readonly afterSubmit: (bank: FakeBank, ms: number) => void,
  ) {}

  enterApp(): void {
    this.url = PRIVATE;
    this.pageText = [];
    this.frameText = [];
    this.calls.push({ endpoint: ENDPOINT.productSummary, receivedAt: new Date().toISOString(), status: 200 });
  }

  private visible(key: string | RegExp, inFrame: boolean): boolean {
    if (key instanceof RegExp) return (inFrame ? this.frameText : this.pageText).some((t) => key.test(t));
    if (key === SELECTOR.openLoginPanel) return this.url === HOME_URL;
    if (this.route === "two_step") return !inFrame && this.url === STC_LOGIN_URL && (key === SELECTOR.identityRut || key.startsWith(SELECTOR.identityPass));
    return inFrame && ([SELECTOR.loginRut, SELECTOR.loginPass, SELECTOR.loginSubmit] as string[]).includes(key);
  }

  private click(key: string | RegExp): void {
    if (key === SELECTOR.openLoginPanel && this.route === "two_step") this.url = STC_LOGIN_URL;
    if (key === SELECTOR.loginSubmit || key === "«Ingresar»") {
      this.submits += 1;
      this.submittedAt = Date.now();
      this.afterSubmit(this, 0);
    }
  }

  locator(key: string | RegExp, inFrame: boolean): Record<string, unknown> {
    const self: Record<string, unknown> = {
      first: () => self,
      or: () => self,
      locator: () => self,
      count: async () => (key === "«Ingresar»" || this.visible(key, inFrame) ? 1 : 0),
      isVisible: async () => this.visible(key, inFrame),
      waitFor: async () => undefined,
      click: async () => this.click(key),
      clear: async () => undefined,
      blur: async () => undefined,
      fill: async (value: string) => void this.fields.set(String(key), value),
      inputValue: async () => this.fields.get(String(key)) ?? "",
      allInnerTexts: async (): Promise<string[]> => [(inFrame ? this.frameText : this.pageText).join("\n")],
      innerText: async () =>
        key instanceof RegExp ? ((inFrame ? this.frameText : this.pageText).find((t) => key.test(t)) ?? "") : (inFrame ? this.frameText : this.pageText).join("\n"),
    };
    return self;
  }

  page(): Page {
    const page = {
      url: () => this.url,
      goto: async (url: string) => void (this.url = url),
      title: async () => "synthetic bank",
      screenshot: async () => undefined,
      evaluate: async () => [],
      locator: (key: string) => this.locator(key, false),
      getByText: (key: RegExp) => this.locator(key, false),
      getByRole: (_role: string, opts: { name: RegExp }) => this.locator(opts.name.test("Ingresar") ? "«Ingresar»" : "«Continuar»", false),
      frameLocator: () => ({ locator: (key: string) => this.locator(key, true), getByText: (key: RegExp) => this.locator(key, true) }),
      waitForTimeout: async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
        if (this.submits > 0) this.afterSubmit(this, Date.now() - this.submittedAt);
      },
    };
    return page as unknown as Page;
  }
}

/** Runs one login; the seconds it took and what it threw. */
async function run(bank: FakeBank, attended: boolean): Promise<{ error: unknown; seconds: number }> {
  const start = Date.now();
  let error: unknown = null;
  try {
    await login(bank.page(), { calls: bank.calls } as unknown as Recorder, RUT, CLAVE, "fill", attended);
  } catch (err) {
    error = err;
  }
  return { error, seconds: (Date.now() - start) / 1000 };
}

let dir: string;
let printed: string[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-confirmation-"));
  vi.stubEnv("CFRASER_CSV_DIR", dir);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-16T12:00:00Z"));
  printed = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    printed.push(String(text));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const waitingLines = () => printed.filter((line) => line.includes("WAITING FOR YOU"));

/** Shows the request where the route would; `approvedAfterMs` lets the login through. */
const asks = (route: "two_step" | "panel", approvedAfterMs = Infinity) =>
  new FakeBank(route, (bank, ms) => {
    if (bank.url === PRIVATE) return;
    if (ms >= approvedAfterMs) return bank.enterApp();
    if (route === "panel") bank.frameText = [REQUEST];
    else bank.pageText = [REQUEST];
  });

describe.each(["two_step", "panel"] as const)("the bank asks to confirm the login (%s route)", (route) => {
  it("with a person there, waits for the approval past the usual 90 s, says so once, and clears the latch", async () => {
    const bank = asks(route, 150_000);
    const { error } = await run(bank, true);
    expect(error).toBeNull();
    expect(bank.submits).toBe(1);
    expect(waitingLines()).toHaveLength(1);
    expect(waitingLines()[0]).toMatch(/Approve it in the Santander app.*180s/);
    expect(santanderLoginLatch.isLatched()).toBe(false);
  });

  it("with a person there who never answers, gives up after 180 s without calling the clave refused", async () => {
    const bank = asks(route);
    const { error, seconds } = await run(bank, true);
    expect(error).toBeInstanceOf(LoginChallengeError);
    expect(String(error)).toMatch(/Waited 180s for the bank's confirmation request \(«Por favor, confirma que eres tú»\).*The clave was not refused/);
    expect(seconds).toBeGreaterThanOrEqual(180);
    expect(seconds).toBeLessThan(200);
    expect(bank.submits).toBe(1);
    // Latched as an unanswered confirmation, so the next scheduled run does not send the clave again.
    expect(santanderLoginLatch.latchKind()).toBe("challenge");
  });

  it("with nobody there, fails within seconds and latches the confirmation", async () => {
    const bank = asks(route);
    const { error, seconds } = await run(bank, false);
    expect(stepFailureClassOf(error)).toEqual({ class: "needs_owner", kind: "login_challenge" });
    expect(seconds).toBeLessThan(20);
    expect(waitingLines()).toEqual([]);
    expect(bank.submits).toBe(1);
    expect(santanderLoginLatch.latchKind()).toBe("challenge");
  });
});

it.each(["two_step", "panel"] as const)("words that pass by while an unattended login goes through are no request (%s route)", async (route) => {
  const bank = asks(route, 7_000);
  expect((await run(bank, false)).error).toBeNull();
  expect(bank.submits).toBe(1);
  expect(santanderLoginLatch.isLatched()).toBe(false);
});

describe("after the bank asked to confirm the login", () => {
  it("a mistyped code's «datos incorrectos» is not a refused clave: the person can still correct it", async () => {
    const bank = new FakeBank("two_step", (b, ms) => {
      if (b.url === PRIVATE) return;
      if (ms >= 60_000) return b.enterApp();
      b.pageText = ms >= 20_000 ? [REQUEST, REFUSED] : [REQUEST];
    });
    expect((await run(bank, true)).error).toBeNull();
    expect(santanderLoginLatch.isLatched()).toBe(false);
  });

  it("a bounce is not one the caller retries", async () => {
    const bank = new FakeBank("two_step", (b, ms) => {
      if (ms >= 30_000) {
        b.url = APP_LOGIN;
        b.pageText = [];
      } else if (ms >= 10_000) b.url = PRIVATE;
      else b.pageText = [REQUEST];
    });
    const { error } = await run(bank, true);
    expect(error).toBeInstanceOf(LoginChallengeError);
    expect(error).not.toBeInstanceOf(LoginBouncedError);
    expect(bank.submits).toBe(1);
  });

  it("a window closed while it waits is not a crash to relaunch", async () => {
    const bank = asks("two_step");
    const page = bank.page() as unknown as { waitForTimeout: () => Promise<void> };
    page.waitForTimeout = () => Promise.reject(new Error("Target page, context or browser has been closed"));
    vi.spyOn(bank, "page").mockReturnValue(page as unknown as Page);
    const { error } = await run(bank, true);
    expect(error).toBeInstanceOf(LoginChallengeError);
    expect(santanderLoginLatch.latchKind()).toBe("challenge");
  });

  it("the request on the page the panel redirects to is a request, not a bounce", async () => {
    const bank = new FakeBank("panel", (b, ms) => {
      if (b.url === PRIVATE) return;
      if (ms >= 100_000) return b.enterApp();
      b.url = STC_LOGIN_URL;
      b.pageText = [REQUEST];
    });
    expect((await run(bank, true)).error).toBeNull();
    expect(bank.submits).toBe(1);
  });
});

describe("a login with no confirmation request", () => {
  it("still latches a refused clave", async () => {
    const bank = new FakeBank("two_step", (b) => void (b.pageText = [REFUSED]));
    const { error } = await run(bank, true);
    expect(stepFailureClassOf(error)).toEqual({ class: "needs_owner", kind: "credentials_rejected" });
    expect(santanderLoginLatch.latchKind()).toBe("credentials");
  });

  it("does not take the homepage's own words about verification codes for one", async () => {
    const bank = new FakeBank("panel", (b, ms) => {
      if (b.url === PRIVATE) return;
      if (ms >= 6_000) return b.enterApp();
      b.pageText = ["Nunca entregues tu código de verificación"];
    });
    expect((await run(bank, false)).error).toBeNull();
    expect(santanderLoginLatch.isLatched()).toBe(false);
  });
});
