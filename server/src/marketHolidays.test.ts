import { lastChileBankDayOfMonth } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  chileHolidaysCoveredThroughYear,
  chileHolidayKey,
  isChileBankHoliday,
  isChileBusinessDay,
  isChileHoliday,
  nextChileBusinessDayYmd,
} from "./marketHolidays.js";

describe("Chile holidays", () => {
  it("reads the list with a name per date, the Monday moves included", () => {
    expect(chileHolidayKey("2027-06-28")).toBe("saint_peter_and_paul");
    expect(chileHolidayKey("2028-10-27")).toBe("evangelical_churches_day");
    expect(chileHolidayKey("2027-06-29")).toBeNull();
    expect(isChileBusinessDay("2027-09-17")).toBe(false);
    expect(nextChileBusinessDayYmd("2027-09-16")).toBe("2027-09-20");
  });

  it("covers 2029-2030 by the laws' rules: a Friday moved to Monday, a Wednesday Reformation Day to Friday, 20 September on a Friday", () => {
    expect(chileHolidaysCoveredThroughYear()).toBe(2030);
    expect(chileHolidayKey("2029-07-02")).toBe("saint_peter_and_paul");
    expect(chileHolidayKey("2029-10-15")).toBe("meeting_of_two_worlds");
    expect(chileHolidayKey("2029-11-02")).toBe("evangelical_churches_day");
    expect(chileHolidayKey("2029-09-17")).toBe("national_holidays_extra_day");
    expect(chileHolidayKey("2030-09-20")).toBe("national_holidays_extra_day");
    expect(chileHolidayKey("2030-06-29")).toBe("saint_peter_and_paul");
    expect(nextChileBusinessDayYmd("2029-09-14")).toBe("2029-09-20");
  });

  it("names no day past the list: the calendar's reader throws there", () => {
    const after = `${chileHolidaysCoveredThroughYear() + 1}-01-02`;
    expect(() => chileHolidayKey(after)).toThrow(/listed through/);
  });

  it("holds no holiday before the list's first year (history reads weekdays only)", () => {
    expect(chileHolidayKey("2024-01-01")).toBeNull();
  });
});

describe("the holiday tables", () => {
  it("keep 31 December a bank holiday that is no public one", () => {
    expect(isChileBankHoliday("2026-12-31")).toBe(true);
    expect(isChileHoliday("2026-12-31")).toBe(false);
    expect(chileHolidayKey("2026-12-31")).toBeNull();
    expect(isChileBusinessDay("2026-12-31")).toBe(true);
    expect(lastChileBankDayOfMonth("2026-12")).toBe("2026-12-30");
  });

  it("name every stored holiday with a key the client has a name for", () => {
    const { keys } = JSON.parse(readFileSync(new URL("../contracts/data/holidayKeys.json", import.meta.url), "utf-8")) as { keys: string[] };
    const stored = (db.prepare(`SELECT DISTINCT key FROM holidays`).all() as { key: string }[]).map((r) => r.key);
    expect(stored.filter((k) => !keys.includes(k))).toEqual([]);
  });
});
