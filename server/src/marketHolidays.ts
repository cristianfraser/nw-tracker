/**
 * Exchange and bank holiday calendars. Chile and NYSE live in the database (`holiday_calendars` +
 * `holidays`, migration 417; the ingest kind `calendar.holidays` keeps them current), read through
 * one in-memory index rebuilt after any write this process made. A market's trading days are the
 * session engine's (`marketSession.ts`), which reads these calendars for the markets that close
 * on public holidays.
 */

import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { HOLIDAY_DISPLAY_CALENDARS, type HolidayDisplayCalendar } from "nw-tracker-contracts";

type CalendarIndex = { coveredFromYear: number; coveredThroughYear: number; days: Map<string, { key: string; bankOnly: boolean }> };

let indexWrites = -1;
let index: Map<string, CalendarIndex> | null = null;
let shownIndex: HolidayDisplayCalendar[] = [];

function calendars(): Map<string, CalendarIndex> {
  const writes = dbWriteCount();
  if (index != null && writes === indexWrites) return index;
  const next = new Map<string, CalendarIndex>();
  for (const c of db.prepare(`SELECT code, covered_from_year, covered_through_year FROM holiday_calendars`).all() as { code: string; covered_from_year: number; covered_through_year: number }[]) {
    next.set(c.code, { coveredFromYear: c.covered_from_year, coveredThroughYear: c.covered_through_year, days: new Map() });
  }
  for (const h of db.prepare(`SELECT calendar, date, key, bank_only FROM holidays`).all() as { calendar: string; date: string; key: string; bank_only: number }[]) {
    const cal = next.get(h.calendar);
    if (cal == null) throw new Error(`holidays: day ${h.date} names the unknown calendar ${h.calendar}`);
    cal.days.set(h.date, { key: h.key, bankOnly: h.bank_only === 1 });
  }
  const shown = new Set((db.prepare(`SELECT code FROM person_holiday_calendars`).all() as { code: string }[]).map((r) => r.code));
  shownIndex = HOLIDAY_DISPLAY_CALENDARS.filter((c) => shown.has(c));
  index = next;
  indexWrites = writes;
  return next;
}

function calendar(code: string): CalendarIndex {
  const cal = calendars().get(code);
  if (cal == null) throw new Error(`holiday calendar ${code} is not in the database (migration 417 seeds it)`);
  return cal;
}

/**
 * Chile public holidays (banks closed; UF may still publish), with the name key per date for the
 * calendar. The calendar covers up to `covered_through_year`: the calendar reader (`chileHolidayKey`
 * and the calendar's window) throws on a later day. The bank-day predicates (`isChileHoliday`,
 * `isChileBusinessDay`) read a later day as a weekday, as they always have: a cuota plan's projected
 * pay-bys and the tests' far-future fixtures reach decades ahead, and refusing them would fail those
 * pages. Years before the list hold no holidays (history only). A `bank_only` row (31 December) is a
 * bank holiday but no public one: only `isChileBankHoliday` sees it.
 */

/** The first year the Chile holiday calendar covers: an earlier year's holidays are not known. */
export function chileHolidaysCoveredFromYear(): number {
  return calendar("chile").coveredFromYear;
}

/** The last year the Chile holiday calendar covers. */
export function chileHolidaysCoveredThroughYear(): number {
  return calendar("chile").coveredThroughYear;
}

/** The name key (`calendar.holidays.<key>`) of a Chile public holiday, null on any other day. */
export function chileHolidayKey(ymd: string): string | null {
  const cal = calendar("chile");
  if (Number(ymd.slice(0, 4)) > cal.coveredThroughYear) {
    throw new Error(`Chile holidays are listed through ${cal.coveredThroughYear}; ${ymd} is past the list (run the calendar.holidays ingest)`);
  }
  const day = cal.days.get(ymd);
  return day != null && !day.bankOnly ? day.key : null;
}

/** A Chile bank holiday: a public holiday or a bank-only day (31 December). Later years read as none. */
export function isChileBankHoliday(ymd: string): boolean {
  return calendar("chile").days.has(ymd);
}


const weekdayByYmd = new Map<string, number>();
/** The weekday of a calendar day (0 = Sunday). Kept per day: every daily series asks it for every grid day. */
function utcWeekday(ymd: string): number {
  let w = weekdayByYmd.get(ymd);
  if (w === undefined) {
    const [y, m, d] = ymd.split("-").map(Number);
    w = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
    weekdayByYmd.set(ymd, w);
  }
  return w;
}

export function isWeekendYmd(ymd: string): boolean {
  const w = utcWeekday(ymd);
  return w === 0 || w === 6;
}

/** The name key of an NYSE closure, null on an open day; throws past the calendar's coverage (the calendar surfaces name days). */
export function nyseHolidayKey(ymd: string): string | null {
  const cal = calendar("nyse");
  if (Number(ymd.slice(0, 4)) > cal.coveredThroughYear) {
    throw new Error(`NYSE holidays are listed through ${cal.coveredThroughYear}; ${ymd} is past the list (run the calendar.holidays ingest)`);
  }
  return cal.days.get(ymd)?.key ?? null;
}

/** The calendars this person's surfaces show (`person_holiday_calendars`), in the fixed display order. */
export function personHolidayCalendars(): HolidayDisplayCalendar[] {
  calendars();
  return shownIndex;
}

/**
 * A public holiday of the calendar `code` (a market's `holiday_calendar`, `marketSession.ts`): a
 * bank-only row is no closure. A day past the calendar's coverage reads as none, as the NYSE and
 * Chile predicates always have.
 */
export function isPublicHolidayIn(code: string, ymd: string): boolean {
  const day = calendar(code).days.get(ymd);
  return day != null && !day.bankOnly;
}

export function isChileHoliday(ymd: string): boolean {
  const day = calendar("chile").days.get(ymd);
  return day != null && !day.bankOnly;
}

export function isChileBusinessDay(ymd: string): boolean {
  return !isWeekendYmd(ymd) && !isChileHoliday(ymd);
}

/**
 * A day Chilean banks post movements: no weekend, no public holiday and no bank-only holiday (the
 * calendar's `bank_only` rows; 31 December is one). {@link isChileBusinessDay} is the general
 * working day, on which markets trade and funds publish although the banks are closed: whatever
 * asks when a bank dates, lists or pays a movement asks this one.
 */
export function isChileBankDay(ymd: string): boolean {
  return !isWeekendYmd(ymd) && !isChileBankHoliday(ymd);
}

/** The nearest day `isOpen` accepts strictly before (`step` -1) or after (`step` 1) `ymd`, within `maxSteps` days. */
function nearestDay(ymd: string, step: 1 | -1, isOpen: (day: string) => boolean, maxSteps: number): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    cur = new Date(Date.UTC(y!, m! - 1, d! + step)).toISOString().slice(0, 10);
    if (isOpen(cur)) return cur;
  }
  return null;
}

/** Previous Chile business day strictly before `ymd` (for observado / AFP / Fintual expectations). */
export function priorChileBusinessDayYmd(ymd: string, maxSteps = 14): string | null {
  return nearestDay(ymd, -1, isChileBusinessDay, maxSteps);
}

/** Next Chile business day strictly after `ymd` (a fund's or a publisher's next working day). */
export function nextChileBusinessDayYmd(ymd: string, maxSteps = 14): string | null {
  return nearestDay(ymd, 1, isChileBusinessDay, maxSteps);
}

/** Previous Chile bank day ({@link isChileBankDay}) strictly before `ymd`. */
export function priorChileBankDayYmd(ymd: string, maxSteps = 14): string | null {
  return nearestDay(ymd, -1, isChileBankDay, maxSteps);
}

/** Next Chile bank day ({@link isChileBankDay}) strictly after `ymd`: the posting day of a movement made after the cut-off. */
export function nextChileBankDayYmd(ymd: string, maxSteps = 14): string | null {
  return nearestDay(ymd, 1, isChileBankDay, maxSteps);
}

