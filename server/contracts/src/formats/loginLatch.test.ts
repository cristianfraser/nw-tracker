import { describe, expect, it } from "vitest";
import { keychainItemModifiedAt } from "./keychainSecret.js";
import { credentialReplacedSince, loginLatchText, parseLoginLatch } from "./loginLatch.js";

const AT = "2030-01-16T12:00:00.000Z";

describe("a login latch", () => {
  it("is over once the stored credential is newer than the refusal, and not when its date is unknown", () => {
    const latch = parseLoginLatch(loginLatchText({ at: AT, message: "HTTP 401", kind: "credentials" }), "latch.json");
    expect(credentialReplacedSince(latch, new Date("2030-01-16T12:00:01Z"))).toBe(true);
    expect(credentialReplacedSince(latch, new Date(AT))).toBe(false);
    expect(credentialReplacedSince(latch, null)).toBe(false);
  });

  it("of a confirmation is not ended by a new credential", () => {
    expect(credentialReplacedSince({ at: AT, message: "", kind: "challenge" }, new Date("2031-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("keychainItemModifiedAt", () => {
  it("reads the modification date among an item's attributes, null when there is none", () => {
    expect(keychainItemModifiedAt(`    "acct"<blob>="me"\n    "mdat"<timedate>=0x00  "20300116120001Z\\000"\n`)).toEqual(new Date("2030-01-16T12:00:01Z"));
    expect(keychainItemModifiedAt(`    "acct"<blob>="me"\n`)).toBeNull();
  });
});
