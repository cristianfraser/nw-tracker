/**
 * `GET /api/calendar`'s payload (docs/calendar-plan.md §2.4): the events of `buildCalendarEvents`
 * placed on the days of each month, converted into the display unit by the rule «Upcoming»
 * uses (`upcomingMonthsInUnit`: today's mid, each currency a card owes converted on its own, every
 * figure rounded to the unit's coin), with the day and month totals of the events that count.
 */
import type { CalendarDayDto, CalendarDto, CalendarEventDto, CalendarEventKind, CalendarRangeDto } from "nw-tracker-contracts/dto";
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import { addCalendarMonths, addDaysIso, monthEndUtcYmd } from "nw-tracker-contracts";
import { getAggregationCached } from "../cacheRegistry.js";
import { cacheKeyCalendar } from "../cacheFamilies.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { roundToCurrency } from "../displayUnits.js";
import { InputError } from "../inputError.js";
import { chileHolidaysCoveredThroughYear, isChileBankDay, personHolidayCalendars } from "../marketHolidays.js";
import { holidaysOn } from "./holidaysOn.js";
import { convertCurrency, type CurrencyCode } from "../rates.js";
import { UPCOMING_PAYMENTS_HORIZON_MONTHS } from "../upcomingPayments.js";
import { compareEventsAsStated } from "./eventOrder.js";
import { buildCalendarEvents, isUndatedDelivery, type CalendarEvent } from "./calendarEvents.js";

/** The default window: the «Upcoming» horizon. */
export const CALENDAR_DEFAULT_MONTHS = UPCOMING_PAYMENTS_HORIZON_MONTHS;
export const CALENDAR_MAX_MONTHS = 12;


/** Within a day: what needs attention first, then money in, then by kind, then name. */
const KIND_ORDER: Record<CalendarEventKind, number> = {
  salary: 0,
  arrival: 1,
  card_payment: 2,
  mortgage: 3,
  bill: 4,
  declared_payment: 5,
  automatic_charge: 6,
  card_close: 7,
  delivery: 8,
  promotion: 9,
  document: 10,
};

export function compareCalendarEvents(a: CalendarEventDto, b: CalendarEventDto): number {
  // What is still to do first; what happened (a payment made, a delivery, a close, money landed) last.
  const urgent = (e: CalendarEventDto) =>
    e.status === "overdue" || e.status === "late" ? 0 : e.status === "paid" || e.status === "done" ? 2 : 1;
  const inFirst = (e: CalendarEventDto) => (e.direction === "in" ? 0 : 1);
  return (
    urgent(a) - urgent(b) ||
    inFirst(a) - inFirst(b) ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    compareEventsAsStated(a, b)
  );
}

/** Each event's amount in `unit` at `today`'s mid (`upcomingMonthsInUnit`'s rule). */
export function calendarEventsInUnit(events: readonly CalendarEvent[], unit: CurrencyCode, today: string): CalendarEventDto[] {
  const inUnit = (amount: number, from: CurrencyCode): number => {
    const v = convertCurrency(amount, from, unit, today, { side: "mid" });
    if (v == null || !Number.isFinite(v)) throw new Error(`calendar: no ${from}→${unit} rate on or before ${today}`);
    return roundToCurrency(v, unit);
  };
  return events.map(({ owed_by_currency, range_to, ...e }) => {
    let amountInUnit: number | null = null;
    if (owed_by_currency != null) {
      let sum = 0;
      for (const [currency, owed] of Object.entries(owed_by_currency)) if (owed > 0) sum += inUnit(owed, currency);
      amountInUnit = roundToCurrency(sum, unit);
    } else if (e.amount != null) {
      amountInUnit = inUnit(e.amount.value, e.amount.currency);
    }
    const dateTo = range_to ?? e.date;
    return { ...e, date_to: dateTo, ongoing: e.date < today && dateTo >= today, amount_in_unit: amountInUnit };
  });
}

/** ISO weekday (1 = Monday … 7 = Sunday). */
function isoWeekday(ymd: string): CalendarDayDto["weekday"] {
  const [y, m, d] = ymd.split("-").map(Number);
  const w = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return (w === 0 ? 7 : w) as CalendarDayDto["weekday"];
}

/** Validates the window and gives its first and last day. */
export function calendarRange(fromMonth: string, months: number, today: string): { from: string; to: string } {
  if (!/^\d{4}-\d{2}$/.test(fromMonth)) throw new InputError(`from must be YYYY-MM, got ${fromMonth}`);
  if (!Number.isInteger(months) || months < 1 || months > CALENDAR_MAX_MONTHS) {
    throw new InputError(`months must be 1–${CALENDAR_MAX_MONTHS}, got ${months}`);
  }
  if (fromMonth < today.slice(0, 7)) throw new InputError(`the calendar looks forward: from ${fromMonth} is before ${today.slice(0, 7)}`);
  const lastMonth = addCalendarMonths(fromMonth, months - 1);
  if (Number(lastMonth.slice(0, 4)) > chileHolidaysCoveredThroughYear()) {
    throw new InputError(`Chile holidays are listed through ${chileHolidaysCoveredThroughYear()}; ${lastMonth} is past them`);
  }
  return { from: `${fromMonth}-01`, to: monthEndUtcYmd(lastMonth) };
}

/**
 * The calendar for `months` months from `fromMonth`, built for `today`: every day of each month,
 * each with its holidays and its events; an overdue payment or a late arrival on today (and in
 * `overdue` for a payment); on a past day what happened on it — the payments made, and the
 * deliveries, closes, salaries and arrivals that landed (status `done`, in no total) (an automatic charge is
 * inside its card's bill, so `paid_total` leaves it out).
 */
export function buildCalendarPayloadFor(unit: CurrencyCode, fromMonth: string, months: number, today: string): CalendarDto {
  const range = calendarRange(fromMonth, months, today);
  const built = buildCalendarEvents(today, range);
  const all = calendarEventsInUnit(built.events, unit, today);
  // A delivery nobody dated yet is on no day: listed apart.
  const undated = all.filter(isUndatedDelivery).sort(compareCalendarEvents);
  const events = all.filter((e) => !isUndatedDelivery(e));
  const byDay = new Map<string, CalendarEventDto[]>();
  const overdue: CalendarEventDto[] = [];
  // Events spanning days: each month carries those overlapping it once, clipped (a promotion is only here).
  const ranged: CalendarEventDto[] = events.filter((e) => e.kind === "promotion" || e.date_to > e.date).sort((a, b) => a.date.localeCompare(b.date) || compareEventsAsStated(a, b));
  for (const e of events) {
    if (e.kind === "promotion") continue;
    const pastDue = e.status === "overdue" || e.status === "late";
    if (e.status === "overdue") overdue.push(e);
    // An open delivery past its date stays on today until it is closed or gone (`listOpenShipments`).
    const day = pastDue || (e.kind === "delivery" && e.status !== "done" && e.date < today) ? today : e.date;
    // A past day holds what happened on it: the payments made and what else was done.
    if ((day < today && e.status !== "paid" && e.status !== "done") || day < range.from || day > range.to) continue;
    byDay.set(day, [...(byDay.get(day) ?? []), e]);
  }
  const outMonths: CalendarDto["months"] = [];
  const plus = (a: number | null, b: number | null) => (a == null || b == null ? null : a + b);
  const rounded = (v: number | null) => (v == null ? null : roundToCurrency(v, unit));
  const weekEnd = addDaysIso(today, 6);
  /** Null once a payment of unknown amount is in it. */
  let weekOut: number | null = 0;
  let weekIn = 0;
  for (let m = 0; m < months; m++) {
    const month = addCalendarMonths(fromMonth, m);
    const last = monthEndUtcYmd(month);
    const days: CalendarDayDto[] = [];
    const first = `${month}-01`;
    const ranges: CalendarRangeDto[] = ranged
      .filter((e) => e.date <= last && e.date_to >= first)
      .map((e) => ({ key: e.key, event: e, shown_from: e.date > first ? e.date : first, shown_to: e.date_to < last ? e.date_to : last }));
    let monthOut: number | null = 0;
    let monthIn = 0;
    let monthPaid = 0;
    for (let day = `${month}-01`; day <= last; day = addDaysIso(day, 1)) {
      const dayEvents = (byDay.get(day) ?? []).sort(compareCalendarEvents);
      let out: number | null = 0;
      let inn = 0;
      for (const e of dayEvents) {
        if (e.status === "paid" && e.kind !== "automatic_charge") monthPaid += e.amount_in_unit ?? 0;
        if (!e.counts_in_totals) continue;
        if (e.direction === "out") out = plus(out, e.amount_in_unit);
        else if (e.amount_in_unit == null) continue;
        else if (e.direction === "in") inn += e.amount_in_unit;
      }
      out = rounded(out);
      inn = roundToCurrency(inn, unit);
      monthOut = plus(monthOut, out);
      monthIn += inn;
      if (day >= today && day <= weekEnd) {
        weekOut = plus(weekOut, out);
        weekIn += inn;
      }
      days.push({
        date: day,
        weekday: isoWeekday(day),
        bank_day: isChileBankDay(day),
        holidays: holidaysOn(day),
        out_total: out,
        in_total: inn,
        range_keys: ranges.filter((r) => r.shown_from <= day && day <= r.shown_to).map((r) => r.key),
        events: dayEvents,
      });
    }
    outMonths.push({
      month,
      out_total: rounded(monthOut),
      in_total: roundToCurrency(monthIn, unit),
      paid_total: roundToCurrency(monthPaid, unit),
      days,
      ranges,
    });
  }
  return {
    schema_version: DTO_SCHEMA_VERSIONS.calendar,
    unit,
    today,
    months: outMonths,
    holiday_calendars: personHolidayCalendars(),
    next_seven_days: { out_total: rounded(weekOut), in_total: roundToCurrency(weekIn, unit) },
    overdue: overdue.sort(compareCalendarEvents),
    undated,
    income_projection_errors: built.income_projection_errors,
    landed_without_movement: built.landed_without_movement,
    uf_status: built.uf_status,
  };
}

/** The served calendar for Chile today, cached per unit and window (`calendar|…`). */
export function buildCalendarPayload(unit: CurrencyCode, fromMonth: string, months: number): CalendarDto {
  const today = chileCalendarTodayYmd();
  // Refuse a bad window before it becomes a cache key.
  calendarRange(fromMonth, months, today);
  return getAggregationCached(cacheKeyCalendar(unit, fromMonth, months), () => buildCalendarPayloadFor(unit, fromMonth, months, today));
}
