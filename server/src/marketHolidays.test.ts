import { HOLIDAY_KEYS } from "nw-tracker-contracts";
import { lastChileBankDayOfMonth } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { describe, expect, it } from "vitest";
import {
  chileHolidaysCoveredThroughYear,
  chileHolidayKey,
  isChileBankDay,
  isChileBankHoliday,
  isChileBusinessDay,
  isChileHoliday,
  nextChileBankDayYmd,
  nextChileBusinessDayYmd,
  priorChileBankDayYmd,
  priorChileBusinessDayYmd,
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
    const stored = (db.prepare(`SELECT DISTINCT key FROM holidays`).all() as { key: string }[]).map((r) => r.key);
    expect(stored.filter((k) => !HOLIDAY_KEYS.includes(k))).toEqual([]);
  });
});

describe("Chile bank days", () => {
  it("a bank-only holiday closes the banks and nothing else: the general working day does not change", () => {
    // Wednesday 2026-12-30, Thursday the 31st (bank-only), Friday 1 January, then the weekend.
    expect(isChileBankDay("2026-12-31")).toBe(false);
    expect(nextChileBankDayYmd("2026-12-30")).toBe("2027-01-04");
    expect(priorChileBankDayYmd("2027-01-04")).toBe("2026-12-30");
    expect(isChileBusinessDay("2026-12-31")).toBe(true);
    expect(nextChileBusinessDayYmd("2026-12-30")).toBe("2026-12-31");
    expect(priorChileBusinessDayYmd("2027-01-04")).toBe("2026-12-31");
    // An ordinary day and a public holiday read alike in both.
    expect([isChileBankDay("2026-12-30"), isChileBusinessDay("2026-12-30")]).toEqual([true, true]);
    expect([isChileBankDay("2027-01-01"), isChileBusinessDay("2027-01-01")]).toEqual([false, false]);
  });

  it("closes every day the calendar stores as bank-only, whatever its date", () => {
    const bankOnly = (db.prepare(`SELECT date FROM holidays WHERE calendar = 'chile' AND bank_only = 1`).all() as { date: string }[]).map((r) => r.date);
    expect(bankOnly.length).toBeGreaterThan(0);
    for (const day of bankOnly) {
      expect(isChileBankDay(day), day).toBe(false);
      expect(isChileHoliday(day), day).toBe(false);
    }
  });
});
