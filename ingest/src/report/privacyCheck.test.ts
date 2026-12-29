import fc from "fast-check";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { personalSections, personalValueIn } from "./privacyCheck.js";
import { count, line, megabytes, moment, version, writtenInCode } from "./shown.js";

const PERSONAL: readonly (readonly [string, string])[] = [
  ["a RUT", "12.345.678-5"],
  ["a RUT", "12345678-5"],
  ["a RUT", "rut 1.234.567-K,"],
  ["an e-mail address", "someone@example.com"],
  ["an address of the web", "https://example.com/a?b=c"],
  ["an IP address", "192.168.1.20"],
  ["a path of this computer", "/Users/someone/nw-tracker"],
  ["a path of this computer", "(~/Documents)"],
  ["a long number", "1234567890"],
  ["a long number", "1234 5678 9012 3456"],
  ["a long number", "$ 1.234.567"],
  ["the home folder", `${os.homedir()}/x`],
];

describe("the last check of the report", () => {
  it("refuses each kind of value in whichever section it is, and says neither the value nor the other sections", () => {
    const titles = ["App", "Sources", "Log server.log"];
    for (const [kind, value] of PERSONAL) {
      for (const title of titles) {
        const sections = titles.map((t) => ({ title: t, lines: [line`fine`, writtenInCode(t === title ? `before ${value} after` : "fine too")] }));
        expect(personalSections({ sections, commit: null }), value).toEqual([{ title, found: kind }]);
      }
    }
  });

  it("lets through what the report itself writes", () => {
    for (const text of [moment("2026-01-02T03:04:05Z"), "Node 24.18.0", "server/src/a.ts:1234 < server/src/b.ts:99", "468_identity.sql", "mail: on; last run 2026-01-02 03:04 UTC, 12 steps, 3 failed"]) {
      expect(personalValueIn(text), text).toBeNull();
    }
  });

  it("never refuses a number the report writes, however large", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, noNaN: true }), fc.integer({ min: -8.64e15, max: 8.64e15 }), fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), (n, at, parts) =>
        [count(n), megabytes(n), moment(new Date(at).toISOString()), version(parts.join("."))].every((shown) => personalValueIn(line`x ${shown}, y`) === null)
      )
    );
    expect(count(1_000_000)).toBe("over 999999");
  });

  it("never takes the commit for a number, whatever its digits", () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(..."0123456789ab"), { minLength: 40, maxLength: 40 }), (digits) => personalValueIn(`Commit: ${digits.join("")}, of`, digits.join("")) === null));
  });
});
