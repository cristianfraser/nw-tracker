import { describe, expect, it, vi } from "vitest";
import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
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
    const attributes = `keychain: "login.keychain-db"\nattributes:\n    "acct"<blob>="${key.slice(`${service}/`.length)}"\n    "svce"<blob>="${service}"\n`;
    if (args.includes("-g")) return { status: 0, stdout: attributes, stderr: securityPasswordOutput(items[key] ?? "") };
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
    expect(d.calls).toEqual([["find-generic-password", "-s", "nw-tracker-fintual-session", "-a", "cookie", "-g"]]);
  });

  it("reads a password with an ñ or made of hexadecimal digits as itself", () => {
    expect(fintualLoginCredentials(deps({}, { "nw-tracker-fintual/me@example.com": "contraseña" }))).toEqual({ email: "me@example.com", password: "contraseña" });
    expect(fintualLoginCredentials(deps({}, { "nw-tracker-fintual/me@example.com": "70c3b1" }))).toEqual({ email: "me@example.com", password: "70c3b1" });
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

  it("goes on without a cookie when the Keychain cannot be read and .env holds the sign-in, as it did before", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const locked: FintualSecurityRun = () => ({ status: null, stdout: "", stderr: "no answer in 5 s" });
      const env = { FINTUAL_EMAIL: "env@example.com", FINTUAL_PASSWORD: "env-pass" };
      expect(fintualSessionCookieValue({ env, platform: "darwin", security: locked })).toBeNull();
      expect(warn.mock.calls.flat().join(" ")).toMatch(/without a session cookie.*no answer in 5 s/);
      expect(() => fintualSessionCookieValue({ env: { FINTUAL_EMAIL: "env@example.com" }, platform: "darwin", security: locked })).toThrow(/could not be read/);
    } finally {
      warn.mockRestore();
    }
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
