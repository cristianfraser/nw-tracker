import { describe, expect, it } from "vitest";
import { cusipOfIsin } from "./cusip.js";
import { readCaseFile } from "./caseFile.js";

describe("cusipOfIsin (shared case table)", () => {
  const cases = readCaseFile<{ cusipOfIsin: { raw: string; expect: string | null }[] }>("cusipOfIsinCases.json").cusipOfIsin;
  it.each(cases)("«$raw» → $expect", (c) => {
    if (c.expect === null) expect(() => cusipOfIsin(c.raw)).toThrow(/cusipOfIsin/);
    else expect(cusipOfIsin(c.raw)).toBe(c.expect);
  });
});
