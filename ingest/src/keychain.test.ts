import { describe, expect, it } from "vitest";
import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
import { keychainSecretProblem, keychainStore, readKeychainSecret, readKeychainSecretIfPresent, type SecurityRun } from "./keychain.js";

/** A `security` that keeps items in a map and records every call. */
function fakeSecurity(opts: { readBack?: string; findStatus?: number } = {}) {
  const calls: { args: readonly string[]; input?: string }[] = [];
  const items = new Map<string, string>();
  const run: SecurityRun = (args, input) => {
    calls.push({ args, ...(input !== undefined ? { input } : {}) });
    if (args[0] === "-i") {
      const m = /^add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)\n$/.exec(input ?? "");
      if (!m) return { status: 1, stdout: "", stderr: "bad command" };
      items.set(`${m[1]}/${m[2]}`, Buffer.from(m[3]!, "hex").toString("utf8"));
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "delete-generic-password") return { status: items.delete(`${args[2]}/${args[4]}`) ? 0 : 44, stdout: "", stderr: "" };
    const secret = items.get(`${args[2]}/${args[4]}`);
    if (opts.findStatus !== undefined) return { status: opts.findStatus, stdout: "", stderr: "security: the keychain is locked\nmore" };
    if (secret === undefined) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    // As the real one: the attributes on stdout, the secret on stderr and only when asked with -g.
    return { status: 0, stdout: "keychain: ...\n", stderr: args.includes("-g") ? securityPasswordOutput(opts.readBack ?? secret) : "" };
  };
  return { run, calls, items };
}

describe("keychainStore", () => {
  it("writes a secret on security -i's stdin in hexadecimal, never as an argument, and reads it back", () => {
    const { run, calls, items } = fakeSecurity();
    const secret = `p"a ss'w\\ord $`;
    keychainStore(run).store("nw-tracker-santander", "12.345.678-5", secret);
    expect(items.get("nw-tracker-santander/12.345.678-5")).toBe(secret);
    expect(calls).toEqual([
      { args: ["-i"], input: `add-generic-password -U -s nw-tracker-santander -a 12.345.678-5 -X ${Buffer.from(secret, "utf8").toString("hex")}\n` },
      { args: ["find-generic-password", "-s", "nw-tracker-santander", "-a", "12.345.678-5", "-g"] },
    ]);
    for (const call of calls) expect(call.args.join(" ")).not.toContain(secret);
  });

  it("fails when the item does not read back as written, or security refuses the write", () => {
    expect(() => keychainStore(fakeSecurity({ readBack: "other" }).run).store("nw-tracker-gmail", "me@example.com", "secret")).toThrow(/does not read back/);
    expect(() => keychainStore(() => ({ status: 1, stdout: "", stderr: "denied" })).store("nw-tracker-gmail", "me@example.com", "secret")).toThrow(/security -i exited 1/);
    expect(() => keychainStore(fakeSecurity().run).store("nw-tracker-gmail", "me@example.com", "")).toThrow(/empty/);
  });

  it("stores and reads back any text: an ñ, accents, a backslash, a password made of hexadecimal digits", () => {
    const { run } = fakeSecurity();
    const store = keychainStore(run);
    for (const secret of ["plain-ascii-1", "contraseña", "¡clavé!", "a\\b", "70c3b1", "0xCAFE", 'with "quotes"']) {
      expect(keychainSecretProblem(secret), secret).toBeNull();
      store.store("nw-tracker-santander", "12.345.678-5", secret);
      expect(readKeychainSecret("nw-tracker-santander", "12.345.678-5", run), secret).toBe(secret);
    }
  });

  it("refuses, before running anything, a line break or a control character", () => {
    const { run, calls } = fakeSecurity();
    for (const secret of ["two\nlines", "tab\t"]) {
      expect(keychainSecretProblem(secret), JSON.stringify(secret)).toMatch(/no password field takes/);
      expect(() => keychainStore(run).store("nw-tracker-santander", "12.345.678-5", secret)).toThrow(/was not stored/);
    }
    expect(calls).toEqual([]);
  });

  it("counts an over-long secret in bytes: an ñ takes two", () => {
    const { run, calls } = fakeSecurity();
    const room = Math.floor((4095 - "add-generic-password -U -s nw-tracker-santander -a 12.345.678-5 -X \n".length) / 2);
    expect(() => keychainStore(run).store("nw-tracker-santander", "12.345.678-5", "ñ".repeat(Math.floor(room / 2) + 1))).toThrow(/bytes are more than one security command takes/);
    expect(calls).toEqual([]);
    keychainStore(run).store("nw-tracker-santander", "12.345.678-5", "ñ".repeat(Math.floor(room / 2)));
  });

  it("refuses, before running anything, a secret whose command is longer than security -i's line", () => {
    const { run, calls } = fakeSecurity();
    const store = keychainStore(run);
    const room = 4095 - "add-generic-password -U -s nw-tracker-fintual-session -a cookie -X \n".length;
    const longest = "c".repeat(Math.floor(room / 2));
    store.store("nw-tracker-fintual-session", "cookie", longest);
    calls.length = 0;
    expect(() => store.store("nw-tracker-fintual-session", "cookie", `${longest}c`)).toThrow(/more than one security command takes/);
    expect(calls).toEqual([]);
  });

  it("never repeats what security printed about a write: it can hold the secret in hexadecimal", () => {
    const hex = Buffer.from("secret", "utf8").toString("hex");
    const refusing: SecurityRun = () => ({ status: 1, stdout: "", stderr: `security: unknown command "${hex}"` });
    let message = "";
    try {
      keychainStore(refusing).store("nw-tracker-gmail", "me@example.com", "secret");
    } catch (err) {
      message = String(err);
    }
    expect(message).toMatch(/security -i exited 1/);
    expect(message).not.toContain(hex);
  });

  it("refuses a service or account name that would need quoting in the command line", () => {
    const { run, calls } = fakeSecurity();
    expect(() => keychainStore(run).store("nw-tracker-gmail", "me@example.com -w x", "secret")).toThrow(/account/);
    expect(() => keychainStore(run).has('nw "tracker', "me@example.com")).toThrow(/service/);
    expect(calls).toEqual([]);
  });

  it("asks whether an item exists without asking for its secret; a failure that is not «not found» throws", () => {
    const { run, calls } = fakeSecurity();
    const store = keychainStore(run);
    expect(store.has("nw-tracker-gmail", "me@example.com")).toBe(false);
    store.store("nw-tracker-gmail", "me@example.com", "secret");
    calls.length = 0;
    expect(store.has("nw-tracker-gmail", "me@example.com")).toBe(true);
    expect(calls).toEqual([{ args: ["find-generic-password", "-s", "nw-tracker-gmail", "-a", "me@example.com"] }]);
    expect(() => keychainStore(fakeSecurity({ findStatus: 36 }).run).has("nw-tracker-gmail", "me@example.com")).toThrow(/could not be looked up: security: the keychain is locked$/);
  });

  it("removes an item, and leaves one that is not there", () => {
    const { run, items } = fakeSecurity();
    const store = keychainStore(run);
    store.store("nw-tracker-fintual", "old@example.com", "secret");
    store.remove("nw-tracker-fintual", "old@example.com");
    expect(items.size).toBe(0);
    store.remove("nw-tracker-fintual", "old@example.com");
    expect(() => keychainStore(() => ({ status: 36, stdout: "", stderr: "locked" })).remove("nw-tracker-fintual", "me@example.com")).toThrow(/could not be removed: locked/);
  });

  it("reads a secret that may not be there yet: null for no item, a throw for a Keychain it cannot read", () => {
    const { run } = fakeSecurity();
    expect(readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", run)).toBeNull();
    keychainStore(run).store("nw-tracker-fintual-session", "cookie", "value");
    expect(readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", run)).toBe("value");
    expect(() => readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", fakeSecurity({ findStatus: 36 }).run)).toThrow(/could not be read: security: the keychain is locked$/);
    expect(() => readKeychainSecret("nw-tracker-santander", "12.345.678-5", run)).toThrow(/not found.*\n.*npm run setup/);
  });
});
