import { describe, expect, it } from "vitest";
import { fakeSecurity } from "./fakeSecurity.testHelper.js";
import { keychainSecretProblem } from "nw-tracker-contracts/formats/keychainSecret";
import { KeychainLockedError, keychainAccountOf, keychainStore, readKeychainItemModifiedAt, readKeychainSecret, readKeychainSecretIfPresent, type SecurityRun } from "./keychain.js";

/** A `security` with no item, whose writes fail with `stderr`. */
const refusingWrites = (stderr: string): SecurityRun => (args) => ({ status: args[0] === "-i" ? 1 : 44, stdout: "", stderr });

describe("keychainAccountOf", () => {
  it("is the account of the service's item, null without one, and a locked Keychain throws", () => {
    expect(keychainAccountOf("nw-tracker-fintual", fakeSecurity({ items: { "nw-tracker-fintual/me@example.com": "s" } }).run)).toBe("me@example.com");
    expect(keychainAccountOf("nw-tracker-fintual", fakeSecurity().run)).toBeNull();
    expect(() => keychainAccountOf("nw-tracker-fintual", fakeSecurity({ findStatus: 36 }).run)).toThrow(/could not be looked up/);
  });
});

describe("keychainStore", () => {
  it("writes a secret on security -i's stdin in hexadecimal, never as an argument, and reads it back", () => {
    const { run, calls, items } = fakeSecurity();
    const secret = `p"a ss'w\\ord $`;
    keychainStore(run).store("nw-tracker-santander", "12.345.678-5", secret);
    expect(items.get("nw-tracker-santander/12.345.678-5")).toBe(secret);
    expect(calls.filter((call) => call.args[0] === "-i" || call.args.includes("-g"))).toEqual([
      { args: ["-i"], input: `add-generic-password -U -s nw-tracker-santander -a 12.345.678-5 -X ${Buffer.from(secret, "utf8").toString("hex")}\n` },
      { args: ["find-generic-password", "-s", "nw-tracker-santander", "-a", "12.345.678-5", "-g"] },
    ]);
    for (const call of calls) expect(call.args.join(" ")).not.toContain(secret);
  });

  it("fails when the item does not read back as written, or security refuses the write", () => {
    expect(() => keychainStore(fakeSecurity({ readBack: "other" }).run).store("nw-tracker-gmail", "me@example.com", "secret")).toThrow(/does not read back/);
    expect(() => keychainStore(refusingWrites("denied")).store("nw-tracker-gmail", "me@example.com", "secret")).toThrow(/security -i exited 1/);
    expect(() => keychainStore(fakeSecurity().run).store("nw-tracker-gmail", "me@example.com", "")).toThrow(/empty/);
  });

  it("says that the Keychain is locked and how to unlock it, over SSH, without the secret", () => {
    const hex = Buffer.from("secret", "utf8").toString("hex");
    const locked: SecurityRun = (args) => ({ status: args[0] === "-i" ? 36 : 44, stdout: "", stderr: `security: ${hex}` });
    const store = () => keychainStore(locked).store("nw-tracker-buda", "api-key", "secret");
    expect(store).toThrow(KeychainLockedError);
    expect(store).toThrow(/^Keychain item "nw-tracker-buda"\/"api-key" could not be stored: the Mac's Keychain is locked .*security unlock-keychain/);
    expect(store).not.toThrow(new RegExp(hex));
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
    const refusing = refusingWrites(`security: unknown command "${hex}"`);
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
    expect(() => keychainStore(run).storedAccount('nw "tracker', "me@example.com")).toThrow(/service/);
    expect(calls).toEqual([]);
  });

  it("asks whether an item exists without asking for its secret; a failure that is not «not found» throws", () => {
    const { run, calls } = fakeSecurity();
    const store = keychainStore(run);
    expect(store.storedAccount("nw-tracker-gmail", "me@example.com")).toBeNull();
    store.store("nw-tracker-gmail", "me@example.com", "secret");
    calls.length = 0;
    expect(store.storedAccount("nw-tracker-gmail", "me@example.com")).toBe("me@example.com");
    expect(calls).toEqual([{ args: ["find-generic-password", "-s", "nw-tracker-gmail", "-a", "me@example.com"] }]);
    expect(() => keychainStore(fakeSecurity({ findStatus: 36 }).run).storedAccount("nw-tracker-gmail", "me@example.com")).toThrow(/could not be looked up: the Mac's Keychain is locked .*security unlock-keychain/);
  });

  it("removes an item, and leaves one that is not there", () => {
    const { run, items } = fakeSecurity();
    const store = keychainStore(run);
    store.store("nw-tracker-fintual", "old@example.com", "secret");
    store.remove("nw-tracker-fintual", "old@example.com");
    expect(items.size).toBe(0);
    store.remove("nw-tracker-fintual", "old@example.com");
    expect(() => keychainStore(() => ({ status: 1, stdout: "", stderr: "denied" })).remove("nw-tracker-fintual", "me@example.com")).toThrow(/could not be removed: denied/);
  });

  it("reads a secret that may not be there yet: null for no item, a throw for a Keychain it cannot read", () => {
    const { run } = fakeSecurity();
    expect(readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", run)).toBeNull();
    keychainStore(run).store("nw-tracker-fintual-session", "cookie", "value");
    expect(readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", run)).toBe("value");
    expect(() => readKeychainSecretIfPresent("nw-tracker-fintual-session", "cookie", fakeSecurity({ findStatus: 36 }).run)).toThrow(/could not be read: the Mac's Keychain is locked .*security unlock-keychain/);
    expect(() => readKeychainSecret("nw-tracker-santander", "12.345.678-5", run)).toThrow(/not found.*\n.*npm run setup/);
  });

  it("finds an item under another spelling of the account, and writes that one instead of a second", () => {
    for (const [onFile, asked] of [
      ["12.345.670-k", "12.345.670-K"],
      ["12345670K", "12.345.670-K"],
      ["12.345.670-K", "12345670-k"],
      ["me@example.com", "Me@Example.com"],
    ] as const) {
      const { run, items } = fakeSecurity({ items: { [`nw-tracker-x/${onFile}`]: "old" } });
      const store = keychainStore(run);
      expect(store.storedAccount("nw-tracker-x", asked), asked).toBe(onFile);
      expect(readKeychainSecret("nw-tracker-x", asked, run), asked).toBe("old");
      expect(readKeychainItemModifiedAt("nw-tracker-x", asked, run), asked).toEqual(new Date("2026-01-02T03:04:05Z"));
      store.store("nw-tracker-x", asked, "new");
      expect([...items], asked).toEqual([[`nw-tracker-x/${onFile}`, "new"]]);
      store.remove("nw-tracker-x", asked);
      expect(items.size, asked).toBe(0);
    }
  });

  it("an e-mail's capitals cannot be listed: the service's first item is compared, never another account's", () => {
    const { run, items } = fakeSecurity({ items: { "nw-tracker-gmail/Me.Name@Example.com": "mine" } });
    const store = keychainStore(run);
    expect(store.storedAccount("nw-tracker-gmail", "me.name@example.com")).toBe("Me.Name@Example.com");
    expect(store.storedAccount("nw-tracker-gmail", "other@example.com")).toBeNull();
    expect(readKeychainSecretIfPresent("nw-tracker-gmail", "other@example.com", run)).toBeNull();
    store.store("nw-tracker-gmail", "other@example.com", "theirs");
    expect(items.get("nw-tracker-gmail/Me.Name@Example.com")).toBe("mine");
    expect(items.size).toBe(2);
  });
});
