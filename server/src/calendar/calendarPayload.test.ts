import { describe, expect, it } from "vitest";
import { addCalendarMonths } from "nw-tracker-contracts";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { InputError } from "../inputError.js";
import { CHILE_HOLIDAYS_COVERED_THROUGH_YEAR } from "../marketHolidays.js";
import { buildUpcomingPayments, UPCOMING_PAYMENTS_HORIZON_MONTHS } from "../upcomingPayments.js";
import { buildCalendarPayloadFor, calendarRange } from "./calendarPayload.js";
import { buildCalendarEvents, pendingArrivalEvents } from "./calendarEvents.js";

const TODAY = chileCalendarTodayYmd();
const MONTH = TODAY.slice(0, 7);

describe("calendar payload", () => {
  it("lists every «Próximos pagos» item as an event with the same key, date and amounts", () => {
    for (const unit of ["clp", "usd"] as const) {
      const upcoming = buildUpcomingPayments(TODAY, unit);
      const calendar = buildCalendarPayloadFor(unit, MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS, TODAY);
      const events = new Map(calendar.months.flatMap((m) => m.days.flatMap((d) => d.events)).map((e) => [e.key, e]));
      for (const month of upcoming.months) {
        for (const item of month.items) {
          const e = events.get(item.key);
          expect(e, item.key).toBeDefined();
          expect(e!.date).toBe(item.due_iso);
          expect(e!.amount).toEqual(item.amount);
          expect(e!.amount_in_unit).toBe(item.amount_in_unit);
          expect(e!.direction).toBe("out");
          expect(e!.counts_in_totals).toBe(true);
          expect(e!.status === "overdue").toBe(item.overdue);
        }
      }
    }
  });

  it("serves every day of each month, totals the counted events, and keeps past days to their holiday", () => {
    const calendar = buildCalendarPayloadFor("clp", MONTH, 3, TODAY);
    expect(calendar.months.map((m) => m.month)).toEqual([MONTH, addCalendarMonths(MONTH, 1), addCalendarMonths(MONTH, 2)]);
    for (const m of calendar.months) {
      expect(m.days[0]!.date).toBe(`${m.month}-01`);
      let out = 0;
      for (const d of m.days) {
        if (d.date < TODAY) expect(d.events).toEqual([]);
        const counted = d.events.filter((e) => e.counts_in_totals && e.direction === "out");
        expect(d.out_total).toBe(counted.reduce((a, e) => a + (e.amount_in_unit ?? 0), 0));
        for (const e of d.events) expect(e.kind).not.toBe("holiday");
        if (d.holiday) expect(d.bank_day).toBe(false);
        out += d.out_total;
      }
      expect(m.out_total).toBe(out);
    }
    for (const e of calendar.overdue) expect(e.status).toBe("overdue");
  });

  it("names Chile's holidays on their days", () => {
    const calendar = buildCalendarPayloadFor("clp", "2027-09", 1, "2027-09-01");
    const holidays = calendar.months[0]!.days.filter((d) => d.holiday).map((d) => [d.date, d.holiday!.key]);
    expect(holidays).toEqual([
      ["2027-09-17", "national_holidays_extra_day"],
      ["2027-09-18", "independence_day"],
      ["2027-09-19", "army_day"],
    ]);
    const friday = calendar.months[0]!.days.find((d) => d.date === "2027-09-17")!;
    expect(friday.weekday).toBe(5);
    expect(friday.bank_day).toBe(false);
  });

  it("refuses a window before the current month, too long, or past the holiday list", () => {
    expect(() => calendarRange(addCalendarMonths(MONTH, -1), 6, TODAY)).toThrow(InputError);
    expect(() => calendarRange(MONTH, 13, TODAY)).toThrow(InputError);
    expect(() => calendarRange(MONTH, 0, TODAY)).toThrow(InputError);
    expect(() => calendarRange(`${CHILE_HOLIDAYS_COVERED_THROUGH_YEAR}-12`, 2, `${CHILE_HOLIDAYS_COVERED_THROUGH_YEAR}-12-01`)).toThrow(
      InputError
    );
  });

  it("carries no arrival until pending arrivals have a source", () => {
    const range = calendarRange(MONTH, 6, TODAY);
    expect(pendingArrivalEvents(TODAY, range)).toEqual([]);
    expect(buildCalendarEvents(TODAY, range).events.some((e) => e.kind === "arrival")).toBe(false);
  });
});
