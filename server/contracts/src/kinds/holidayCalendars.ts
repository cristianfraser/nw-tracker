import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";
import { HOLIDAY_CALENDAR_CODES, HOLIDAY_KEYS } from "../holidayNames.js";

const day = z.iso.date();

/**
 * One read of the holiday libraries (docs/holiday-calendars-plan.md): per calendar, every holiday
 * of a window of years, replacing what the window held. `monthly_check` (once a month) is the
 * reference page's reading of Chile's public holidays, compared with what the server holds after
 * the write; it never changes a holiday, a difference is one notification.
 */
export const holidayCalendarsKind = defineIngestKind({
  kind: "calendar.holidays",
  schema_version: 1,
  description: "The holiday calendars (Chile, NYSE) as the maintained library lists them, with a monthly check against feriados.cl.",
  ref: "read",
  payload: z
    .object({
      read_at: z.iso.datetime(),
      library_version: z.string().trim().min(1).max(40),
      calendars: z
        .array(
          z
            .object({
              calendar: z.enum(HOLIDAY_CALENDAR_CODES),
              from_year: z.number().int().min(1990).max(2200),
              through_year: z.number().int().min(1990).max(2200),
              days: z
                .array(
                  z
                    .object({
                      date: day,
                      key: z.string().refine((k) => HOLIDAY_KEYS.includes(k), { message: "unknown holiday key" }),
                      /** A bank holiday that is no public one (Chile's 31 December). */
                      bank_only: z.boolean(),
                    })
                    .strict()
                )
                .max(5000),
            })
            .strict()
            .refine((c) => c.from_year <= c.through_year, { message: "from_year is after through_year" })
        )
        .min(1),
      monthly_check: z
        .object({
          source_url_base: z.url(),
          /** One entry per year read; `dates` null when the page could not be read or lists none. */
          years: z.array(z.object({ year: z.number().int(), dates: z.array(day).nullable(), error: z.string().max(300).nullable() }).strict()).min(1),
        })
        .strict()
        .nullable(),
    })
    .strict(),
});

export type HolidayCalendarsPayload = z.infer<typeof holidayCalendarsKind.payload>;

/** `details` of an applied `calendar.holidays`. */
export type HolidayCalendarsApplyDetails = {
  changes: { calendar: string; added: string[]; removed: string[]; rekeyed: string[] }[];
  check_differences: number | null;
};
