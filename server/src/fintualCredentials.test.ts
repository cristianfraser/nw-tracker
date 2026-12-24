import { describe, expect, it } from "vitest";
import { fintualLoginCredentials, fintualSessionCookieValue, type FintualCredentialDeps, type FintualSecurityRun } from "./fintualCredentials.js";

/** A Keychain of `service/account → secret`, answering as `security find-generic-password` does. */
function fakeKeychain(items: Record<string, string>) {
  const calls: string[][] = [];
  const security: FintualSecurityRun = (args) => {
    calls.push([...args]);
    const flag = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const service = flag("-s");
    const account = flag("-a");
    const key = Object.keys(items).find((k) => k.startsWith(`${service}/`) && (account === undefined || k === `${service}/${account}`));
    if (key === undefined) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    if (args.includes("-w")) return { status: 0, stdout: `${items[key]}\n`, stderr: "" };
    return { status: 0, stdout: `keychain: "login.keychain-db"\nattributes:\n    "acct"<blob>="${key.slice(`${service}/`.length)}"\n    "svce"<blob>="${service}"\n`, stderr: "" };
  };
  return { security, calls };
}

const deps = (env: NodeJS.ProcessEnv, items: Record<string, string> = {}, platform: NodeJS.Platform = "darwin"): FintualCredentialDeps & { calls: string[][] } => ({
  env,
  platform,
  ...fakeKeychain(items),
});

describe("the Fintual poll's secrets", () => {
  it("takes the cookie from .env while it is set, and asks the Keychain nothing", () => {
    const d = deps({ FINTUAL_COOKIE: "env-cookie" }, { "nw-tracker-fintual-session/cookie": "stored-cookie" });
    expect(fintualSessionCookieValue(d)).toBe("env-cookie");
    expect(d.calls).toEqual([]);
  });

  it("takes the cookie the sign-in stored when .env names none", () => {
    const d = deps({}, { "nw-tracker-fintual-session/cookie": "stored-cookie" });
    expect(fintualSessionCookieValue(d)).toBe("stored-cookie");
    expect(d.calls).toEqual([["find-generic-password", "-s", "nw-tracker-fintual-session", "-a", "cookie", "-w"]]);
  });

  it("has no cookie when neither holds one, and none off a Mac", () => {
    expect(fintualSessionCookieValue(deps({}))).toBeNull();
    const linux = deps({}, { "nw-tracker-fintual-session/cookie": "stored-cookie" }, "linux");
    expect(fintualSessionCookieValue(linux)).toBeNull();
    expect(linux.calls).toEqual([]);
  });

  it("throws when the Keychain cannot be read, instead of reading it as empty", () => {
    const d: FintualCredentialDeps = { env: {}, platform: "darwin", security: () => ({ status: 36, stdout: "", stderr: "User interaction is not allowed." }) };
    expect(() => fintualSessionCookieValue(d)).toThrow(/could not be read: User interaction is not allowed/);
  });

  it("signs in with .env's e-mail and password when both are there", () => {
    const d = deps({ FINTUAL_EMAIL: "env@example.com", FINTUAL_PASSWORD: "env-pass" }, { "nw-tracker-fintual/me@example.com": "stored-pass" });
    expect(fintualLoginCredentials(d)).toEqual({ email: "env@example.com", password: "env-pass" });
    expect(d.calls).toEqual([]);
  });

  it("signs in with the Keychain item of npm run setup, whose account is the e-mail", () => {
    const d = deps({}, { "nw-tracker-fintual/me@example.com": "stored-pass" });
    expect(fintualLoginCredentials(d)).toEqual({ email: "me@example.com", password: "stored-pass" });
  });

  it("takes .env's e-mail with the Keychain's password for it", () => {
    const d = deps({ FINTUAL_EMAIL: "me@example.com" }, { "nw-tracker-fintual/me@example.com": "stored-pass", "nw-tracker-fintual/old@example.com": "old-pass" });
    expect(fintualLoginCredentials(d)).toEqual({ email: "me@example.com", password: "stored-pass" });
  });

  it("says what to do when there is no sign-in anywhere", () => {
    expect(() => fintualLoginCredentials(deps({}))).toThrow(/npm run setup/);
    expect(() => fintualLoginCredentials(deps({}, {}, "linux"))).toThrow(/FINTUAL_EMAIL and FINTUAL_PASSWORD/);
  });
});
