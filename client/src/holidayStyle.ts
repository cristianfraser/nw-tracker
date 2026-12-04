import type { CSSProperties } from "react";
import type { CalendarDayDto } from "nw-tracker-contracts/dto";

type HolidayDisplayCalendar = CalendarDayDto["holidays"][number]["calendar"];

/**
 * How the calendar surfaces paint a holiday (docs/holiday-calendars-plan.md, wave 4): one background
 * layer per calendar, defined by a custom property in `styles/tokens.css` (`--holiday-cl` solid red,
 * `--holiday-us-nyse` thin stripes at 135°, `--holiday-us-bank` thicker stripes at 60°) and stacked
 * on a day several calendars close, in the server's calendar order. The rail's holiday column and the
 * month grid's cell share them, so a calendar looks the same on both.
 */
const LAYER_VAR: Record<HolidayDisplayCalendar, string> = {
  chile: "--holiday-cl",
  nyse: "--holiday-us-nyse",
  us_bank: "--holiday-us-bank",
};

/** The stacked layers of a day's calendars as an inline style; none when no calendar closes it. */
export function holidayLayers(calendars: readonly HolidayDisplayCalendar[]): CSSProperties | undefined {
  if (calendars.length === 0) return undefined;
  return { backgroundImage: calendars.map((c) => `var(${LAYER_VAR[c]})`).join(", ") };
}
