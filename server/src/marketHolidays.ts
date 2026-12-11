/**
 * Exchange and bank holiday calendars. Chile and NYSE live in the database (`holiday_calendars` +
 * `holidays`, migration 417; the ingest kind `calendar.holidays` keeps them current), read through
 * one in-memory index rebuilt after any write this process made. The London Stock Exchange for the
 * `.L` lines is still a static list: extend `LSE_CLOSED_YMD` when scheduling future years.
 */

import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { HOLIDAY_DISPLAY_CALENDARS, type HolidayDisplayCalendar } from "nw-tracker-contracts";

type CalendarIndex = { coveredThroughYear: number; days: Map<string, { key: string; bankOnly: boolean }> };

let indexWrites = -1;
let index: Map<string, CalendarIndex> | null = null;
let shownIndex: HolidayDisplayCalendar[] = [];

function calendars(): Map<string, CalendarIndex> {
  const writes = dbWriteCount();
  if (index != null && writes === indexWrites) return index;
  const next = new Map<string, CalendarIndex>();
  for (const c of db.prepare(`SELECT code, covered_through_year FROM holiday_calendars`).all() as { code: string; covered_through_year: number }[]) {
    next.set(c.code, { coveredThroughYear: c.covered_through_year, days: new Map() });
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

/**
 * London Stock Exchange closures 2023–2027: the England and Wales bank holidays as gov.uk lists
 * them (https://www.gov.uk/bank-holidays, read 2026-11-10), substitute days included (New Year's
 * Day 2023 on Monday the 2nd; Boxing Day 2026 on Monday the 28th; Christmas and Boxing Day 2027
 * on the 27th and 28th) and the 2023-05-08 coronation holiday. The LSE closes at 12:30 on 24 and
 * 31 December when they fall on a weekday: those half days are modelled as FULL sessions here —
 * the bar exists (Yahoo prints it at the 08:00 open like every other), the day is a trading
 * day, and the live window simply sees no new prints after 12:30.
 */
const LSE_CLOSED_YMD = new Set([
  // 2023
  "2023-01-02",
  "2023-04-07",
  "2023-04-10",
  "2023-05-01",
  "2023-05-08",
  "2023-05-29",
  "2023-08-28",
  "2023-12-25",
  "2023-12-26",
  // 2024
  "2024-01-01",
  "2024-03-29",
  "2024-04-01",
  "2024-05-06",
  "2024-05-27",
  "2024-08-26",
  "2024-12-25",
  "2024-12-26",
  // 2025
  "2025-01-01",
  "2025-04-18",
  "2025-04-21",
  "2025-05-05",
  "2025-05-26",
  "2025-08-25",
  "2025-12-25",
  "2025-12-26",
  // 2026
  "2026-01-01",
  "2026-04-03",
  "2026-04-06",
  "2026-05-04",
  "2026-05-25",
  "2026-08-31",
  "2026-12-25",
  "2026-12-28",
  // 2027
  "2027-01-01",
  "2027-03-26",
  "2027-03-29",
  "2027-05-03",
  "2027-05-31",
  "2027-08-30",
  "2027-12-27",
  "2027-12-28",
]);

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

export function isNyseHoliday(ymd: string): boolean {
  return calendar("nyse").days.has(ymd);
}

export function isChileHoliday(ymd: string): boolean {
  const day = calendar("chile").days.get(ymd);
  return day != null && !day.bankOnly;
}

export function isLseHoliday(ymd: string): boolean {
  return LSE_CLOSED_YMD.has(ymd);
}

/** London Stock Exchange regular session scheduled on this calendar day (Europe/London date). */
export function isLondonTradingDay(ymd: string): boolean {
  return !isWeekendYmd(ymd) && !isLseHoliday(ymd);
}

/** NYSE regular session scheduled on this calendar day (America/New_York date). */
export function isNyseTradingDay(ymd: string): boolean {
  return !isWeekendYmd(ymd) && !isNyseHoliday(ymd);
}

export function isChileBusinessDay(ymd: string): boolean {
  return !isWeekendYmd(ymd) && !isChileHoliday(ymd);
}

/** Previous Chile business day strictly before `ymd` (for observado / AFP / Fintual expectations). */
export function priorChileBusinessDayYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! - 1));
    cur = dt.toISOString().slice(0, 10);
    if (isChileBusinessDay(cur)) return cur;
  }
  return null;
}

/** Next Chile business day strictly after `ymd` (posting date of a post-cutoff wire). */
export function nextChileBusinessDayYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! + 1));
    cur = dt.toISOString().slice(0, 10);
    if (isChileBusinessDay(cur)) return cur;
  }
  return null;
}

/** Previous NYSE session date strictly before `ymd`. */
export function priorNyseSessionYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! - 1));
    cur = dt.toISOString().slice(0, 10);
    if (isNyseTradingDay(cur)) return cur;
  }
  return null;
}

/** Next NYSE session date strictly after `ymd` (the trade date an overnight session counts toward). */
export function nextNyseSessionYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! + 1));
    cur = dt.toISOString().slice(0, 10);
    if (isNyseTradingDay(cur)) return cur;
  }
  return null;
}

/** NYSE session `sessions` trading days strictly before `fromYmd` (e.g. 5 ≈ one week). */
export function nyseSessionsBack(fromYmd: string, sessions: number): string | null {
  let cur = fromYmd;
  for (let i = 0; i < sessions; i++) {
    const prior = priorNyseSessionYmd(cur);
    if (prior == null) return null;
    cur = prior;
  }
  return cur;
}

/** Previous London Stock Exchange session date strictly before `ymd`. */
export function priorLondonSessionYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! - 1));
    cur = dt.toISOString().slice(0, 10);
    if (isLondonTradingDay(cur)) return cur;
  }
  return null;
}

/** Next London Stock Exchange session date strictly after `ymd`. */
export function nextLondonSessionYmd(ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! + 1));
    cur = dt.toISOString().slice(0, 10);
    if (isLondonTradingDay(cur)) return cur;
  }
  return null;
}

/** London session `sessions` trading days strictly before `fromYmd` (e.g. 5 ≈ one week). */
export function londonSessionsBack(fromYmd: string, sessions: number): string | null {
  let cur = fromYmd;
  for (let i = 0; i < sessions; i++) {
    const prior = priorLondonSessionYmd(cur);
    if (prior == null) return null;
    cur = prior;
  }
  return cur;
}
