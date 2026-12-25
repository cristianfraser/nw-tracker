import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { isPdfFileName } from "./pdfFileName.js";

describe("isPdfFileName (shared case table)", () => {
  const cases = readCaseFile<{ cases: { name: string; expect: boolean }[] }>("pdfFileNameCases.json").cases;
  it.each(cases)("«$name» → $expect", (c) => {
    expect(isPdfFileName(c.name)).toBe(c.expect);
  });
});
