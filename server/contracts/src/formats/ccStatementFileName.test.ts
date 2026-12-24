import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { ccStatementFileName } from "./ccStatementFileName.js";

type Case = { why: string; period_to: string; usd: boolean; card_last4: string; name?: string; error?: true };

/** Python's `cc_statement_file_name` (`ingest/python/cc_statement_header_test.py`) asserts the same table. */
describe("ccStatementFileName (shared case table)", () => {
  const { cases } = readCaseFile<{ cases: Case[] }>("ccStatementFileNameCases.json");
  it.each(cases)("$why", (c) => {
    if (c.error) {
      expect(() => ccStatementFileName(c.period_to, c.usd, c.card_last4)).toThrow(/card statement/);
    } else {
      expect(ccStatementFileName(c.period_to, c.usd, c.card_last4)).toBe(c.name);
    }
  });
});
