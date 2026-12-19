import { describe, expect, it } from "vitest";
import { cusipOfIsin, dj1929TaxIdOfIsin } from "./cusip.js";
import { readCaseFile } from "./caseFile.js";

describe("cusipOfIsin (shared case table)", () => {
  const cases = readCaseFile<{ cusipOfIsin: { raw: string; expect: string | null }[] }>("cusipOfIsinCases.json").cusipOfIsin;
  it.each(cases)("«$raw» → $expect", (c) => {
    if (c.expect === null) expect(() => cusipOfIsin(c.raw)).toThrow(/cusipOfIsin/);
    else expect(cusipOfIsin(c.raw)).toBe(c.expect);
  });
});

describe("dj1929TaxIdOfIsin (shared case table)", () => {
  const cases = readCaseFile<{ dj1929TaxIdOfIsin: { raw: string; expect: { taxId: string; country: string } | null }[] }>("cusipOfIsinCases.json").dj1929TaxIdOfIsin;
  it.each(cases)("$raw", (c) => {
    if (c.expect === null) expect(() => dj1929TaxIdOfIsin(c.raw)).toThrow(/dj1929TaxIdOfIsin/);
    else expect(dj1929TaxIdOfIsin(c.raw)).toEqual(c.expect);
  });
});
