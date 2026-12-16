/**
 * The one reader of the holidays the calendar surfaces show (docs/holiday-calendars-plan.md, wave 4):
 * a day's holiday per calendar of the person's `person_holiday_calendars`, in the fixed display order
 * (Chile, NYSE, US banks). The stored calendars throw past their coverage (the calendar's window is
 * refused first); the US banks' are rules.
 */
import type { HolidayDisplayCalendar } from "nw-tracker-contracts";
import { chileHolidayKey, nyseHolidayKey, personHolidayCalendars } from "../marketHolidays.js";
import { usBankHolidayKey } from "../usBankCalendar.js";

export type DayHoliday = { calendar: HolidayDisplayCalendar; key: string };

export function holidaysOn(ymd: string): DayHoliday[] {
  const out: DayHoliday[] = [];
  for (const calendar of personHolidayCalendars()) {
    const key = calendar === "chile" ? chileHolidayKey(ymd) : calendar === "nyse" ? nyseHolidayKey(ymd) : usBankHolidayKey(ymd); // convention-ok: a holiday calendar code, not a market id
    if (key != null) out.push({ calendar, key });
  }
  return out;
}
