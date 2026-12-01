import { describe, expect, it } from "vitest";
import {
  CHILE_HOLIDAYS_COVERED_THROUGH_YEAR,
  chileHolidayKey,
  isChileBusinessDay,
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

  it("names no day past the list: the calendar's reader throws there", () => {
    const after = `${CHILE_HOLIDAYS_COVERED_THROUGH_YEAR + 1}-01-02`;
    expect(() => chileHolidayKey(after)).toThrow(/listed through/);
  });

  it("holds no holiday before the list's first year (history reads weekdays only)", () => {
    expect(chileHolidayKey("2024-01-01")).toBeNull();
  });
});
