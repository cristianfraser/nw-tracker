import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

const day = z.iso.date();
const hhmm = z.string().regex(/^[0-2]\d:[0-5]\d$/);
/** A session's local open, close, lunch break start and end (the break both null or both set). */
const times = z
  .tuple([hhmm, hhmm, hhmm.nullable(), hhmm.nullable()])
  .refine(([, , bs, be]) => (bs == null) === (be == null), { message: "a lunch break with one end" });

/**
 * One exchange's sessions over a window of days, compactly (`ingest/python/market_sessions.py`,
 * the `exchange_calendars` library; docs/history/market-data-model-plan.md phase 3): eras of usual times
 * (each from its first day on), the weekdays it is closed, the weekdays whose times differ from
 * their era's, and any weekend session. Every other weekday trades at its era's times. All times
 * are the exchange's local wall clock.
 */
export const marketCalendarSchema = z
  .object({
    calendar_code: z.string().regex(/^[A-Z0-9]{3,8}$/),
    time_zone: z.string().trim().min(1).max(60),
    from: day,
    through: day,
    eras: z
      .array(z.object({ from: day, open: hhmm, close: hhmm, break_start: hhmm.nullable(), break_end: hhmm.nullable() }).strict())
      .min(1),
    closed: z.array(day).max(2000),
    special: z.record(day, times),
    weekend: z.record(day, times),
  })
  .strict()
  .refine((c) => c.from <= c.through, { message: "from is after through" });

export type MarketCalendar = z.infer<typeof marketCalendarSchema>;

/**
 * The exchanges' sessions (`calendar.sessions`): per calendar code, the window of days replaces
 * the sessions of every market whose `calendar_code` it is.
 */
export const marketSessionsKind = defineIngestKind({
  kind: "calendar.sessions",
  schema_version: 1,
  description: "Exchange sessions (open, close, lunch break, early closes) as the exchange_calendars library lists them.",
  ref: "read",
  payload: z
    .object({
      read_at: z.iso.datetime(),
      library_version: z.string().trim().min(1).max(40),
      calendars: z.array(marketCalendarSchema).min(1),
    })
    .strict(),
});

export type MarketSessionsPayload = z.infer<typeof marketSessionsKind.payload>;

/** `details` of an applied `calendar.sessions`: per market, the days whose session appeared, went or moved. */
export type MarketSessionsApplyDetails = {
  changes: { market: string; added: string[]; removed: string[]; retimed: string[] }[];
  unused_calendars: string[];
};
