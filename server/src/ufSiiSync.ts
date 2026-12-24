/** Official daily UF from SII HTML tables (valores y fechas). */

import { fetchOutboundText } from "./outboundFetch.js";
import { decodeHtmlEntities, isChileanNumber, monthFromSpanishName, parseChileanNumber } from "nw-tracker-contracts";

const SII_UF_BASE = "https://www.sii.cl/valores_y_fechas/uf";

/** A day cell, Chilean-format ("4x.xxx,xx"); null when it holds no number (a future day is blank). */
function parseChileanUfCell(raw: string): number | null {
  const t = decodeHtmlEntities(raw).trim();
  if (!isChileanNumber(t)) return null;
  const n = parseChileanNumber(t);
  if (n < 1000 || n > 1e6) return null;
  return n;
}


/** How the app names itself to the SII (its UF and IPC pages). */
export const SII_USER_AGENT = "nw-tracker-sii/1.0";

export function parseSiiUfYearHtml(html: string, year: number): Map<string, number> {
  const out = new Map<string, number>();
  const chunks = html.split("<div class='meses' id='");
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const idEnd = chunk.indexOf("'>");
    if (idEnd < 0) continue;
    const id = chunk.slice(0, idEnd);
    const month = id.startsWith("mes_") ? monthFromSpanishName(id.slice(4)) : null;
    if (!month) continue;
    const body = chunk.slice(idEnd + 2);
    const cellRe = /<strong>(\d+)<\/strong><\/th>\s*<td[^>]*>([^<]*)<\/td>/gi;
    let m: RegExpExecArray | null;
    while ((m = cellRe.exec(body)) !== null) {
      const day = parseInt(m[1]!, 10);
      const clp = parseChileanUfCell(m[2]!);
      if (clp == null || day < 1 || day > 31) continue;
      const d = new Date(Date.UTC(year, month - 1, day));
      if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
        continue;
      }
      const ymd = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      out.set(ymd, clp);
    }
  }
  return out;
}

/**
 * One year's SII table (`uf{year}.htm`) → YYYY-MM-DD → CLP per UF. The page of a year after the
 * current Chile year exists only once its first values are published (December 9th): until then
 * it is a 404, which means nothing published yet (an empty year). Any other failure throws.
 */
export async function fetchSiiUfYear(year: number, currentYear: number): Promise<Map<string, number>> {
  const url = `${SII_UF_BASE}/uf${year}.htm`;
  const res = await fetchOutboundText({ label: `sii_uf:${year}`, url, userAgent: SII_USER_AGENT, decode: "latin1" });
  if (res.status === 404 && year > currentYear) return new Map();
  if (!res.ok) throw new Error(`SII UF ${year}: HTTP ${res.status} ${url}`);
  return parseSiiUfYearHtml(res.text, year);
}

/** SII rows with `date` strictly after `lastYmd` and on/before `endYmd`. */
export async function fetchSiiUfAfterDate(
  lastYmd: string,
  endYmd: string,
  currentYear: number
): Promise<{ date: string; clpPerUf: number }[]> {
  const y0 = Number(lastYmd.slice(0, 4));
  const y1 = Number(endYmd.slice(0, 4));
  if (!Number.isFinite(y0) || !Number.isFinite(y1)) {
    throw new Error(`fetchSiiUfAfterDate: invalid range ${lastYmd}..${endYmd}`);
  }
  const merged = new Map<string, number>();
  for (let y = y0; y <= y1; y++) {
    const yearMap = await fetchSiiUfYear(y, currentYear);
    for (const [d, v] of yearMap) merged.set(d, v);
  }
  const out: { date: string; clpPerUf: number }[] = [];
  for (const [date, clpPerUf] of merged) {
    if (date <= lastYmd || date > endYmd) continue;
    out.push({ date, clpPerUf });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}
