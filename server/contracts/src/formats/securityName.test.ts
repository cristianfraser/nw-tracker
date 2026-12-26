import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { listingsNamed, securityNameKey } from "./securityName.js";

describe("securityNameKey (case table)", () => {
  const cases = readCaseFile<{ same: [string, string][]; different: [string, string][] }>("securityNameCases.json");
  it.each(cases.same)("«%s» is «%s»", (a, b) => expect(securityNameKey(a)).toBe(securityNameKey(b)));
  it.each(cases.different)("«%s» is not «%s»", (a, b) => expect(securityNameKey(a)).not.toBe(securityNameKey(b)));
});

it("listingsNamed takes any printed name of a listing, and nothing for a name with no letters", () => {
  const listings = [{ names: ["Vitest Harbor Holdi", "Vitest Harbor Holdings Inc."] }, { names: ["--"] }];
  expect(listingsNamed("Vitest Harbor Holdings", listings)).toEqual([listings[0]]);
  expect(listingsNamed("…", listings)).toEqual([]);
});
