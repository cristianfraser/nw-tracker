/**
 * UF and UTM from the SII's own tables («Valores y fechas»: `uf/uf<year>.htm`, one cell per day,
 * and `utm/utm<year>.htm`, one row per month), for an install with no Banco Central account: the
 * sources `sii_uf` and `sii_utm`. With Banco Central credentials these sources are not configured
 * and `sbif_uf` / `sbif_utm` keep the series (`SYNC_SOURCES`), so each series has one source at a time.
 *
 * Both figures are exact and never revised, so a sync reads whole year pages and holds them to what
 * is stored: a day or month on file with another value, whoever stored it, throws and nothing is
 * written (`insertSiiRateRows`). That is also the check when an install moves from one source to
 * the other. A page with a hole (a day missing between two published ones, a month after a blank
 * one) throws too: an empty table is an install that never synced, a hole is a bad answer.
 *
 * An empty table loads the whole history, from {@link SII_RATES_HISTORY_START_YEAR}, all of it or
 * nothing: a table that holds any row only asks for its newest year onward.
 *
 * The INE's official IPC variation (`ipc_official_monthly`, the figure tax reajustes use) is on the
 * UTM pages too: `sii_ipc` loads it the same way on an install with no Banco Central account, each
 * month checked against the UF (`siiOfficialIpc.ts`), so it runs after `sii_uf`. With credentials
 * the `sbif_ipc` step keeps loading it, as before.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { parseChileanNumber } from "nw-tracker-contracts";
import type { ChileWallClock } from "./chileDate.js";
import { fetchOutboundText } from "./outboundFetch.js";
import { isSbifUfStale, isSbifUtmStale, sbifMonthlyPublicationEndYmd, type YearMonthParts } from "./sbifMonthlyPublication.js";
import { insertSiiRateRows, maxUfDate, maxUtmMonthParts } from "./sbifSyncDb.js";
import { fetchSiiOfficialIpcYear, siiUtmPageMonthRows, writeOfficialIpcMonths, type OfficialIpcMonth } from "./siiOfficialIpc.js";
import { fetchSiiUfYear, SII_USER_AGENT } from "./ufSiiSync.js";

/**
 * Where a new database's UF and UTM start: the first year the SII serves (the pages of 2012 and
 * before answer 404, checked 2026-12-24). The dollar's history starts in 2010 (`FX_HISTORY_START`),
 * so a document dated before 2013 finds a dollar and no UF: Banco Central's API is the source for
 * those years (`backfill:bcentral-uf`, `backfill:sbif-utm-ipc`).
 */
export const SII_RATES_HISTORY_START_YEAR = 2013;

/** Stale while the table is empty (whatever the day), then by the series' own monthly rule. */
export function isSiiUfStale(cl: ChileWallClock, maxUf: string | null, force = false): boolean {
  return maxUf == null || isSbifUfStale(cl, { forceSbif: force, maxUfDate: maxUf });
}

export function isSiiUtmStale(cl: ChileWallClock, maxUtm: YearMonthParts | null, force = false): boolean {
  return maxUtm == null || isSbifUtmStale(cl, { forceSbif: force, maxUtm });
}

export type SiiRatesSyncResult = { added: number; newest: { date: string; value: number } };

/**
 * The UF days of the SII's pages from `fromYear` on, checked: they start on 1 January of that year,
 * follow each other day by day, and reach today (the UF is published ahead, through the 9th of the
 * next month).
 */
async function fetchSiiUfFromYear(fromYear: number, cl: ChileWallClock): Promise<{ date: string; value: number }[]> {
  const lastYear = Number(sbifMonthlyPublicationEndYmd(cl).slice(0, 4));
  const rows: { date: string; value: number }[] = [];
  for (let y = fromYear; y <= lastYear; y++) {
    for (const [date, value] of await fetchSiiUfYear(y, cl.year)) rows.push({ date, value });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  let expected = `${fromYear}-01-01`;
  for (const r of rows) {
    if (r.date !== expected) throw new Error(`SII UF: ${expected} is missing (the next day listed is ${r.date}); nothing stored`);
    expected = addDaysIso(expected, 1);
  }
  const newest = rows[rows.length - 1];
  if (!newest || newest.date < cl.ymd) {
    throw new Error(`SII UF: the pages ${fromYear}–${lastYear} end at ${newest?.date ?? "nothing"}, before today ${cl.ymd}; nothing stored`);
  }
  return rows;
}

/** `sii_uf`: the whole history into an empty `uf_daily`, else the newest stored year onward. */
export async function syncSiiUf(cl: ChileWallClock, opts: { dryRun: boolean }): Promise<SiiRatesSyncResult> {
  const max = maxUfDate();
  const rows = await fetchSiiUfFromYear(max == null ? SII_RATES_HISTORY_START_YEAR : Number(max.slice(0, 4)), cl);
  return { added: insertSiiRateRows("uf", rows, opts.dryRun), newest: rows[rows.length - 1]! };
}

/**
 * The published UTM months of one year's page (`utm<year>.htm`: Mes | UTM | UTA | IPC…), January
 * onward, dated the first of the month as `utm_daily` keys them. A month with no UTM yet ends the
 * list. A later month that has one, a UTM that is not whole pesos, or a UTA that is not twelve
 * times its UTM (the page prints both) throws.
 */
export function parseSiiUtmPage(year: number, htmlText: string): { date: string; value: number }[] {
  const out: { date: string; value: number }[] = [];
  let ended = false;
  siiUtmPageMonthRows(year, htmlText).forEach((cells, i) => {
    const [name, utm, uta] = cells;
    const date = `${year}-${String(i + 1).padStart(2, "0")}-01`;
    if (!utm && !uta) {
      ended = true;
      return;
    }
    if (ended) throw new Error(`SII UTM ${year}: ${name} is published after an unpublished month`);
    if (!utm || !uta) throw new Error(`SII UTM ${date}: UTM «${utm}», UTA «${uta}»`);
    const value = parseChileanNumber(utm);
    if (!Number.isInteger(value) || value <= 0 || parseChileanNumber(uta) !== value * 12) {
      throw new Error(`SII UTM ${date}: UTM «${utm}» and UTA «${uta}» are not a whole UTM and twelve times it`);
    }
    out.push({ date, value });
  });
  return out;
}

/** One year's page. A year after the current one has no page until its January is published: a 404 there is an empty year. */
async function fetchSiiUtmYear(year: number, currentYear: number): Promise<{ date: string; value: number }[]> {
  const url = `https://www.sii.cl/valores_y_fechas/utm/utm${year}.htm`;
  const res = await fetchOutboundText({ label: `sii_utm:${year}`, url, userAgent: SII_USER_AGENT, decode: "latin1" });
  if (res.status === 404 && year > currentYear) return [];
  if (!res.ok) throw new Error(`SII UTM ${year}: HTTP ${res.status} ${url}`);
  return parseSiiUtmPage(year, res.text);
}

/**
 * `sii_utm`: the whole history into an empty `utm_daily`, else the newest stored year onward. Every
 * year before the current one must list its twelve months, and the current one this month's.
 */
export async function syncSiiUtm(cl: ChileWallClock, opts: { dryRun: boolean }): Promise<SiiRatesSyncResult> {
  const max = maxUtmMonthParts();
  const fromYear = max?.y ?? SII_RATES_HISTORY_START_YEAR;
  // December's page of the next year appears once January's UTM is out.
  const lastYear = cl.month === 12 ? cl.year + 1 : cl.year;
  const rows: { date: string; value: number }[] = [];
  for (let y = fromYear; y <= lastYear; y++) {
    const months = await fetchSiiUtmYear(y, cl.year);
    const needed = y < cl.year ? 12 : y === cl.year ? cl.month : 0;
    if (months.length < needed) {
      throw new Error(`SII UTM ${y}: ${months.length} month(s) published, ${needed} expected; nothing stored`);
    }
    rows.push(...months);
  }
  return { added: insertSiiRateRows("utm", rows, opts.dryRun), newest: rows[rows.length - 1]! };
}

/**
 * Stale while the table is empty, then from the 9th (the UF moves by the month's IPC from the 10th,
 * so the INE has published it) while last month's variation is not stored. `maxMonth` is the
 * newest stored month (first-of-month date).
 */
export function isSiiOfficialIpcStale(cl: ChileWallClock, maxMonth: string | null, force = false): boolean {
  if (maxMonth == null || force) return true;
  const lastMonth = cl.month === 1 ? `${cl.year - 1}-12-01` : `${cl.year}-${String(cl.month - 1).padStart(2, "0")}-01`;
  return cl.day >= 9 && maxMonth < lastMonth;
}

/**
 * `sii_ipc`: the whole history into an empty `ipc_official_monthly`, else the newest stored year
 * onward. Every year before last year must list its twelve months. The writer checks each
 * month against the UF and against what is stored, and writes all of them or none.
 */
export async function syncSiiOfficialIpc(
  cl: ChileWallClock,
  maxMonth: string | null,
  opts: { dryRun: boolean }
): Promise<{ added: number; newest: OfficialIpcMonth | null }> {
  const fromYear = maxMonth == null ? SII_RATES_HISTORY_START_YEAR : Number(maxMonth.slice(0, 4));
  const months: OfficialIpcMonth[] = [];
  for (let y = fromYear; y <= cl.year; y++) {
    const published = await fetchSiiOfficialIpcYear(y);
    // Last year's December is published in January, so only then may last year stop at November.
    const needed = y < cl.year - 1 ? 12 : y === cl.year - 1 ? 11 : 0;
    if (published.length < needed) {
      throw new Error(`SII IPC ${y}: ${published.length} month(s) published, at least ${needed} expected; nothing stored`);
    }
    months.push(...published);
  }
  const { added } = writeOfficialIpcMonths(months, opts.dryRun);
  return { added, newest: months[months.length - 1] ?? null };
}
