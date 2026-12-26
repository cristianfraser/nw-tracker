import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { listingsOfName, securityNameKey } from "./securityName.js";

describe("securityNameKey (case table)", () => {
  const cases = readCaseFile<{ same: [string, string][]; different: [string, string][] }>("securityNameCases.json");
  it.each(cases.same)("«%s» is «%s»", (a, b) => expect(securityNameKey(a)).toBe(securityNameKey(b)));
  it.each(cases.different)("«%s» is not «%s»", (a, b) => expect(securityNameKey(a)).not.toBe(securityNameKey(b)));
});

describe("listingsOfName", () => {
  const line = (...names: string[]) => ({ names });
  const found = (name: string, listings: { names: string[] }[]) => {
    const { exact, alike } = listingsOfName(name, listings);
    return [exact.length, alike.length];
  };

  it("holds a listing to its full name, not to the cut one", () => {
    expect(found("Vitest Harbor Holdi", [line("Vitest Harbor Holdings Inc.", "Vitest Harbor Holdi")])).toEqual([0, 1]);
    expect(found("Vitest Harbor Holdings Inc", [line("Vitest Harbor Holdings Inc.", "Vitest Harbor Holdi")])).toEqual([1, 1]);
  });

  it.each(["Vitest Harbor, Inc. Class B", "Vitest Harbor AG", "Vitest Harbor Inc. American Depositary Shares", "Vitest Harbor Preferred Stock Series D"])("counts «%s» as another line of the company", (other) => {
    expect(found("Vitest Harbor Inc.", [line("Vitest Harbor, Inc."), line(other)])).toEqual([1, 2]);
  });

  it("leaves out another company, and everything for a name with no letters", () => {
    expect(found("Vitest Harbor Inc.", [line("Vitest Harbor, Inc."), line("Vitest Harbor Holdings Inc."), line("--")])).toEqual([1, 1]);
    expect(found("…", [line("--")])).toEqual([0, 0]);
  });
});
