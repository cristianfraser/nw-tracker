/**
 * Which stored row is the observado of a day, and of a year's end. The database handle is passed
 * in, so the server (`bcentralObservado.ts`) and the read-only report
 * (`scripts/report-year-end-observado.ts`) apply one rule.
 *
 * **A day.** Banco Central publishes on bank days only, and the value in force on a weekend or a
 * holiday (31 December is one) is the last one published. So a day reads the row of the last bank
 * day on or before it, never a row dated on a day the banks were closed: no source publishes one,
 * so such a row was filled from somewhere else. A bank day with no row while a later one has
 * one is a hole and throws. A bank day after the newest row is not published yet: it carries the
 * newest, at most {@link OBSERVADO_MAX_CARRY_DAYS} days (the SII's table trails by up to a week).
 *
 * **A year's end** is the first row of the following January. The SII states it so: the «31.12» dollar
 * of its yearly renta pages («Valores y fechas») is the first observado of January (996,46 for
 * 2024, 907,13 for 2025), formed by the trades of the year's last bank day.
 *
 * The stored holiday calendar starts in its `covered_from_year` (2025 as seeded, 2015 once the
 * `calendar.holidays` ingest has run). Before it only the weekends, 31 December and 1 January are
 * known to be closed and another holiday cannot be told from a hole, so there the nearest row
 * within {@link OBSERVADO_MAX_CARRY_DAYS} days is taken.
 */
import type Database from "better-sqlite3";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";

export const OBSERVADO_MAX_CARRY_DAYS = 7;
/** How old the newest row may be when it stands for an open year's end. */
export const OPEN_YEAR_MAX_LAG_DAYS = 21;

export type ObservadoRow = { date: string; clp: number };

/** One currency's stored observados and the bank calendar. */
export type ObservadoBook = {
  /** How messages name the series, and the sync that fills it. */
  name: string;
  sync: string;
  on(ymd: string): ObservadoRow | null;
  /** The nearest row on or before / strictly after the day, whatever day it is dated. */
  onOrBefore(ymd: string): ObservadoRow | null;
  after(ymd: string): ObservadoRow | null;
  isBankDay(ymd: string): boolean;
  calendarFromYear(): number;
};

const SERIES = {
  usd: { table: "fx_daily_bcentral", column: "clp_per_usd", name: "dólar observado", sync: "sbif_usd or sii_observado" },
  eur: { table: "eur_daily", column: "clp_per_eur", name: "euro observado", sync: "sbif_eur" },
} as const;

/** The currencies whose observado is stored. */
export type ObservadoCurrency = keyof typeof SERIES;

export function observadoBook(
  handle: Pick<Database.Database, "prepare">,
  currency: ObservadoCurrency,
  calendar: Pick<ObservadoBook, "isBankDay" | "calendarFromYear">
): ObservadoBook {
  const { table, column, name, sync } = SERIES[currency];
  const select = `SELECT date, ${column} AS clp FROM ${table} WHERE date`;
  const reader = (tail: string) => {
    const stmt = handle.prepare(`${select} ${tail}`);
    return (ymd: string) => (stmt.get(ymd) as ObservadoRow | undefined) ?? null;
  };
  return {
    name,
    sync,
    on: reader("= ?"),
    onOrBefore: reader("<= ? ORDER BY date DESC LIMIT 1"),
    after: reader("> ? ORDER BY date LIMIT 1"),
    ...calendar,
  };
}

/** The series does not hold a day it should: bad data, never answered with a neighbour's rate. */
export class ObservadoMissingError extends Error {
  readonly date: string;
  constructor(date: string, message: string) {
    super(message);
    this.date = date;
  }
}

const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
const inCalendar = (book: ObservadoBook, ymd: string) => Number(ymd.slice(0, 4)) >= book.calendarFromYear();

/** Days the banks close every year, whatever years the holiday calendar covers. */
export function banksAlwaysClosed(ymd: string): boolean {
  const weekday = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6 || ymd.endsWith("-12-31") || ymd.endsWith("-01-01");
}
const publishable = (book: ObservadoBook, ymd: string) => !banksAlwaysClosed(ymd) && (!inCalendar(book, ymd) || book.isBankDay(ymd));

/** The nearest row a source could have published, on or before / after the day. */
function published(book: ObservadoBook, ymd: string, side: "onOrBefore" | "after"): ObservadoRow | null {
  let row = book[side](ymd);
  while (row && !publishable(book, row.date)) row = side === "after" ? book.after(row.date) : book.onOrBefore(addDaysIso(row.date, -1));
  return row;
}

function newestWithin(book: ObservadoBook, ymd: string, maxDays: number): ObservadoRow {
  const row = published(book, ymd, "onOrBefore");
  if (!row) throw new ObservadoMissingError(ymd, `No ${book.name} on or before ${ymd}`);
  const lag = daysBetween(row.date, ymd);
  if (lag > maxDays) {
    throw new ObservadoMissingError(ymd, `No ${book.name} for ${ymd}: the latest is ${row.date}, ${lag} days earlier — sync ${book.sync}`);
  }
  return row;
}

/** The observado in force on `ymd`. */
export function observadoInForce(book: ObservadoBook, ymd: string): ObservadoRow {
  let day = ymd;
  while (!publishable(book, day)) day = addDaysIso(day, -1);
  if (!inCalendar(book, day)) return newestWithin(book, ymd, OBSERVADO_MAX_CARRY_DAYS);
  const row = book.on(day);
  if (row) return row;
  if (published(book, day, "onOrBefore") && published(book, day, "after")) {
    throw new ObservadoMissingError(day, `No ${book.name} for ${day}, a bank day inside the stored series — sync ${book.sync}`);
  }
  return newestWithin(book, ymd, OBSERVADO_MAX_CARRY_DAYS);
}

/** The first day after 31 December of `year` that a source publishes. */
function firstObservadoDayAfterYear(book: ObservadoBook, year: number): string {
  let day = `${year + 1}-01-01`;
  while (!publishable(book, day)) day = addDaysIso(day, 1);
  return day;
}

/**
 * The rate a year closes at. `pending` while it has none: the year is open, or its first January
 * day is not published yet (at most {@link OBSERVADO_MAX_CARRY_DAYS} days after it); the newest
 * published row stands in then, and whatever uses it is provisional. A closed year without its
 * January row throws.
 */
export function observadoAtYearEnd(book: ObservadoBook, year: number, todayYmd: string): ObservadoRow & { pending: boolean } {
  const latest = () => ({ ...newestWithin(book, todayYmd, OPEN_YEAR_MAX_LAG_DAYS), pending: true });
  const yearEnd = `${year}-12-31`;
  if (todayYmd <= yearEnd) return latest();
  if (!inCalendar(book, `${year + 1}-01-01`)) {
    const row = published(book, yearEnd, "after");
    if (row && daysBetween(yearEnd, row.date) <= OBSERVADO_MAX_CARRY_DAYS) return { ...row, pending: false };
    throw new ObservadoMissingError(`${year + 1}-01-01`, `No ${book.name} in the first days of January ${year + 1}: ${year} has no closing rate — sync ${book.sync}`);
  }
  const first = firstObservadoDayAfterYear(book, year);
  const row = book.on(first);
  if (row) return { ...row, pending: false };
  if (!published(book, first, "after") && todayYmd <= addDaysIso(first, OBSERVADO_MAX_CARRY_DAYS)) return latest();
  throw new ObservadoMissingError(first, `No ${book.name} for ${first}, the closing rate of ${year} — sync ${book.sync}`);
}
