import { describe, expect, it } from "vitest";
import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
import { loadBcentralCredentials } from "./bcentralCredentials.js";
import type { KeychainDeps } from "./serverKeychain.js";

/** A Keychain that holds one item of the Banco Central account, or none, and records each call. */
function deps(env: NodeJS.ProcessEnv, item: { email: string; password: string } | null, platform: NodeJS.Platform = "darwin") {
  const calls: string[][] = [];
  const keychain: KeychainDeps = {
    env,
    platform,
    security: (args) => {
      calls.push([...args]);
      if (item === null) return { status: 44, stdout: "", stderr: "not found" };
      return { status: 0, stdout: `    "acct"<blob>="${item.email}"\n`, stderr: args.includes("-g") ? securityPasswordOutput(item.password) : "" };
    },
  };
  return { keychain, calls };
}

const stored = { email: "me@example.com", password: "contraseña" };

describe("the Banco Central account", () => {
  it("is .env's while both are set there, and the Keychain is not asked", () => {
    const { keychain, calls } = deps({ BCENTRAL_EMAIL: "env@example.com", BCENTRAL_PASSWORD: "env-pass" }, stored);
    expect(loadBcentralCredentials(keychain)).toEqual({ email: "env@example.com", password: "env-pass" });
    expect(calls).toEqual([]);
  });

  it("else is the Keychain item's, by its service alone", () => {
    const { keychain, calls } = deps({}, stored);
    expect(loadBcentralCredentials(keychain)).toEqual(stored);
    expect(calls[0]).toEqual(["find-generic-password", "-s", "nw-tracker-bcentral"]);
  });

  it("is not configured with neither, nor off a Mac", () => {
    expect(loadBcentralCredentials(deps({}, null).keychain)).toBeNull();
    const linux = deps({}, stored, "linux");
    expect(loadBcentralCredentials(linux.keychain)).toBeNull();
    expect(linux.calls).toEqual([]);
  });

  it("fails on a Keychain it cannot read, and says nothing of the secret", () => {
    const locked: KeychainDeps = { env: {}, platform: "darwin", security: () => ({ status: 36, stdout: "", stderr: "security: the keychain is locked" }) };
    expect(() => loadBcentralCredentials(locked)).toThrow(/Banco Central account could not be read/);
  });
});
