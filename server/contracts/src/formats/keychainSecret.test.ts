import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { keychainSecretFromSecurityOutput, securityPasswordOutput } from "./keychainSecret.js";

type Case = { why: string; stderr: string; secret?: string; error?: true };

/** Python's `keychain_secret_from_security_output` (`ingest/python/keychain_secret_test.py`) asserts the same table. */
describe("keychainSecretFromSecurityOutput (shared case table)", () => {
  const { cases } = readCaseFile<{ cases: Case[] }>("keychainSecretOutputCases.json");
  it.each(cases)("$why", (c) => {
    if (c.error) expect(() => keychainSecretFromSecurityOutput(c.stderr)).toThrow();
    else expect(keychainSecretFromSecurityOutput(c.stderr)).toBe(c.secret);
  });

  it("never repeats the output in an error: it holds the secret", () => {
    expect(() => keychainSecretFromSecurityOutput("password: hunter2-unquoted\n")).toThrow(/^(?!.*hunter2)/);
  });

  it("the fakes' printer writes the table's own lines", () => {
    for (const c of cases) if (c.secret !== undefined && !c.stderr.startsWith("security:")) expect(securityPasswordOutput(c.secret), c.why).toBe(c.stderr);
  });
});
