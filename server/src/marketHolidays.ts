/**
 * Exchange holiday calendars (static lists). NYSE for SPY/VEA; Chile for SBIF context; the
 * London Stock Exchange for the `.L` lines. Extend `NYSE_CLOSED_YMD` / `LSE_CLOSED_YMD` and
 * `server/contracts/data/chileHolidays.json` when scheduling future years.
 */

import fs from "node:fs";
import { CHILE_HOLIDAYS_PATH, type ChileHolidaysFile } from "nw-tracker-contracts";

const NYSE_CLOSED_YMD = new Set([
  // 2024
  "2024-01-01",
  "2024-01-15",
  "2024-02-19",
  "2024-03-29",
  "2024-05-27",
  "2024-06-19",
  "2024-07-04",
  "2024-09-02",
  "2024-11-28",
  "2024-12-25",
  // 2025
  "2025-01-01",
  "2025-01-09", // the national day of mourning for President Carter (an extra closure)
  "2025-01-20",
  "2025-02-17",
  "2025-04-18",
  "2025-05-26",
  "2025-06-19",
  "2025-07-04",
  "2025-09-01",
  "2025-11-27",
  "2025-12-25",
  // 2026
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
  // 2027
  "2027-01-01",
  "2027-01-18",
  "2027-02-15",
  "2027-03-26",
  "2027-05-31",
  "2027-06-18",
  "2027-07-05",
  "2027-09-06",
  "2027-11-25",
  "2027-12-24",
]);

/**
 * Chile public holidays (banks closed; UF may still publish): one list,
 * `server/contracts/data/chileHolidays.json`, with a name key per date for the calendar. 2027–2028
 * from feriados.cl (https://www.feriados.cl/2027.php, https://www.feriados.cl/2028.php, read
 * 2026-12-01; the site cites the Biblioteca del Congreso Nacional — Ley 2.977, 19.668 (Monday
 * moves), 20.299 (Iglesias Evangélicas), 20.983 (17 September), 21.357 (Pueblos Indígenas)). The
 * list covers `covered_through_year`: the calendar's reader (`chileHolidayKey`, and the calendar's
 * window) throws on a later day. The bank-day predicates (`isChileHoliday`, `isChileBusinessDay`)
 * read a later day as a weekday, as they always have: a cuota plan's projected pay-bys and the
 * tests' far-future fixtures reach decades ahead, and refusing them would fail those pages. Years
 * before the list hold no holidays (history only).
 */
function loadChileHolidays(): { byDate: Map<string, string>; coveredThroughYear: number } {
  const raw = JSON.parse(fs.readFileSync(CHILE_HOLIDAYS_PATH, "utf-8")) as ChileHolidaysFile;
  if (!Number.isInteger(raw.covered_through_year) || !Array.isArray(raw.holidays)) {
    throw new Error(`${CHILE_HOLIDAYS_PATH}: covered_through_year and holidays are required`);
  }
  const byDate = new Map<string, string>();
  for (const h of raw.holidays) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date) || !h.key || byDate.has(h.date)) {
      throw new Error(`${CHILE_HOLIDAYS_PATH}: bad or repeated holiday ${JSON.stringify(h)}`);
    }
    if (Number(h.date.slice(0, 4)) > raw.covered_through_year) {
      throw new Error(`${CHILE_HOLIDAYS_PATH}: ${h.date} is past covered_through_year`);
    }
    byDate.set(h.date, h.key);
  }
  return { byDate, coveredThroughYear: raw.covered_through_year };
}

const CHILE_HOLIDAYS = loadChileHolidays();

/** The last year the Chile holiday list covers. */
export const CHILE_HOLIDAYS_COVERED_THROUGH_YEAR = CHILE_HOLIDAYS.coveredThroughYear;

function assertChileHolidayYearCovered(ymd: string): void {
  if (Number(ymd.slice(0, 4)) > CHILE_HOLIDAYS.coveredThroughYear) {
    throw new Error(
      `Chile holidays are listed through ${CHILE_HOLIDAYS.coveredThroughYear}; ${ymd} is past the list (extend server/contracts/data/chileHolidays.json)`,
    );
  }
}

/** The name key (`calendar.holidays.<key>`) of a Chile holiday, null on any other day. */
export function chileHolidayKey(ymd: string): string | null {
  assertChileHolidayYearCovered(ymd);
  return CHILE_HOLIDAYS.byDate.get(ymd) ?? null;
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

export function isNyseHoliday(ymd: string): boolean {
  return NYSE_CLOSED_YMD.has(ymd);
}

export function isChileHoliday(ymd: string): boolean {
  return CHILE_HOLIDAYS.byDate.has(ymd);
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
