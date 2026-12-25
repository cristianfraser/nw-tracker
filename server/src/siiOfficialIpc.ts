/**
 * The INE's official monthly IPC variation as the SII publishes it, per year, in
 * `https://www.sii.cl/valores_y_fechas/utm/utm<year>.htm` (table: Mes | UTM | UTA | IPC puntos |
 * variación mensual | acumulada | 12 meses; Chilean numbers, one decimal). Stored in
 * `ipc_official_monthly` (migration 196).
 *
 * Every variation is checked against the UF, which the Banco Central moves by exactly that
 * figure: from the 10th of the month after the IPC month to the 9th of the month after that, the
 * UF grows by the variation (rounded to one decimal, it matched every month 2015-2026). The
 * printed index is not checked against the variation — it restarts at each base change (2019-01,
 * 2024-01) and is rounded to two decimals while the INE derives the variation unrounded.
 */
import { db } from "./db.js";
import { parseChileanNumber } from "./chileanNumber.js";
import { fetchOutboundText } from "./outboundFetch.js";
import { SII_USER_AGENT } from "./ufSiiSync.js";
import { roundReajustePct } from "./legalParameters.js";
import { SeriesNotSyncedError } from "./seriesNotSynced.js";

export type OfficialIpcMonth = { month: string; variationPct: number; indexPoints: number };

const MONTHS = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

function cellText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&aacute;/g, "á")
    .trim();
}

/**
 * The twelve month rows of one year's page, by month name, each its seven cells. Two rows for a
 * month, a row of another width or a missing month throws.
 */
export function siiUtmPageMonthRows(year: number, htmlText: string): string[][] {
  const body = htmlText.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "");
  const rows = new Map<string, string[]>();
  for (const tr of body.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...tr.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) => cellText(m[1]!));
    if (cells.length > 0 && MONTHS.includes(cells[0]!)) {
      if (rows.has(cells[0]!)) throw new Error(`SII IPC ${year}: two rows for ${cells[0]}`);
      if (cells.length !== 7) throw new Error(`SII IPC ${year} ${cells[0]}: ${cells.length} cells, expected 7`);
      rows.set(cells[0]!, cells);
    }
  }
  return MONTHS.map((name) => {
    const cells = rows.get(name);
    if (!cells) throw new Error(`SII IPC ${year}: no row for ${name}`);
    return cells;
  });
}

/**
 * The published months of one year's page, January onward. A month with no IPC yet ends the list;
 * a later month that has one, a missing month row, or an unparseable number throws.
 */
export function parseSiiUtmIpcPage(year: number, htmlText: string): OfficialIpcMonth[] {
  const out: OfficialIpcMonth[] = [];
  let ended = false;
  siiUtmPageMonthRows(year, htmlText).forEach((cells, i) => {
    const [name, , , points, variation] = cells;
    const month = `${year}-${String(i + 1).padStart(2, "0")}-01`;
    if (!points && !variation) {
      ended = true;
      return;
    }
    if (ended) throw new Error(`SII IPC ${year}: ${name} is published after an unpublished month`);
    if (!points || !variation) throw new Error(`SII IPC ${month}: index «${points}», variation «${variation}»`);
    out.push({ month, variationPct: parseChileanNumber(variation), indexPoints: parseChileanNumber(points) });
  });
  return out;
}

export async function fetchSiiOfficialIpcYear(year: number): Promise<OfficialIpcMonth[]> {
  const url = `https://www.sii.cl/valores_y_fechas/utm/utm${year}.htm`;
  const res = await fetchOutboundText({ label: "sii", url, userAgent: SII_USER_AGENT });
  if (!res.ok) throw new Error(`SII IPC ${year}: HTTP ${res.status}`);
  return parseSiiUtmIpcPage(year, res.text);
}

/** First day (YYYY-MM-DD) of the month `offset` months after `month` (a first-of-month date). */
function monthPlus(month: string, offset: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + offset;
  return `${y + Math.floor(m / 12)}-${String((((m % 12) + 12) % 12) + 1).padStart(2, "0")}-01`;
}

/** The UF window a month's variation moves: the 9th of the next month to the 9th of the one after. */
export function ufWindowForIpcMonth(month: string): { from: string; to: string } {
  return { from: `${monthPlus(month, 1).slice(0, 8)}09`, to: `${monthPlus(month, 2).slice(0, 8)}09` };
}

/**
 * The month's variation as the UF applies it: the UF's growth over the month's window, rounded
 * to one decimal (`ufOn(ymd)` → CLP per UF, or null when not stored). Null while the window is
 * not fully published.
 */
export function ufImpliedIpcVariationPct(month: string, ufOn: (ymd: string) => number | null): number | null {
  const w = ufWindowForIpcMonth(month);
  const a = ufOn(w.from);
  const b = ufOn(w.to);
  if (a == null || b == null) return null;
  return roundReajustePct((b / a - 1) * 100);
}

/**
 * Checks each month against the UF (`ufOn(ymd)` → CLP per UF, or null when not stored). Throws on
 * a month whose UF growth, rounded to one decimal, differs; returns the months the UF cannot check
 * yet (its window not fully published) — only the two latest months may be among them.
 */
export function verifyOfficialIpcAgainstUf(
  months: readonly OfficialIpcMonth[],
  ufOn: (ymd: string) => number | null
): string[] {
  const unchecked: string[] = [];
  for (const m of months) {
    const growth = ufImpliedIpcVariationPct(m.month, ufOn);
    if (growth == null) {
      unchecked.push(m.month);
      continue;
    }
    if (Math.abs(growth - m.variationPct) > 1e-9) {
      const w = ufWindowForIpcMonth(m.month);
      throw new Error(
        `SII IPC ${m.month}: published variation ${m.variationPct}% but the UF grew ${growth}% from ${w.from} to ${w.to}`
      );
    }
  }
  const latest = [...months].map((m) => m.month).sort().slice(-2);
  const stale = unchecked.filter((m) => !latest.includes(m));
  if (stale.length > 0) throw new Error(`SII IPC: no UF to check ${stale.join(", ")} — backfill uf_daily`);
  return unchecked;
}

/**
 * A printed index ratio that differs from the published variation by more than this (percentage
 * points) marks a base change: the index restarted (2019-01: −15,7 vs +0,1; 2024-01: −24,1 vs
 * +0,7). Ordinary months differ by at most 0,1 (two-decimal index vs unrounded INE variation).
 */
export const IPC_BASE_CHANGE_THRESHOLD_PP = 1;

/** `splicedRatio`: the month's growth in the Banco Central's spliced index, on a lookup that asks for it; null when it asked and that index is not stored. */
export type OfficialIpcLookup = (month: string) => { variationPct: number; indexPoints: number; splicedRatio?: number | null } | null;

/**
 * Percentage variation of the official IPC from the end of `fromMonth` to the end of `toMonth`
 * (both first-of-month dates, from ≤ to) — for a crypto cost, from = the month before the
 * purchase, to = the month before the sale; for the year-end reajuste, to = November. As the SII
 * computes it: the ratio of the printed index points inside one base (so January 2025 → November
 * 2025 is 109,47 / 105,62 = 3,645%, the 3,6% of Circular 5/2026 — chaining the one-decimal
 * variations would give 3,7%), bridged across a base change by that month's published variation,
 * or by its growth in the spliced index on a lookup that carries it ({@link IpcReajusteOptions.spliced}).
 * Unrounded; throws when a month in between is not stored.
 */
export function officialIpcVariationPctBetween(fromMonth: string, toMonth: string, lookup: OfficialIpcLookup): number {
  if (toMonth < fromMonth) throw new Error(`IPC variation: ${toMonth} is before ${fromMonth}`);
  const at = (m: string) => {
    const r = lookup(m);
    if (!r) throw new Error(`IPC variation: no official IPC for ${m}`);
    return r;
  };
  let factor = 1;
  let previous = at(fromMonth);
  for (let m = monthPlus(fromMonth, 1); m <= toMonth; m = monthPlus(m, 1)) {
    const cur = at(m);
    const ratio = cur.indexPoints / previous.indexPoints;
    const sameBase = Math.abs((ratio - 1) * 100 - cur.variationPct) <= IPC_BASE_CHANGE_THRESHOLD_PP;
    if (!sameBase && cur.splicedRatio === null) throw new Error(`IPC variation: the index restarts in ${m}, and the spliced index of that month and the one before is not stored`);
    factor *= sameBase ? ratio : (cur.splicedRatio ?? 1 + cur.variationPct / 100);
    previous = cur;
  }
  return (factor - 1) * 100;
}

/**
 * `officialIpcVariationPctBetween` for an income year that has not closed: a month after the latest
 * published one (the INE publishes month M on the 8th of M+1) reads as that latest month — the same
 * stand-in the year-end reajuste uses while November is pending. A missing month inside the
 * published range still throws.
 */
export function officialIpcVariationPctWithStandIn(lookup: OfficialIpcLookup, latestMonth: string) {
  const clamp = (m: string) => (m > latestMonth ? latestMonth : m);
  return (fromMonth: string, toMonth: string): number =>
    officialIpcVariationPctBetween(clamp(fromMonth), clamp(toMonth), lookup);
}

/** The newest stored month, or null while the series was never loaded. */
export function maxOfficialIpcMonth(): string | null {
  return (db.prepare(`SELECT MAX(month) AS m FROM ipc_official_monthly`).get() as { m: string | null }).m;
}

export function latestOfficialIpcMonth(): string {
  const m = maxOfficialIpcMonth();
  if (!m) throw new SeriesNotSyncedError("ipc_official");
  return m;
}

export function loadOfficialIpcLookup(spliced = false): OfficialIpcLookup {
  const rows = db
    .prepare(
      `SELECT o.month, o.variation_pct, o.index_points, s.ipc_index / b.ipc_index AS spliced
       FROM ipc_official_monthly o
       LEFT JOIN ipc_daily s ON s.date = o.month
       LEFT JOIN ipc_daily b ON b.date = date(o.month, '-1 month')`
    )
    .all() as { month: string; variation_pct: number; index_points: number; spliced: number | null }[];
  const map = new Map(rows.map((r) => [r.month, { variationPct: r.variation_pct, indexPoints: r.index_points, ...(spliced ? { splicedRatio: r.spliced } : {}) }] as const));
  return (month) => map.get(month) ?? null;
}

export function loadUfLookup(): (ymd: string) => number | null {
  const get = db.prepare(`SELECT clp_per_uf FROM uf_daily WHERE date = ?`);
  return (ymd) => (get.get(ymd) as { clp_per_uf: number } | undefined)?.clp_per_uf ?? null;
}

/**
 * Verifies `months` against the UF and upserts them in one transaction. A stored month whose
 * figures change throws (the SII does not revise a published month; a change means a parse
 * problem). Returns the months written for the first time and the ones the UF could not check yet.
 */
export function writeOfficialIpcMonths(
  months: readonly OfficialIpcMonth[],
  dryRun: boolean
): { added: number; ufUnchecked: string[] } {
  const ufUnchecked = verifyOfficialIpcAgainstUf(months, loadUfLookup());
  return db.transaction(() => {
    const get = db.prepare(`SELECT variation_pct, index_points FROM ipc_official_monthly WHERE month = ?`);
    const put = db.prepare(
      `INSERT INTO ipc_official_monthly (month, variation_pct, index_points) VALUES (?, ?, ?)
       ON CONFLICT(month) DO NOTHING`
    );
    let added = 0;
    for (const m of months) {
      const s = get.get(m.month) as { variation_pct: number; index_points: number } | undefined;
      if (s) {
        if (s.variation_pct !== m.variationPct || s.index_points !== m.indexPoints) {
          throw new Error(
            `SII IPC ${m.month}: stored ${s.variation_pct}% / ${s.index_points} but the page now says ${m.variationPct}% / ${m.indexPoints}`
          );
        }
        continue;
      }
      added++;
      if (!dryRun) put.run(m.month, m.variationPct, m.indexPoints);
    }
    return { added, ufUnchecked };
  })();
}

/* -------------------------------- the reajuste -------------------------------- */

/**
 * The first-of-month date of the month before `ymd`'s: a reajuste runs from the end of the month
 * before the event (the IPC of a month is published in the next). Kept here until the shared
 * formats module offers it.
 */
export function monthBeforeYmd(ymd: string): string {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(5, 7)) - 1;
  return m === 0 ? `${y - 1}-12-01` : `${y}-${String(m).padStart(2, "0")}-01`;
}

/**
 * The month a year-end reajuste runs to: November of the income year (the SII's factors for
 * December use November's IPC), or the latest published month while November is not published —
 * then the result is provisional.
 */
export function decemberReajuste(incomeYear: number, latestMonth: string): { toMonth: string; provisional: boolean } {
  const november = `${incomeYear}-11-01`;
  const provisional = latestMonth < november;
  return { toMonth: provisional ? latestMonth : november, provisional };
}

export type IpcReajusteOptions = {
  /** Round each percentage to the SII's one decimal (`roundReajustePct`). */
  round: boolean;
  /** Every percentage as {@link IpcReajuste.yearEndPct} gives it (the SII's year-end factors). */
  floorAtZero?: boolean;
  /**
   * Bridge a base change with the Banco Central's spliced index, as the INE accumulates a year: from
   * December 2023 to November 2024 it gives 4,7%, the factor the banks and the SII use, where the
   * one-decimal variation of January gives 4,8%. Only the bank interest asks for it so far: asking
   * for it everywhere moves the other items of years already drafted.
   */
  spliced?: boolean;
  /** Injected for tests; the stored official IPC by default. */
  lookup?: OfficialIpcLookup;
  latestMonth?: string;
};

export type IpcReajuste = {
  /** The latest published month (the stand-in for any later month). */
  latestMonth(): string;
  /** The reajuste percentage from the end of `fromMonth` to the end of `toMonth` (first-of-month dates). */
  pct(fromMonth: string, toMonth: string): number;
  /**
   * As the SII's year-end factors: 0 when the event is in or after the target month, never
   * negative (a deflation leaves the amount as it is).
   */
  yearEndPct(fromMonth: string, toMonth: string): number;
  /** {@link decemberReajuste} against the latest published month. */
  december(incomeYear: number): { toMonth: string; provisional: boolean };
};

/**
 * The one IPC reajuste every tax computation uses: the official variation with the open year's
 * stand-in, rounded and floored as the caller's rule says. Loads the IPC on first use, so a year
 * with nothing to reajust never needs it stored.
 */
export function ipcReajuste(opts: IpcReajusteOptions): IpcReajuste {
  let latest = opts.latestMonth ?? null;
  let between: ((a: string, b: string) => number) | null = null;
  const latestMonth = () => (latest ??= latestOfficialIpcMonth());
  const raw = (fromMonth: string, toMonth: string): number => {
    between ??= officialIpcVariationPctWithStandIn(opts.lookup ?? loadOfficialIpcLookup(opts.spliced), latestMonth());
    const p = between(fromMonth, toMonth);
    return opts.round ? roundReajustePct(p) : p;
  };
  const yearEndPct = (fromMonth: string, toMonth: string): number => (fromMonth >= toMonth ? 0 : Math.max(0, raw(fromMonth, toMonth)));
  return {
    latestMonth,
    pct: opts.floorAtZero ? yearEndPct : raw,
    yearEndPct,
    december: (incomeYear) => decemberReajuste(incomeYear, latestMonth()),
  };
}
