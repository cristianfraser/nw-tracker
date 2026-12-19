import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { formatDj1929Csv, parseDj1929Csv, type Dj1929CsvRow } from "./dj1929Csv.js";

type Cases = {
  file: { rows: Dj1929CsvRow[]; expected: string };
  failures: { name: string; rows: Dj1929CsvRow[]; throws: string }[];
  reads: { name: string; text: string; rows: Dj1929CsvRow[] }[];
  parseFailures: { name: string; text: string; throws: string }[];
};
const cases = readCaseFile<Cases>("dj1929CsvCases.json");

describe("DJ 1929 importer file (data/dj1929CsvCases.json)", () => {
  it("writes the whole file byte for byte", () => {
    expect(formatDj1929Csv(cases.file.rows)).toBe(cases.file.expected);
  });

  it("ends every line in CRLF with 19 fields", () => {
    const out = formatDj1929Csv(cases.file.rows);
    expect(out.endsWith("\r\n")).toBe(true);
    for (const l of out.split("\r\n").slice(0, -1)) expect(l.split(";")).toHaveLength(19);
  });

  for (const c of cases.failures) {
    it(`throws: ${c.name}`, () => {
      expect(() => formatDj1929Csv(c.rows)).toThrow(c.throws);
    });
  }

  it("reads the file back into the rows it was written from", () => {
    expect(parseDj1929Csv(cases.file.expected)).toEqual(cases.file.rows);
  });

  for (const c of cases.reads) {
    it(`reads: ${c.name}`, () => {
      expect(parseDj1929Csv(c.text)).toEqual(c.rows);
    });
  }

  for (const c of cases.parseFailures) {
    it(`refuses to read: ${c.name}`, () => {
      expect(() => parseDj1929Csv(c.text)).toThrow(c.throws);
    });
  }
});
