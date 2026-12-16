import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { checkSeriesIdentity, compareOverviewGrains, nextSeriesStreak } from "./seriesIdentity.js";

const month = (as_of_date: string, total_nw: number | null, invested: number | null) => ({ as_of_date, total_nw, invested });
const day = (as_of_date: string, net_worth: number | null, invested: number | null) => ({ as_of_date, net_worth, invested });

describe("compareOverviewGrains", () => {
  it("compares only shared past month-ends, to two of the unit's coins", () => {
    const v = compareOverviewGrains(
      "clp",
      [month("2097-01-31", 1000, 400), month("2097-02-28", 2000, 500), month("2097-03-15", 9, 9), month("2097-04-30", 1, 1)],
      [day("2097-01-31", 1001.5, 400), day("2097-02-28", 2003, null), day("2097-03-15", 1, 1)],
      "2097-03-15"
    );
    expect(v.checked).toBe(2);
    expect(v.differences).toEqual([
      { date: "2097-02-28", line: "net_worth", daily: 2003, monthly: 2000 },
      { date: "2097-02-28", line: "invested", daily: null, monthly: 500 },
    ]);
  });

  it("throws on a figure that is not a number", () => {
    expect(() => compareOverviewGrains("usd", [month("2097-01-31", 1, 1)], [{ as_of_date: "2097-01-31", net_worth: "1", invested: 1 }], "2097-02-01")).toThrow(
      /daily net_worth on 2097-01-31/
    );
  });
});

describe("nextSeriesStreak", () => {
  it("counts warms with one unchanged difference, restarts on another, clears on agreement", () => {
    expect(nextSeriesStreak("a", null)).toBe(1);
    expect(nextSeriesStreak("a", { signature: "a", streak: 1 })).toBe(2);
    expect(nextSeriesStreak("b", { signature: "a", streak: 2 })).toBe(1);
    expect(nextSeriesStreak("", { signature: "a", streak: 2 })).toBe(0);
  });
});

describe("checkSeriesIdentity on the Vitest person", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'series-identity:%'`).run();
  });

  it("finds the monthly and daily net-worth charts equal at every shared past month-end", async () => {
    const v = await checkSeriesIdentity("clp", 400);
    expect(v.checked).toBeGreaterThan(6);
    expect(v.differences).toEqual([]);
  });
});
