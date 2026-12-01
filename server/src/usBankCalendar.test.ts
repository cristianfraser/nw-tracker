/**
 * The US banks' calendar: the Federal Reserve's observed holidays by rule (a Sunday holiday moves to
 * Monday, a Saturday one is not observed), the day a payroll deposit lands, and a biweekly schedule.
 */
import { describe, expect, it } from "vitest";
import { isUsBankBusinessDay, usBankHolidays, usBiweeklyPayDates, usPayDateOn } from "./usBankCalendar.js";

describe("US bank calendar", () => {
  it("lists the Federal Reserve's holidays of a year", () => {
    expect([...usBankHolidays(2026)].sort()).toEqual([
      "2026-01-01",
      "2026-01-19", // Martin Luther King Jr. Day, third Monday
      "2026-02-16", // Washington's Birthday, third Monday
      "2026-05-25", // Memorial Day, last Monday
      "2026-06-19", // Juneteenth, a Friday
      // July 4, 2026 is a Saturday: not observed by the Federal Reserve.
      "2026-09-07", // Labor Day
      "2026-10-12", // Columbus Day
      "2026-11-11", // Veterans Day
      "2026-11-26", // Thanksgiving, fourth Thursday
      "2026-12-25",
    ]);
    // A Sunday holiday is observed the Monday after.
    expect(usBankHolidays(2023).has("2023-01-02")).toBe(true);
    // Juneteenth is a holiday from 2021.
    expect(usBankHolidays(2020).has("2020-06-19")).toBe(false);
  });

  it("is open on Good Friday and on a Saturday holiday's Friday", () => {
    expect(isUsBankBusinessDay("2025-04-18")).toBe(true);
    expect(isUsBankBusinessDay("2026-07-03")).toBe(true);
    expect(isUsBankBusinessDay("2026-06-20")).toBe(false);
  });

  it("lands a deposit on the business day on or before its scheduled day", () => {
    expect(usPayDateOn("2025-07-04")).toBe("2025-07-03");
    expect(usPayDateOn("2026-12-25")).toBe("2026-12-24");
    expect(usPayDateOn("2025-04-18")).toBe("2025-04-18");
  });

  it("schedules every 14 days from the anchor, by landing day, through the regime's end", () => {
    // Fridays from 2025-01-03: July 4 lands on Thursday the 3rd.
    expect(usBiweeklyPayDates("2025-01-03", "2025-07-01", "2025-07-31", null)).toEqual([
      { nominal: "2025-07-04", paid: "2025-07-03" },
      { nominal: "2025-07-18", paid: "2025-07-18" },
    ]);
    // A pay is placed by the day it lands: a window ending on the 3rd takes the 4th's pay.
    expect(usBiweeklyPayDates("2025-01-03", "2025-07-01", "2025-07-03", null)).toEqual([{ nominal: "2025-07-04", paid: "2025-07-03" }]);
    expect(usBiweeklyPayDates("2025-01-03", "2025-07-01", "2025-07-31", "2025-07-10")).toEqual([{ nominal: "2025-07-04", paid: "2025-07-03" }]);
    // Nothing before the anchor.
    expect(usBiweeklyPayDates("2025-07-18", "2025-07-01", "2025-07-31", null)).toEqual([{ nominal: "2025-07-18", paid: "2025-07-18" }]);
  });
});
