import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { personHolidayCalendars } from "../marketHolidays.js";
import { usBankHolidayKey } from "../usBankCalendar.js";
import { holidaysOn } from "./holidaysOn.js";

/** The holidays the calendar surfaces show per day (`holidaysOn`), over the test person's three calendars. */
describe("holidaysOn", () => {
  afterAll(() => {
    db.prepare(`INSERT OR IGNORE INTO person_holiday_calendars (code) VALUES ('us_bank'), ('nyse')`).run();
  });

  it("stacks a day's calendars in the fixed order, one entry each", () => {
    expect(personHolidayCalendars()).toEqual(["chile", "nyse", "us_bank"]);
    expect(holidaysOn("2026-12-25")).toEqual([
      { calendar: "chile", key: "christmas" },
      { calendar: "nyse", key: "christmas" },
      { calendar: "us_bank", key: "christmas" },
    ]);
  });

  it("names a day only the banks (or only the exchange) close, and an ordinary day not at all", () => {
    expect(holidaysOn("2027-10-11").map((h) => h.calendar)).toContain("us_bank");
    expect(holidaysOn("2027-10-11").some((h) => h.calendar === "nyse")).toBe(false);
    expect(holidaysOn("2027-03-26")).toEqual([
      { calendar: "chile", key: "good_friday" },
      { calendar: "nyse", key: "good_friday" },
    ]);
    expect(holidaysOn("2027-06-02")).toEqual([]);
  });

  it("shows only the calendars the person has", () => {
    db.prepare(`DELETE FROM person_holiday_calendars WHERE code IN ('us_bank', 'nyse')`).run();
    expect(holidaysOn("2026-12-25")).toEqual([{ calendar: "chile", key: "christmas" }]);
  });

  it("throws past a stored calendar's coverage", () => {
    db.prepare(`INSERT OR IGNORE INTO person_holiday_calendars (code) VALUES ('nyse')`).run();
    expect(() => holidaysOn("2099-01-04")).toThrow(/listed through/);
  });
});

describe("usBankHolidayKey", () => {
  it("names the Federal Reserve's days and observes none on a Saturday", () => {
    expect(usBankHolidayKey("2026-10-12")).toBe("us_columbus_day");
    expect(usBankHolidayKey("2026-11-11")).toBe("us_veterans_day");
    expect(usBankHolidayKey("2026-07-03")).toBeNull();
    expect(usBankHolidayKey("2023-01-02")).toBe("new_year");
  });
});
