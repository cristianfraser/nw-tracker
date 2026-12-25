import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LoginBouncedError, LoginChallengeError } from "./login.js";
import { loginIsAttended, needsPerson, sessionVerdict, stepLoop, sweepStaleRetryProfiles, type Session } from "./run.js";
import { ClassifiedStepError } from "../stepFailure.js";

const PRIVATE = "https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/saldos/main/movimientos";
const PUBLIC = "https://banco.santander.cl/";

describe("sessionVerdict", () => {
  it("a private route that held still is logged in", () => {
    expect(sessionVerdict(PRIVATE, PRIVATE)).toBe("logged_in");
  });

  it("the public site that held still is logged out", () => {
    expect(sessionVerdict(PUBLIC, PUBLIC)).toBe("logged_out");
  });

  it("a URL that changed between the reads is a navigation in flight — no verdict", () => {
    // The inactivity logout: the first read still says private, the second the public site.
    expect(sessionVerdict(PRIVATE, PUBLIC)).toBe("moving");
    expect(sessionVerdict(PUBLIC, PRIVATE)).toBe("moving");
  });
});

describe("a login that needs a person", () => {
  it("has one only at a terminal with its window in view: a scheduled run shows a window too", () => {
    expect(loginIsAttended({ background: false, atTerminal: true })).toBe(true);
    expect(loginIsAttended({ background: true, atTerminal: true })).toBe(false);
    expect(loginIsAttended({ background: false, atTerminal: undefined })).toBe(false);
  });

  it("is an unanswered confirmation or a refused clave, never a bounce or a dead browser", () => {
    expect(needsPerson(new LoginChallengeError("x"))).toBe(true);
    expect(needsPerson(new ClassifiedStepError({ class: "needs_owner", kind: "credentials_rejected" }, "x"))).toBe(true);
    expect(needsPerson(new LoginBouncedError("panel", "x"))).toBe(false);
    expect(needsPerson(new Error("Target page, context or browser has been closed"))).toBe(false);
  });
});

describe("stepLoop: a session found logged out", () => {
  const CLOSED = new Error("Target page, context or browser has been closed");
  const refused = () => new ClassifiedStepError({ class: "needs_owner", kind: "credentials_rejected" }, "refused");

  /** Two steps over a session that reads logged out until a login or a relaunch goes through. */
  async function runTwoSteps(loginError: Error | null, opts: { diesAtLogin?: boolean; stepError?: Error } = {}) {
    const count = { logins: 0, opened: 0, closed: 0, ran: 0 };
    let loggedIn = false;
    const session = (): Session => {
      let dead = false;
      const page = { isClosed: () => dead, die: () => void (dead = true) };
      return { page, context: {}, keepAlive: { extensions: 0, stop: async () => undefined } } as unknown as Session;
    };
    const first = session();
    const loop = stepLoop(first, {
      only: [],
      traceNote: "",
      isLoggedIn: async () => loggedIn,
      login: async () => {
        count.logins += 1;
        if (opts.diesAtLogin) (first.page as unknown as { die: () => void }).die();
        if (loginError) throw loginError;
        loggedIn = true;
      },
      openSession: async () => {
        count.opened += 1;
        loggedIn = true;
        return session();
      },
      closeSession: async () => void (count.closed += 1),
      onStep: () => undefined,
      onStepEnd: async () => undefined,
      saveDiagnostics: async () => undefined,
    });
    for (const name of ["card-movements", "checking-movements"]) {
      await loop.step(name, name, async () => {
        count.ran += 1;
        if (opts.stepError) throw opts.stepError;
        return "read";
      });
    }
    const totals = await loop.finish();
    return { count, totals, results: loop.results.map((r) => (r.ok ? "ok" : r.detail)) };
  }

  it.each([
    ["an unanswered confirmation", new LoginChallengeError("asked"), false],
    ["an unanswered confirmation in a window that closed", new LoginChallengeError("asked"), true],
    ["a refused clave", refused(), false],
  ])("sends the clave once and leaves the later steps out after %s", async (_name, error, diesAtLogin) => {
    const { count, results } = await runTwoSteps(error, { diesAtLogin });
    expect(count).toEqual({ logins: 1, opened: 0, closed: 1, ran: 0 });
    expect(results).toEqual([error.message, "skipped — the bank's login needs a person"]);
  });

  it.each([
    ["bounced", new LoginBouncedError("panel", "bounced"), false],
    ["ended with the browser", CLOSED, true],
  ])("relaunches once when the login %s, and the steps go on", async (_name, error, diesAtLogin) => {
    const { count, totals, results } = await runTwoSteps(error, { diesAtLogin });
    expect(count).toEqual({ logins: 1, opened: 1, closed: 2, ran: 2 });
    expect(totals.relaunches).toBe(1);
    expect(results).toEqual(["ok", "ok"]);
  });

  it("a step's own failure leaves out no later step, whatever its class", async () => {
    const { count, results } = await runTwoSteps(null, { stepError: refused() });
    expect(count).toEqual({ logins: 1, opened: 0, closed: 1, ran: 2 });
    expect(results).toEqual(["refused", "refused"]);
  });
});

describe("sweepStaleRetryProfiles", () => {
  it("removes only retry profiles untouched for an hour", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-test-"));
    try {
      const now = Date.now();
      const old = path.join(tmp, "nw-santander-retry-old");
      const fresh = path.join(tmp, "nw-santander-retry-fresh");
      const other = path.join(tmp, "unrelated-old");
      for (const dir of [old, fresh, other]) fs.mkdirSync(dir);
      const twoHoursAgo = new Date(now - 2 * 60 * 60_000);
      fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
      fs.utimesSync(other, twoHoursAgo, twoHoursAgo);
      expect(sweepStaleRetryProfiles(tmp, now)).toEqual([old]);
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
