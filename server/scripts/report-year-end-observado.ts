/**
 * What the year-end observado rule (`src/observadoRule.ts`) reads in a database, and which stored
 * rows contradict the bank calendar. Read-only: the file is opened read-only and `db.ts` is never
 * imported, so no migration runs.
 *
 *   npm run report:year-end-observado -w nw-tracker-server -- <absolute path of the database>
 *
 * 1. Per year: the stored 31 December row (no source publishes one) and who stored it, the last
 *    December bank day's row, the rule's rate (the first January row), and how far each is from it.
 * 2. The dólar observado rows dated on a day the banks were closed, with their recorded source:
 *    `market` marks one equal to that day's stored market close (`fx_daily`).
 * 3. The bank days inside each stored series with no row (the euro's too), since the holiday calendar
 *    starts: a reader of one throws.
 */
import { isAbsolute } from "node:path";
import Database from "better-sqlite3";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { chileWallClockNow } from "../src/chileDate.js";
import { banksAlwaysClosed, ObservadoMissingError, observadoAtYearEnd, observadoBook, type ObservadoCurrency } from "../src/observadoRule.js";

const path = process.argv[2];
if (path == null || !isAbsolute(path)) {
  console.error("report-year-end-observado: give the absolute path of the database to read");
  process.exit(2);
}
const db = new Database(path, { readonly: true, fileMustExist: true });

const hasTable = (name: string) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
const covered = db.prepare(`SELECT covered_from_year AS y FROM holiday_calendars WHERE code = 'chile'`).get() as { y: number } | undefined;
if (!covered) throw new Error("no Chile holiday calendar in this database");
const holidays = new Set((db.prepare(`SELECT date FROM holidays WHERE calendar = 'chile'`).all() as { date: string }[]).map((r) => r.date));
const isBankDay = (ymd: string) => !banksAlwaysClosed(ymd) && !holidays.has(ymd);
const bookOf = (currency: ObservadoCurrency) => observadoBook(db, currency, { isBankDay, calendarFromYear: () => covered.y });
const dollar = bookOf("usd");

const stmtSource = hasTable("rate_row_sources")
  ? db.prepare(`SELECT source FROM rate_row_sources WHERE series = 'fx_daily_bcentral' AND date = ?`)
  : null;
const stmtMarket = db.prepare(`SELECT clp_per_usd AS clp FROM fx_daily WHERE date = ?`);
/** Who the database says stored the row; a row with no source and the market's own close was filled from it. */
function originOf(row: { date: string; clp: number }): string {
  const source = (stmtSource?.get(row.date) as { source: string } | undefined)?.source ?? "no source";
  const market = (stmtMarket.get(row.date) as { clp: number } | undefined)?.clp;
  return market != null && Math.abs(market - row.clp) < 0.005 ? `${source}, market` : source;
}
const pct = (value: number, rule: number) => `${((value / rule - 1) * 100).toFixed(3)}%`;

const today = chileWallClockNow().ymd;
const first = dollar.after("0000-00-00");
const last = dollar.onOrBefore("9999-12-31");
if (!first || !last) {
  console.log("fx_daily_bcentral is empty: nothing to report");
  process.exit(0);
}

const years: Record<string, string>[] = [];
for (let year = Number(first.date.slice(0, 4)); `${year}-12-31` < today; year++) {
  const stored = dollar.on(`${year}-12-31`);
  let lastBankDay = `${year}-12-31`;
  while (!isBankDay(lastBankDay)) lastBankDay = addDaysIso(lastBankDay, -1);
  const december = dollar.onOrBefore(lastBankDay);
  let rule: { date: string; clp: number; pending: boolean } | null = null;
  let ruleText: string;
  try {
    rule = observadoAtYearEnd(dollar, year, today);
    ruleText = `${rule.date} ${rule.clp}${rule.pending ? " (not published yet)" : ""}`;
  } catch (e) {
    if (!(e instanceof ObservadoMissingError)) throw e;
    ruleText = e.message;
  }
  years.push({
    year: String(year),
    "31 Dec row": stored ? `${stored.clp} (${originOf(stored)})` : "none",
    "last Dec row": december ? `${december.date} ${december.clp}` : "none",
    "rule (first Jan)": ruleText,
    "31 Dec vs rule": stored && rule ? pct(stored.clp, rule.clp) : "",
    "last Dec vs rule": december && rule ? pct(december.clp, rule.clp) : "",
  });
}
console.log(`Year-end dólar observado — ${path} (holiday calendar from ${covered.y})`);
console.table(years);

const closed = (db.prepare(`SELECT date, clp_per_usd AS clp FROM fx_daily_bcentral ORDER BY date`).all() as { date: string; clp: number }[]).filter(
  (r) => !isBankDay(r.date)
);
console.log(`\nDólar observado rows dated on a day the banks were closed: ${closed.length}`);
if (closed.length > 0) console.table(closed.map((r) => ({ date: r.date, clp: r.clp, stored_by: originOf(r) })));

for (const currency of ["usd", "eur"] as const) {
  const book = bookOf(currency);
  const from = book.after("0000-00-00")?.date;
  const through = book.onOrBefore("9999-12-31")?.date;
  if (from == null || through == null) {
    console.log(`\n${book.name}: no rows stored`);
    continue;
  }
  const calendarStart = `${covered.y}-01-01`;
  const holes: string[] = [];
  for (let d = from > calendarStart ? from : calendarStart; d < through; d = addDaysIso(d, 1)) if (isBankDay(d) && !book.on(d)) holes.push(d);
  console.log(`\n${book.name}: ${from} to ${through}, bank days with no row: ${holes.length}${holes.length > 0 ? ` (${holes.join(", ")})` : ""}`);
}
