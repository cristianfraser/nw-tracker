/**
 * Declares a Fintual goal the signed-in read lists and the app does not track, once figures prove
 * which public serie it holds. Nothing Fintual states about a goal names that serie, so it is
 * proven by price: the goal's own valor cuota on each closure day the polls saw (its valuation ÷ its
 * shares, as the accrued balance states them) is held to the official price of every Chilean serie
 * of its tax kind on that day (`/api/managed_funds/serie` lists them, with their funds). One day may
 * agree by chance, since the comparison has a tolerance: the goal's serie is the only one that
 * carries every published day on file, over at least {@link FINTUAL_SERIE_PROOF_DAYS} of them.
 * Anything else declares nothing, and a day that disagrees is never dropped to try another.
 *
 * Fintual publishes a day's official prices the day after, so the figures are kept
 * (`fintual_goal_sightings`, one row per day) and proven by later polls. A goal declared here is
 * valued from the next poll on; its cuotas come from its certificado, as every goal's.
 */
import { db } from "./db.js";
import type { FintualGoalRow } from "./fintualApiLib.js";
import { declareFintualGoal, FintualGoalNamesakeError } from "./fintualGoalDeclare.js";
import { fintualGoalById, fintualGoals } from "./fintualGoals.js";
import { bindFintualNamedGoalAccount, fintualGoalNameKey, raiseFintualGoalNameUnconfirmed } from "./fintualNamedGoals.js";
import { fetchFintualPublicSeriePrices, FINTUAL_PUBLIC_SERIE_TOLERANCE_REL } from "./fintualPublicSeriePrice.js";
import { fetchGoalAccruedBalance, fintualGoalFundPrice, fintualGoalKind } from "./fintualRealAssetNav.js";
import { FINTUAL_INVERSIONES_API_BASE, FINTUAL_RN_MANAGED_FUND_ID } from "./fintualRiskyNorrisComposition.js";
import { fetchOutboundText } from "./outboundFetch.js";

export const FINTUAL_PUBLIC_SERIES_URL = `${FINTUAL_INVERSIONES_API_BASE}/api/managed_funds/serie`;

/** `managed_fund.country` of the Chilean funds in Fintual's list. */
const CHILE_COUNTRY_ID = 1;
/** `tax_treatment.name` of an APV serie. */
const APV_TAX_TREATMENT = "APV";

export type FintualPublicSerie = { id: number; fundId: number; fundName: string; serieName: string; apv: boolean };

/** The Chilean series of Fintual's public list. A row that does not read throws. */
export function parseFintualPublicSeries(body: unknown): FintualPublicSerie[] {
  if (!Array.isArray(body)) throw new Error("Fintual public series: the list is not an array");
  const out: FintualPublicSerie[] = [];
  for (const item of body) {
    const o = item as { id?: unknown; name?: unknown; managed_fund?: { id?: unknown; name?: unknown; country?: unknown }; tax_treatment?: { name?: unknown } };
    const fund = o?.managed_fund;
    const tax = o?.tax_treatment?.name;
    if (
      !Number.isInteger(o?.id) || typeof o.name !== "string" || !fund || !Number.isInteger(fund.id) ||
      typeof fund.name !== "string" || !fund.name.trim() || !Number.isInteger(fund.country) || typeof tax !== "string"
    ) {
      throw new Error(`Fintual public series: a row does not read (${JSON.stringify(item).slice(0, 200)})`);
    }
    if (fund.country !== CHILE_COUNTRY_ID) continue;
    out.push({ id: o.id as number, fundId: fund.id as number, fundName: fund.name.trim(), serieName: o.name, apv: tax === APV_TAX_TREATMENT });
  }
  return out;
}

async function fetchFintualPublicSeries(fetchImpl?: typeof fetch): Promise<FintualPublicSerie[]> {
  const res = await fetchOutboundText({
    label: "fintual_series",
    url: FINTUAL_PUBLIC_SERIES_URL,
    userAgent: "nw-tracker/1.0 (+fintual public series)",
    accept: "application/json",
    timeoutMs: 20_000,
    fetchImpl,
  });
  if (!res.ok) throw new Error(`Fintual public series: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  // json-ok: parseFintualPublicSeries checks the list and every row, else it throws
  return parseFintualPublicSeries(JSON.parse(res.text) as unknown);
}

export type FintualGoalSighting = { goalId: string; closureYmd: string; unitValue: number; valuationClp: number };

/** The published closure days a serie must carry, alone, before a goal is declared on it: a trading week. */
export const FINTUAL_SERIE_PROOF_DAYS = 5;

export type FintualSerieProof =
  | { verdict: "proven"; serie: FintualPublicSerie }
  /** Too few of the days on file have their official prices yet. */
  | { verdict: "collecting" }
  /** No serie, or more than one, carries every published day on file. */
  | { verdict: "none" | "several"; matched: FintualPublicSerie[] };

/**
 * Which of `candidates` carries the goal's valor cuota on every day of `sightings` that is
 * published. A day is published once every serie that has prices on these days has that day's: with
 * one missing, no other can be called the only match. The valuation is whole pesos, so a small
 * goal's valor cuota is only known to one peso over its value: the tolerance widens to that, and a
 * goal too small to tell two series apart proves nothing.
 */
export function proveFintualGoalSerie(
  sightings: readonly FintualGoalSighting[],
  candidates: readonly { serie: FintualPublicSerie; official: ReadonlyMap<string, number> }[]
): { proof: FintualSerieProof; publishedDays: number } {
  const priced = candidates.filter((c) => sightings.some((s) => c.official.has(s.closureYmd)));
  const published = priced.length === 0 ? [] : sightings.filter((s) => priced.every((c) => c.official.has(s.closureYmd)));
  const publishedDays = published.length;
  if (publishedDays < FINTUAL_SERIE_PROOF_DAYS) return { proof: { verdict: "collecting" }, publishedDays };
  const carries = (official: ReadonlyMap<string, number>, s: FintualGoalSighting): boolean => {
    const price = official.get(s.closureYmd);
    if (price == null) throw new Error(`Fintual public serie: no price on the published day ${s.closureYmd}`);
    return Math.abs(price - s.unitValue) / price <= Math.max(FINTUAL_PUBLIC_SERIE_TOLERANCE_REL, 1 / s.valuationClp);
  };
  const matched = priced.filter((c) => published.every((s) => carries(c.official, s))).map((c) => c.serie);
  const only = matched.length === 1 ? matched[0] : undefined;
  if (only) return { proof: { verdict: "proven", serie: only }, publishedDays };
  return { proof: { verdict: matched.length === 0 ? "none" : "several", matched }, publishedDays };
}

/** A fund's name as the accounts show it: Fintual's list prints it in lower case. */
function fundDisplayName(name: string): string {
  return name.replace(/(^|\s)(\p{L})/gu, (_, space: string, letter: string) => space + letter.toUpperCase());
}

const stmtSightings = db.prepare(
  `SELECT goal_id, closure_ymd, unit_value, valuation_clp FROM fintual_goal_sightings WHERE goal_id = ? ORDER BY closure_ymd`
);
const stmtPutSighting = db.prepare(
  `INSERT INTO fintual_goal_sightings (goal_id, closure_ymd, unit_value, valuation_clp) VALUES (?, ?, ?, ?)
   ON CONFLICT (goal_id, closure_ymd) DO UPDATE SET unit_value = excluded.unit_value, valuation_clp = excluded.valuation_clp`
);
const stmtDropSightings = db.prepare(`DELETE FROM fintual_goal_sightings WHERE goal_id = ?`);

function storedSightings(goalId: string): FintualGoalSighting[] {
  const rows = stmtSightings.all(goalId) as { goal_id: string; closure_ymd: string; unit_value: number; valuation_clp: number }[];
  return rows.map((r) => ({ goalId: r.goal_id, closureYmd: r.closure_ymd, unitValue: r.unit_value, valuationClp: r.valuation_clp }));
}

/** What the signed-in read states about the goal's one fund now; null for a goal that holds no cuotas. */
async function currentSighting(row: FintualGoalRow): Promise<FintualGoalSighting | null> {
  const balance = await fetchGoalAccruedBalance(row);
  const fund = fintualGoalFundPrice(balance, `${row.id} ${row.name}`);
  if (!fund) return null;
  return { goalId: row.id, closureYmd: balance.closureYmd, unitValue: fund.fundPriceClp, valuationClp: Math.round(fund.valuationClp) };
}

/**
 * One line per untracked goal, saying what the poll did about it. Never throws: an untracked goal
 * was a note before this existed, and stays one when it cannot be read or proven.
 */
export async function discoverFintualGoals(
  untracked: readonly FintualGoalRow[],
  opts: { dryRun: boolean; fetchImpl?: typeof fetch }
): Promise<string[]> {
  if (untracked.length === 0) return [];
  const byHand = "npm run fintual:declare-goal -w nw-tracker-server";
  let series: FintualPublicSerie[];
  try {
    series = await fetchFintualPublicSeries(opts.fetchImpl);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return untracked.map((g) => `goal ${g.id} «${g.name}» is not tracked: not valued (its serie could not be looked up: ${why})`);
  }
  const lines: string[] = [];
  for (const row of untracked) {
    const head = `goal ${row.id} «${row.name}» is not tracked: not valued`;
    try {
      if (fintualGoalById(row.id)) continue;
      const kind = fintualGoalKind(row);
      const apv = kind === "apv_a" || kind === "apv_b";
      const now = await currentSighting(row);
      if (!now) {
        lines.push(`${head} (it holds no cuotas, so no price proves its serie: ${byHand})`);
        continue;
      }
      if (!opts.dryRun) stmtPutSighting.run(now.goalId, now.closureYmd, now.unitValue, now.valuationClp);
      const sightings = [...storedSightings(row.id).filter((s) => s.closureYmd !== now.closureYmd), now].sort((a, b) => a.closureYmd.localeCompare(b.closureYmd));
      const firstYmd = sightings[0]!.closureYmd;
      const lastYmd = sightings[sightings.length - 1]!.closureYmd;
      const candidates = [];
      // Fewer days on file than the proof needs: no price is asked for yet.
      if (sightings.length >= FINTUAL_SERIE_PROOF_DAYS) {
        for (const serie of series.filter((s) => s.apv === apv)) {
          candidates.push({ serie, official: await fetchFintualPublicSeriePrices(serie.id, firstYmd, lastYmd, { fetchImpl: opts.fetchImpl }) });
        }
      }
      const { proof, publishedDays } = proveFintualGoalSerie(sightings, candidates);
      if (proof.verdict === "collecting") {
        lines.push(`${head} (its serie is proven by ${FINTUAL_SERIE_PROOF_DAYS} published closure days: ${sightings.length} on file${candidates.length > 0 ? `, ${publishedDays} published` : ""})`);
        continue;
      }
      if (proof.verdict !== "proven") {
        const found = proof.verdict === "none" ? "no serie" : `${proof.matched.length} series (${proof.matched.map((s) => s.id).join(", ")})`;
        lines.push(`${head} (${found} carried its valor cuota on all ${publishedDays} published days since ${firstYmd}: ${byHand})`);
        continue;
      }
      const serie = proof.serie;
      const what = `${fundDisplayName(serie.fundName)} serie ${serie.serieName.toUpperCase()} (public serie ${serie.id})`;
      if (opts.dryRun) {
        lines.push(`${head} (would be declared on ${what})`);
        continue;
      }
      // Two goals of one name and an account a mail created under it: which goal it is, is a person's call.
      const nameKey = fintualGoalNameKey(row.name);
      const namesakes =
        untracked.filter((g) => fintualGoalNameKey(g.name) === nameKey).length + fintualGoals().filter((g) => fintualGoalNameKey(g.name) === nameKey).length;
      if (namesakes > 1 && bindFintualNamedGoalAccount(row.id, row.name, namesakes) === "ambiguous") {
        lines.push(`${head} (${namesakes} goals are named «${row.name}» and a mail's account waits under that name: declare it by hand, ${byHand})`);
        continue;
      }
      db.transaction(() => {
        declareFintualGoal({
          goalId: row.id,
          name: row.name,
          fundName: fundDisplayName(serie.fundName),
          publicSerie: serie.id,
          apvRegime: kind === "apv_a" ? "a" : kind === "apv_b" ? "b" : null,
          categorySlug: apv ? null : kind === "reserve" ? "fondo_reserva" : "fintual_risky_norris",
          rnProxy: serie.fundId === FINTUAL_RN_MANAGED_FUND_ID,
          listedNames: new Set(untracked.filter((g) => g.id !== row.id).map((g) => fintualGoalNameKey(g.name))),
        });
        stmtDropSightings.run(row.id);
      })();
      lines.push(`goal ${row.id} «${row.name}» was declared on ${what}, by its valor cuota of ${publishedDays} days (${firstYmd} to ${lastYmd}): valued from the next poll, its cuotas come from its certificado`);
    } catch (e) {
      if (e instanceof FintualGoalNamesakeError) for (const a of e.accounts) raiseFintualGoalNameUnconfirmed(a.name, untracked.map((g) => ({ goalId: g.id, name: g.name })));
      lines.push(`${head} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return lines;
}
