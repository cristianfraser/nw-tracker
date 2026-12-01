/**
 * Delivery dates as stores print them (docs/deliveries-plan.md §2.1), read into the day or days a
 * shipment is expected, relative to the Chile day the mail was sent:
 *
 * - `day`: a full date («Fecha de entrega 23/10/2026») is that day;
 * - `yearless`: a day and month with no year («Entrega: Mié 2 Dic», «Arriving April 28») is the next
 *   such date on or after the mail's day; a printed weekday must be that date's;
 * - `weekday`: a weekday alone («Llega el lunes») is the next such weekday after the mail's day;
 * - `range`: two yearless dates («Llega entre el 16 y 20 de octubre») keep both ends, the second the
 *   next such date on or after the first.
 *
 * The same reading in every feeder (one function, pinned by `data/deliveryDateCases.json`); a date
 * that does not read throws, never a guessed day.
 */
import { addDaysIso, calendarDateIso, isoDayNumber, requireIsoDate } from "./dates.js";
import { foldAccents } from "./text.js";

/** What a shipment is expected on: a day (`from` = `to`), a range, or a weekday's next day. */
export type DeliveryDatePrecision = "day" | "range" | "weekday";

export type ReadDeliveryDate = { from: string; to: string; precision: DeliveryDatePrecision };

/** A yearless date as printed: day of month, month 1–12, and the weekday printed beside it (1 = Monday). */
export type YearlessDate = { day: number; month: number; weekday?: number | null };

export type StatedDeliveryDate =
  | { kind: "day"; date: string }
  | { kind: "yearless"; date: YearlessDate }
  | { kind: "weekday"; weekday: number }
  | { kind: "range"; from: YearlessDate; to: YearlessDate };

const SPANISH_WEEKDAYS = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"] as const;

/**
 * A Spanish weekday as stores print it → 1 (Monday) … 7 (Sunday), or null: the full name or its
 * first three letters («Mié», «sáb.»), any case, accents ignored.
 */
export function weekdayFromSpanishName(raw: string): number | null {
  const t = foldAccents(String(raw ?? "")).trim().toLowerCase().replace(/\.$/, "");
  if (!t) return null;
  const full = SPANISH_WEEKDAYS.indexOf(t as (typeof SPANISH_WEEKDAYS)[number]);
  if (full >= 0) return full + 1;
  if (t.length !== 3) return null;
  const short = SPANISH_WEEKDAYS.findIndex((n) => n.slice(0, 3) === t);
  return short >= 0 ? short + 1 : null;
}

/** ISO weekday of a day (1 = Monday … 7 = Sunday). */
export function isoWeekdayOf(ymd: string): number {
  // Day 0 of the epoch (1970-01-01) was a Thursday.
  return ((((isoDayNumber(ymd) + 3) % 7) + 7) % 7) + 1;
}

/** The next date with this day and month on or after `onOrAfter`; its weekday must be the printed one. */
function nextYearless(d: YearlessDate, onOrAfter: string): string {
  const year = Number(onOrAfter.slice(0, 4));
  for (const y of [year, year + 1, year + 2, year + 3, year + 4]) {
    const iso = calendarDateIso(y, d.month, d.day);
    if (iso == null || iso < onOrAfter) continue;
    if (d.weekday != null && isoWeekdayOf(iso) !== d.weekday) {
      throw new Error(`delivery date ${d.day}/${d.month}: printed weekday ${d.weekday}, but ${iso} is weekday ${isoWeekdayOf(iso)}`);
    }
    return iso;
  }
  throw new Error(`delivery date ${d.day}/${d.month}: no such date on or after ${onOrAfter}`);
}

/** A stated delivery date read relative to the mail's Chile day (YYYY-MM-DD). Throws on a date that does not read. */
export function readDeliveryDate(stated: StatedDeliveryDate, mailDay: string): ReadDeliveryDate {
  requireIsoDate(mailDay, "mail day");
  switch (stated.kind) {
    case "day": {
      const day = requireIsoDate(stated.date, "delivery date");
      return { from: day, to: day, precision: "day" };
    }
    case "yearless": {
      const day = nextYearless(stated.date, mailDay);
      return { from: day, to: day, precision: "day" };
    }
    case "weekday": {
      if (!Number.isInteger(stated.weekday) || stated.weekday < 1 || stated.weekday > 7) {
        throw new Error(`delivery weekday ${stated.weekday} is not 1–7`);
      }
      const ahead = ((stated.weekday - isoWeekdayOf(mailDay) + 7) % 7) || 7;
      const day = addDaysIso(mailDay, ahead);
      return { from: day, to: day, precision: "weekday" };
    }
    case "range": {
      const from = nextYearless(stated.from, mailDay);
      const to = nextYearless(stated.to, from);
      return { from, to, precision: "range" };
    }
  }
}
