import { describe, expect, it, vi } from "vitest";
import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
import { fintualAccountEmail, fintualCookieBesideToken, fintualSessionStore } from "./fintualCredentials.js";
import type { KeychainDeps, SecurityRun } from "./serverKeychain.js";

/** A Keychain of `service/account → secret`, answering as `security` does. */
function fakeKeychain(items: Record<string, string>) {
  const calls: string[][] = [];
  const security: SecurityRun = (args, input) => {
    calls.push([...args]);
    if (args[0] === "-i") {
      const m = /^add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)\n$/.exec(input ?? "");
      if (!m) return { status: 1, stdout: "", stderr: "bad command" };
      items[`${m[1]}/${m[2]}`] = Buffer.from(m[3] ?? "", "hex").toString("utf8");
      return { status: 0, stdout: "", stderr: "" };
    }
    const flag = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const service = flag("-s");
    const account = flag("-a");
    const key = Object.keys(items).find((k) => k.startsWith(`${service}/`) && (account === undefined || k === `${service}/${account}`));
    if (key === undefined) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    const attributes = `    "acct"<blob>="${key.slice(`${service}/`.length)}"\n`;
    return { status: 0, stdout: attributes, stderr: args.includes("-g") ? securityPasswordOutput(items[key] ?? "") : "" };
  };
  return { security, calls };
}

const deps = (env: NodeJS.ProcessEnv, items: Record<string, string> = {}, platform: NodeJS.Platform = "darwin"): KeychainDeps & { calls: string[][] } => ({
  env,
  platform,
  ...fakeKeychain(items),
});

const SESSION_ITEM = "nw-tracker-fintual-session/cookie";
const locked: SecurityRun = () => ({ status: null, stdout: "", stderr: "no answer in 5 s" });

describe("the Fintual poll's session", () => {
  it("is .env's while it is set: the Keychain is asked nothing, and a renewal has nowhere to go", () => {
    const d = deps({ FINTUAL_COOKIE: "env-cookie" }, { [SESSION_ITEM]: "a=1" });
    const store = fintualSessionStore(() => d);
    expect(store.read()).toBe("env-cookie");
    expect(store.write).toBeNull();
    expect(d.calls).toEqual([]);
  });

  it("is what the sign-in stored, and a renewed one takes its place without passing as an argument", () => {
    const d = deps({}, { [SESSION_ITEM]: "a=1" });
    const store = fintualSessionStore(() => d);
    expect(store.read()).toBe("a=1");
    store.write?.("a=renewed");
    expect(store.read()).toBe("a=renewed");
    expect(d.calls.flat().join(" ")).not.toContain("renewed");
  });

  it("is none when neither holds one, or off a Mac; a Keychain that cannot be read throws", () => {
    expect(fintualSessionStore(() => deps({})).read()).toBeNull();
    const linux = deps({}, { [SESSION_ITEM]: "a=1" }, "linux");
    expect(fintualSessionStore(() => linux).read()).toBeNull();
    expect(linux.calls).toEqual([]);
    expect(() => fintualSessionStore(() => ({ env: {}, platform: "darwin", security: locked })).read()).toThrow(/could not be read: no answer in 5 s/);
  });

  it("says when a write was refused, without what security printed", () => {
    const refusing: KeychainDeps = { env: {}, platform: "darwin", security: () => ({ status: 1, stdout: "", stderr: "add-generic-password -X 613d31" }) };
    let message = "";
    try {
      fintualSessionStore(() => refusing).write?.("a=1");
    } catch (err) {
      message = String(err);
    }
    expect(message).toMatch(/could not be written: security exited 1/);
    expect(message).not.toContain("613d31");
  });
});

describe("a saved API token's account and cookie", () => {
  it("is .env's e-mail, else the account of the password's Keychain item, whose password is not read", () => {
    const d = deps({}, { "nw-tracker-fintual/me@example.com": "stored-pass" });
    expect(fintualAccountEmail(d)).toBe("me@example.com");
    expect(d.calls.flat()).not.toContain("-g");
    expect(fintualAccountEmail(deps({ FINTUAL_EMAIL: "env@example.com" }))).toBe("env@example.com");
    expect(fintualAccountEmail(deps({}))).toBeNull();
  });

  it("goes without a cookie when the Keychain cannot be read and .env holds the sign-in, as it did before", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const env = { FINTUAL_EMAIL: "env@example.com", FINTUAL_PASSWORD: "env-pass" };
      expect(fintualCookieBesideToken({ env, platform: "darwin", security: locked })).toBeNull();
      expect(warn.mock.calls.flat().join(" ")).toMatch(/without a session cookie.*no answer in 5 s/);
      expect(() => fintualCookieBesideToken({ env: {}, platform: "darwin", security: locked })).toThrow(/could not be read/);
    } finally {
      warn.mockRestore();
    }
  });
});
