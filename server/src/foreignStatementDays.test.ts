import { describe, expect, it } from "vitest";
import { resolveStatementDays } from "./foreignStatementDays.js";

const either = (md: string, proved: string[] = []) => ({ dates: [`2097-${md}`, `2098-${md}`], proved });

describe("the dates of a statement that prints no year", () => {
  it("takes a day with one date, and leaves an ambiguous one open", () => {
    expect(resolveStatementDays([{ dates: ["2097-11-02"], proved: ["2097-11-02"] }])).toEqual(["2097-11-02"]);
    expect(resolveStatementDays([either("10-08")])).toBe("open");
    expect(resolveStatementDays([])).toEqual([]);
  });
  it("a proved day settles the days it orders", () => {
    // Later than a day proved in 2098, so 2098 too.
    expect(resolveStatementDays([either("10-08", ["2098-10-08"]), either("10-09")])).toEqual(["2098-10-08", "2098-10-09"]);
    // Before it, either year fits.
    expect(resolveStatementDays([either("10-08"), either("10-09", ["2098-10-09"])])).toBe("open");
    expect(resolveStatementDays([either("10-08"), either("10-09", ["2097-10-09"])])).toEqual(["2097-10-08", "2097-10-09"]);
  });
  it("dates that cannot go forward, or a day both years prove, are not guessed", () => {
    expect(resolveStatementDays([either("10-08", ["2098-10-08"]), either("10-07", ["2098-10-07"])])).toBe("contradicted");
    expect(resolveStatementDays([either("10-08", ["2097-10-08", "2098-10-08"])])).toBe("open");
  });
});
