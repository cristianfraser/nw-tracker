import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { checkPlIdentity, comparePlGrains, dailyPlByMonth } from "./plIdentity.js";

const days = (month: string, pls: (number | null)[]) =>
  pls.map((pl, i) => ({ as_of_date: `${month}-${String(i + 1).padStart(2, "0")}`, pl }));

afterAll(() => {
  db.prepare(`DELETE FROM identity_check_streaks WHERE condition_key LIKE 'pl-identity:%'`).run();
});

describe("P/L identity (I6)", () => {
  it("sums each month's days and marks a month with a day without P/L as partial", () => {
    const m = dailyPlByMonth([...days("2098-01", [1, 2, 3]), ...days("2098-02", [null, 5])]);
    expect(m.get("2098-01")).toEqual({ sum: 6, partial: false });
    expect(m.get("2098-02")).toEqual({ sum: 5, partial: true });
  });

  it("judges only whole closed months, to two of the unit's coins", () => {
    const daily = dailyPlByMonth([
      ...days("2098-01", [100, 50.005]),
      ...days("2098-02", [10, 20]),
      ...days("2098-03", [null, 7]),
      ...days("2098-04", [1, 1]),
    ]);
    const monthly = [
      { as_of_date: "2098-01-31", nominal_pl: 150 },
      { as_of_date: "2098-02-28", nominal_pl: 29.97 },
      { as_of_date: "2098-03-31", nominal_pl: 999 },
      { as_of_date: "2098-04-02", nominal_pl: 999 },
    ];
    // USD: January is half a cent off (inside two cents); February three cents off; March partial;
    // April the month in progress.
    const v = comparePlGrains("usd", "g", daily, monthly, "2098-04-02");
    expect(v.checked).toBe(2);
    expect(v.differences).toEqual([{ scope: "g", month: "2098-02", daily: 30, monthly: 29.97 }]);
    // Pesos: two pesos is the tolerance, so the same months agree.
    expect(comparePlGrains("clp", "g", daily, monthly, "2098-04-02").differences).toEqual([]);
  });

  it("sets aside the months it is told to (a debt member's first months)", () => {
    const daily = dailyPlByMonth([...days("2098-01", [5]), ...days("2098-02", [7])]);
    const monthly = [
      { as_of_date: "2098-01-31", nominal_pl: 0 },
      { as_of_date: "2098-02-28", nominal_pl: 7 },
    ];
    expect(comparePlGrains("clp", "g", daily, monthly, "2098-04-01").differences).toHaveLength(1);
    expect(comparePlGrains("clp", "g", daily, monthly, "2098-04-01", new Set(["2098-01"]))).toEqual({ checked: 1, differences: [] });
  });

  it("throws on a whole month of daily P/L with no monthly P/L", () => {
    expect(() =>
      comparePlGrains("clp", "g", dailyPlByMonth(days("2098-01", [1])), [{ as_of_date: "2098-01-31", nominal_pl: null }], "2098-03-01")
    ).toThrow(/no monthly P\/L/);
  });

  it("reads an empty month as zero while a member is left out of returns whole, and still finds a day that counts it", () => {
    const monthly = [{ as_of_date: "2098-01-31", nominal_pl: null }];
    const leftOut = (ymd: string) => ymd === "2098-01-31";
    expect(comparePlGrains("clp", "g", dailyPlByMonth(days("2098-01", [0, 0])), monthly, "2098-03-01", new Set(), leftOut)).toEqual({ checked: 1, differences: [] });
    expect(comparePlGrains("clp", "g", dailyPlByMonth(days("2098-01", [0, 50])), monthly, "2098-03-01", new Set(), leftOut).differences).toEqual([
      { scope: "g", month: "2098-01", daily: 50, monthly: 0 },
    ]);
  });

  it("finds the two grains equal on the synthetic person, in every core unit", async () => {
    for (const unit of ["clp", "usd", "eur"] as const) {
      const v = await checkPlIdentity(unit);
      expect(v.checked).toBeGreaterThan(0);
      expect(v.differences, unit).toEqual([]);
    }
  });
});
