/**
 * Fintual's public list of series and their prices, answered from the reference database in a document
 * replay, whose server reaches no site: `scripts/document-replay.ts` writes the answers and
 * `scripts/document-replay-fintual.ts`, loaded into the replay's server alone, gives them. Only the series the
 * reference's own goals price with are there, so a replay does not show that a serie is the only one of
 * Fintual's whole list that fits a goal.
 */
import type Database from "better-sqlite3";

const LIST = "https://inversiones.fintual.com/api/managed_funds/serie";
const PRICES = `${LIST}/share_price`;

/** The file of answers, in the replay's work folder. */
export const FINTUAL_ANSWERS_FILE = "fintual-public.json";

export type ReferenceSerie = { id: number; fund: string; apv: boolean; prices: [day: string, value: number][] };

/** `standsIn`: whether a price's note says Fintual did not publish it (`isFintualCarryForwardFundUnitNote`). */
export function fintualSeriesOfReference(source: Database.Database, standsIn: (note: string) => boolean): ReferenceSerie[] {
  const goals = source.prepare(`SELECT public_serie, fund_name, apv, series_key FROM fintual_goals ORDER BY public_serie, series_key`).all() as {
    public_serie: number;
    fund_name: string;
    apv: number;
    series_key: string;
  }[];
  const bars = source.prepare(`SELECT day, unit_value, COALESCE(note, '') AS note FROM fund_unit_daily WHERE series_key = ? AND cert_scratch = 0 ORDER BY day`);
  const out = new Map<number, ReferenceSerie>();
  for (const g of goals) {
    if (out.has(g.public_serie)) continue;
    const prices = (bars.all(g.series_key) as { day: string; unit_value: number; note: string }[]).filter((b) => !standsIn(b.note)).map((b): [string, number] => [b.day, b.unit_value]);
    out.set(g.public_serie, { id: g.public_serie, fund: g.fund_name, apv: g.apv === 1, prices });
  }
  return [...out.values()];
}

/** Fintual's answer to `href`, or null when it asks for something else. */
export function fintualPublicAnswer(href: string, series: readonly ReferenceSerie[]): unknown[] | null {
  const url = new URL(href);
  const asked = `${url.origin}${url.pathname}`;
  if (asked === LIST) {
    return series.map((s) => ({ id: s.id, name: `serie ${s.id}`, managed_fund: { id: s.id, name: s.fund, country: 1 }, tax_treatment: { name: s.apv ? "APV" : "General" } }));
  }
  if (asked !== PRICES) return null;
  const id = Number(url.searchParams.get("fund_serie"));
  const [from, to] = [url.searchParams.get("start_date") ?? "", url.searchParams.get("end_date") ?? ""];
  const serie = series.find((s) => s.id === id);
  return serie ? serie.prices.filter(([day]) => day >= from && day <= to).map(([date, value]) => ({ managed_fund_serie: id, date, value })) : [];
}
