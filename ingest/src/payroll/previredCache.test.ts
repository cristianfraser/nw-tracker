import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cachedPdfText, monthsToSend, readSentMonths, recordSentMonths } from "./previredCache.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-previred-cache-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("Previred readings kept between runs", () => {
  it("reads a PDF's text once per content, and again when the file changes", () => {
    const dir = fs.mkdtempSync(path.join(root, "text-"));
    const pdf = path.join(dir, "2030-01.pdf");
    fs.writeFileSync(pdf, "%PDF synthetic one");
    let reads = 0;
    const read = (f: string) => `text of ${fs.readFileSync(f, "utf8")} #${++reads}`;
    expect(cachedPdfText(dir, pdf, read)).toBe("text of %PDF synthetic one #1");
    expect(cachedPdfText(dir, pdf, read)).toBe("text of %PDF synthetic one #1");
    fs.writeFileSync(pdf, "%PDF synthetic two");
    expect(cachedPdfText(dir, pdf, read)).toBe("text of %PDF synthetic two #2");
    expect(reads).toBe(2);
  });

  it("sends only months whose payload changed since the last accepted send, all of them when forced", () => {
    const dir = fs.mkdtempSync(path.join(root, "sent-"));
    const jan = { period_month: "2030-01", uf: 1 };
    const feb = { period_month: "2030-02", uf: 2 };
    expect(monthsToSend([jan, feb], readSentMonths(dir), false)).toEqual([jan, feb]);
    recordSentMonths(dir, readSentMonths(dir), [jan, feb]);

    const sent = readSentMonths(dir);
    const febFixed = { ...feb, uf: 2.5 };
    const mar = { period_month: "2030-03", uf: 3 };
    expect(monthsToSend([jan, febFixed, mar], sent, false)).toEqual([febFixed, mar]);
    expect(monthsToSend([jan, feb], sent, true)).toEqual([jan, feb]);

    // A later send keeps the months it did not carry.
    recordSentMonths(dir, sent, [mar]);
    expect(monthsToSend([jan, feb, mar], readSentMonths(dir), false)).toEqual([]);
  });

  it("refuses a sent file without its months object rather than treating every month as new", () => {
    const dir = fs.mkdtempSync(path.join(root, "broken-"));
    fs.writeFileSync(path.join(dir, ".sent.json"), JSON.stringify({ other: 1 }));
    expect(() => readSentMonths(dir)).toThrow(/months/);
  });
});
