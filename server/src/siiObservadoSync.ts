/**
 * The dólar observado from the SII's own table («Valores y fechas»: `dolar/dolar<year>.htm`), for an
 * install with no Banco Central account: the source `sii_observado`. With credentials it is not
 * configured and `sbif_usd` keeps the series, so the series has one source at a time.
 *
 * The page prints each published day twice: one block per month (`1026.1`, a plain decimal) and one
 * table of the whole year (`1.026,10`, Chilean). Both are read and must agree, day for day. Weekends
 * and holidays are blank, and stay unstored: a day is never filled from its neighbour here. That
 * includes 31 December, a bank holiday, which Banco Central's series does carry
 * (`bcentralObservado.ts`, the year-end rule).
 *
 * The SII's table can trail Banco Central's by days (seen 2026-12-24: last day printed the 17th), so
 * the source asks again every {@link SII_OBSERVADO_RECHECK_HOURS} hours while a day is due, not on
 * every scheduler tick.
 */
import { decodeHtmlEntities, isChileanNumber, monthFromSpanishName, parseChileanNumber } from "nw-tracker-contracts";
import type { ChileWallClock } from "./chileDate.js";
import { fetchOutboundText } from "./outboundFetch.js";
import { writeOfficialObservadoRows, type ReplacedManualObservado } from "./sbifSyncDb.js";
import { SII_RATES_HISTORY_START_YEAR } from "./siiUfUtmSync.js";
import { SII_USER_AGENT } from "./ufSiiSync.js";

export type SiiObservadoDay = { date: string; clpPerUsd: number };

/** A whole past year prints about 248 days; fewer than this is a cut page, not a year. */
const SII_OBSERVADO_MIN_DAYS_IN_A_PAST_YEAR = 200;
/** While a day is due and the table does not print it, how long before the page is asked again. */
export const SII_OBSERVADO_RECHECK_HOURS = 6;

const ymdOf = (year: number, month: number, day: number): string | null => {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const cellText = (raw: string) => decodeHtmlEntities(raw.replace(/<[^>]+>/g, "")).replace(/\u00a0/g, " ").trim();

/** The twelve month blocks: every block lists days 1–31 once, a value is a plain decimal, a day that does not exist is blank. */
function parseMonthBlocks(year: number, html: string): Map<string, number> {
  const out = new Map<string, number>();
  const seen = new Set<number>();
  const chunks = html.split("<div class='meses' id='mes_");
  for (const chunk of chunks.slice(1)) {
    const idEnd = chunk.indexOf("'>");
    const id = idEnd < 0 ? "" : chunk.slice(0, idEnd);
    if (id === "all") continue;
    const month = monthFromSpanishName(id);
    if (!month) throw new Error(`SII dólar ${year}: a block named «${id}» is not a month`);
    if (seen.has(month)) throw new Error(`SII dólar ${year}: two blocks for month ${month}`);
    seen.add(month);
    const days = new Set<number>();
    for (const m of chunk.matchAll(/<strong>(\d+)<\/strong><\/th>\s*<td[^>]*>([^<]*)<\/td>/gi)) {
      const day = Number(m[1]);
      if (day < 1 || day > 31 || days.has(day)) throw new Error(`SII dólar ${year}-${month}: day «${m[1]}» is out of range or listed twice`);
      days.add(day);
      const text = cellText(m[2]!);
      if (text === "") continue;
      const ymd = ymdOf(year, month, day);
      // A few cells are typed with a decimal comma (2017-12-29, 2018-12-28); the year table settles the value.
      if (!/^\d+([.,]\d{1,2})?$/.test(text) || ymd == null) throw new Error(`SII dólar ${year}-${month}-${day}: unexpected cell «${text}»`);
      out.set(ymd, Number(text.replace(",", ".")));
    }
    if (days.size !== 31) throw new Error(`SII dólar ${year}-${month}: ${days.size} day cells, expected 31`);
  }
  if (seen.size !== 12) throw new Error(`SII dólar ${year}: ${seen.size} month blocks, expected 12`);
  return out;
}

/** The whole-year table: rows 1–31, twelve cells each, Chilean numbers. */
function parseYearTable(year: number, html: string): Map<string, number> {
  const at = html.indexOf("id='mes_all'");
  if (at < 0) throw new Error(`SII dólar ${year}: no whole-year table`);
  const out = new Map<string, number>();
  const days = new Set<number>();
  for (const row of html.slice(at).matchAll(/<tr>\s*<th id='f\d+'[^>]*>\s*(\d+)\s*<\/th>([\s\S]*?)<\/tr>/gi)) {
    const day = Number(row[1]);
    if (day < 1 || day > 31 || days.has(day)) throw new Error(`SII dólar ${year}: day «${row[1]}» of the year table is out of range or listed twice`);
    days.add(day);
    const cells = [...row[2]!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cellText(m[1]!));
    if (cells.length !== 12) throw new Error(`SII dólar ${year}: day ${day} of the year table has ${cells.length} cells, expected 12`);
    cells.forEach((text, i) => {
      if (text === "") return;
      const ymd = ymdOf(year, i + 1, day);
      if (!isChileanNumber(text) || ymd == null) throw new Error(`SII dólar ${year}-${i + 1}-${day}: unexpected cell «${text}» in the year table`);
      out.set(ymd, parseChileanNumber(text));
    });
  }
  if (days.size !== 31) throw new Error(`SII dólar ${year}: the year table has ${days.size} day rows, expected 31`);
  return out;
}

/**
 * The published days of one year's page, oldest first. The month blocks and the whole-year table
 * must print the same days with the same values; anything else on the page throws.
 */
export function parseSiiObservadoPage(year: number, html: string): SiiObservadoDay[] {
  const blocks = parseMonthBlocks(year, html);
  const table = parseYearTable(year, html);
  for (const [date, value] of table) {
    if (blocks.get(date) !== value) throw new Error(`SII dólar ${date}: the year table says ${value}, its month block ${blocks.get(date) ?? "nothing"}`);
  }
  for (const date of blocks.keys()) {
    if (!table.has(date)) throw new Error(`SII dólar ${date}: in its month block and not in the year table`);
  }
  const days = [...blocks].map(([date, clpPerUsd]) => ({ date, clpPerUsd })).sort((a, b) => a.date.localeCompare(b.date));
  for (const d of days) {
    if (!(d.clpPerUsd > 0)) throw new Error(`SII dólar ${d.date}: ${d.clpPerUsd} is not a rate`);
  }
  return days;
}

/** One year's page. January's page of the current year appears with its first value: a 404 then is an empty year. */
async function fetchSiiObservadoYear(year: number, cl: ChileWallClock): Promise<SiiObservadoDay[]> {
  const url = `https://www.sii.cl/valores_y_fechas/dolar/dolar${year}.htm`;
  const res = await fetchOutboundText({ label: `sii_observado:${year}`, url, userAgent: SII_USER_AGENT, decode: "latin1" });
  if (res.status === 404 && year === cl.year && cl.month === 1) return [];
  if (!res.ok) throw new Error(`SII dólar ${year}: HTTP ${res.status} ${url}`);
  return parseSiiObservadoPage(year, res.text);
}

/**
 * Stale while the table is empty; then, from the hour the day's rate is due, while the newest
 * stored day is before the expected one and the page was not asked in the last
 * {@link SII_OBSERVADO_RECHECK_HOURS} hours.
 */
export function isSiiObservadoStale(input: {
  maxOnOrBeforeToday: string | null;
  expectedYmd: string;
  dueHourReached: boolean;
  lastCheckedAt: string | undefined;
  nowMs: number;
}): boolean {
  if (input.maxOnOrBeforeToday == null) return true;
  if (!input.dueHourReached || input.maxOnOrBeforeToday >= input.expectedYmd) return false;
  const last = input.lastCheckedAt == null ? NaN : Date.parse(input.lastCheckedAt);
  return !Number.isFinite(last) || input.nowMs - last >= SII_OBSERVADO_RECHECK_HOURS * 3_600_000;
}

/**
 * `sii_observado`: the whole history (from {@link SII_RATES_HISTORY_START_YEAR}) into an empty
 * `fx_daily_bcentral`, all of it or nothing; else the newest stored year onward. `maxStored` is the
 * newest stored day. Only the days the SII prints are stored.
 */
export async function syncSiiObservado(
  cl: ChileWallClock,
  maxStored: string | null,
  opts: { dryRun: boolean }
): Promise<{ added: number; newest: SiiObservadoDay | null; replacedManual: ReplacedManualObservado[] }> {
  const fromYear = maxStored == null ? SII_RATES_HISTORY_START_YEAR : Number(maxStored.slice(0, 4));
  const rows: SiiObservadoDay[] = [];
  for (let y = fromYear; y <= cl.year; y++) {
    const days = await fetchSiiObservadoYear(y, cl);
    if (y < cl.year && days.length < SII_OBSERVADO_MIN_DAYS_IN_A_PAST_YEAR) {
      throw new Error(`SII dólar ${y}: ${days.length} day(s) published, a whole year expected; nothing stored`);
    }
    rows.push(...days);
  }
  const future = rows.find((r) => r.date > cl.ymd);
  if (future) throw new Error(`SII dólar: ${future.date} is after today ${cl.ymd}; nothing stored`);
  const { written, replacedManual } = writeOfficialObservadoRows(rows, "sii", opts.dryRun);
  return { added: written, newest: rows[rows.length - 1] ?? null, replacedManual };
}
