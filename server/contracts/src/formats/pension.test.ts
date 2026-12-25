import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { parsePensionFundCode, pensionFundCodeSchema } from "./pension.js";

describe("parsePensionFundCode", () => {
  const cases = readCaseFile<{ raw: string; expect: string | null }[]>("pensionFundCodeCases.json");
  it.each(cases)("«$raw» → $expect", (c) => {
    expect(parsePensionFundCode(c.raw)).toBe(c.expect);
    expect(pensionFundCodeSchema.safeParse(c.raw).success).toBe(c.expect !== null);
  });
});
