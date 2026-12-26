import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FintualSignInError, type FintualSignInFailure } from "./session.js";
import { fintualLoginLatch, gatedFintualSignIn, type SignInGateDeps } from "./signInGate.js";

const HOUR = 3_600_000;
let dir: string;
let clock: number;
let passwordAt: Date | null;
let tries: number;
let alive: boolean;
let whileWaiting: () => void;
const deps: SignInGateDeps = {
  now: () => new Date(clock),
  sleep: async (ms) => {
    clock += ms;
    whileWaiting();
  },
  passwordModifiedAt: () => passwordAt,
  processAlive: () => alive,
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fintual-gate-"));
  vi.stubEnv("CFRASER_CSV_DIR", dir);
  // The latch stamps its file with the real clock.
  clock = Date.now();
  passwordAt = null;
  tries = 0;
  alive = false;
  whileWaiting = () => undefined;
});

const stateFile = () => path.join(dir, ".fintual-sign-in.json");
const readState = () => JSON.parse(fs.readFileSync(stateFile(), "utf8")) as Record<string, unknown>;
const signIn = (failure?: FintualSignInFailure, attended = false) =>
  gatedFintualSignIn(
    { email: "me@example.com", attended },
    async () => {
      tries += 1;
      if (failure) throw new FintualSignInError(failure, `failed: ${failure}`);
      return { passwordSent: true };
    },
    deps
  );

describe("a Fintual sign-in nobody asked for", () => {
  it("is tried once in 12 h, and the refusal repeats why the last one failed with its class", async () => {
    await expect(signIn("code_not_read")).rejects.toThrow("failed: code_not_read");
    clock += 11 * HOUR;
    await expect(signIn()).rejects.toMatchObject({
      failureClass: { class: "needs_owner", kind: "login_challenge" },
      message: expect.stringMatching(/Not signing in to Fintual again yet.*failed: code_not_read.*fetch:fintual-session/) as string,
    });
    expect(tries).toBe(1);
    clock += 2 * HOUR;
    expect(await signIn()).toEqual({ passwordSent: true });
    expect(tries).toBe(2);
  });

  it("does not go round when each new session ends at once", async () => {
    await signIn();
    clock += HOUR;
    await expect(signIn()).rejects.toMatchObject({ failureClass: { class: "transient", kind: "min_gap" } });
    expect(tries).toBe(1);
  });

  it("stops after three failures in a row, until a person signs in or stores another password", async () => {
    for (let i = 0; i < 3; i++) {
      await expect(signIn("code_refused")).rejects.toThrow("failed");
      clock += 13 * HOUR;
    }
    clock += 100 * HOUR;
    await expect(signIn()).rejects.toMatchObject({ failureClass: { class: "needs_owner" }, message: expect.stringMatching(/needs a sign-in by hand: the tracker's last 3 tries failed/) as string });
    expect(tries).toBe(3);
    passwordAt = new Date(clock);
    await expect(signIn("code_refused")).rejects.toThrow("failed: code_refused");
    passwordAt = null;
    clock += 13 * HOUR;
    await expect(signIn()).rejects.toThrow(/by hand/);
    await signIn(undefined, true);
    clock += 13 * HOUR;
    await signIn();
    expect(tries).toBe(6);
  });

  it("is not held back by a person's sign-in: a session they saved that ends early is signed in to again, once", async () => {
    await signIn(undefined, true);
    clock += 9 * HOUR;
    expect(await signIn()).toEqual({ passwordSent: true });
    // At rest the file has no key that code from before `running_since` would refuse.
    expect(readState()).not.toHaveProperty("running_since");
    clock += 11 * HOUR;
    await expect(signIn()).rejects.toMatchObject({ failureClass: { class: "transient", kind: "min_gap" } });
    expect(tries).toBe(2);
    clock += 2 * HOUR;
    await signIn();
    expect(tries).toBe(3);
  });

  it("keeps its own 12 h when a person signs in after it", async () => {
    await expect(signIn("code_refused")).rejects.toThrow("failed");
    clock += HOUR;
    await signIn(undefined, true);
    clock += 9 * HOUR;
    await expect(signIn()).rejects.toThrow(/tracker's last try, at .* was followed by a session that has ended already/);
    clock += 3 * HOUR;
    await signIn();
    expect(tries).toBe(3);
  });

  it("counts a person's failed sign-in neither as its try nor as its failure", async () => {
    await expect(signIn("code_refused")).rejects.toThrow("failed");
    const before = readState();
    clock += HOUR;
    await expect(signIn("code_not_read", true)).rejects.toThrow("failed: code_not_read");
    expect(readState()).toEqual(before);
    // A refused password latches whoever typed it.
    await expect(signIn("password_refused", true)).rejects.toThrow("failed: password_refused");
    clock += 100 * HOUR;
    await expect(signIn()).rejects.toMatchObject({ failureClass: { kind: "credentials_rejected" } });
  });

  it("waits for a person's sign-in too, though it is on file as no try", async () => {
    let during: Record<string, unknown> = {};
    await gatedFintualSignIn({ email: "me@example.com", attended: true }, async () => ((during = readState()), { passwordSent: true }), deps);
    expect(during).toMatchObject({ last_try_at: null, failures: 0, running_pid: process.pid });
    alive = true;
    fs.writeFileSync(stateFile(), JSON.stringify(during));
    whileWaiting = () => fs.writeFileSync(stateFile(), JSON.stringify({ ...during, signed_in_at: new Date(clock).toISOString(), running_pid: null }));
    expect(await signIn()).toEqual({ passwordSent: false });
    expect(tries).toBe(0);
  });

  it("never sends a refused password again; a person can, and a sign-in that works ends it", async () => {
    await expect(signIn("password_refused")).rejects.toThrow("failed: password_refused");
    clock += 100 * HOUR;
    await expect(signIn()).rejects.toMatchObject({
      failureClass: { class: "needs_owner", kind: "credentials_rejected" },
      message: expect.stringMatching(/Fintual rejected the e-mail\/password.*fetch:fintual-session/) as string,
    });
    expect(tries).toBe(1);
    await signIn(undefined, true);
    expect(fintualLoginLatch.isLatched()).toBe(false);
  });

  it("a sign-in stopped before the password was sent is no try, and leaves the state as it was", async () => {
    await expect(signIn("mail_not_set_up", true)).rejects.toThrow();
    expect(fs.existsSync(stateFile())).toBe(false);
    await expect(signIn("code_refused")).rejects.toThrow();
    const before = readState();
    clock += 13 * HOUR;
    await expect(signIn("inbox_not_open")).rejects.toThrow("failed: inbox_not_open");
    expect(readState()).toEqual(before);
    await signIn();
    expect(readState()).toMatchObject({ failures: 0 });
  });

  it("is on file as a failure before it starts, so one killed half-way counts", async () => {
    let during: unknown;
    await gatedFintualSignIn({ email: "me@example.com", attended: false }, async () => ((during = readState()), { passwordSent: true }), deps);
    expect(during).toMatchObject({ last_try_at: new Date(clock).toISOString(), failures: 1, running_pid: process.pid });
  });

  it("waits for another process's sign-in and uses its session", async () => {
    const at = new Date(clock).toISOString();
    alive = true;
    fs.writeFileSync(stateFile(), JSON.stringify({ last_try_at: at, signed_in_at: null, failures: 1, last_failure: null, running_pid: 4242 }));
    let waits = 0;
    whileWaiting = () => {
      if (++waits === 3) fs.writeFileSync(stateFile(), JSON.stringify({ last_try_at: at, signed_in_at: new Date(clock).toISOString(), failures: 0, last_failure: null, running_pid: null }));
    };
    expect(await signIn()).toEqual({ passwordSent: false });
    expect([waits, tries]).toEqual([3, 0]);
  });

  it("a process that died signing in has failed: its try counts", async () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ last_try_at: new Date(clock).toISOString(), signed_in_at: null, failures: 1, last_failure: null, running_pid: 4242 }));
    await expect(signIn()).rejects.toThrow(/again yet/);
    clock += 13 * HOUR;
    await signIn();
    expect(readState()).toMatchObject({ failures: 0, running_pid: null });
  });
});
