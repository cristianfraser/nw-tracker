/**
 * What a certificado de transacciones changes here (`fund_account.transactions`). A person's send reconciles it
 * with the goals on file (`fintualCertImport.ts`). A run's send (`automatic`) also builds the goals, for it
 * needs nobody signed in:
 *
 * - **the serie of an investment nobody declared** is proven by price. The certificado prints each day's
 *   valor cuota, so the one public serie that carries the last {@link PROOF_WINDOW_DAYS} printed days, and
 *   then every day it ever printed, is the fund's. An emptied goal is proven the same way, which no goals
 *   read can do. The APV régimen is only what Fintual prints in the name («… APV-A»), and only with an APV
 *   serie: the two régimens share a serie, so no price tells them apart. Anything else declares nothing, and
 *   stays as a condition (`fintual-certificado:<investment id>`) until it is declared.
 * - **an account a mail created under an earlier name** of a goal is joined to it when every movement of the
 *   account is, one to one, a row of that one investment: the same pesos, the cuotas it states, within days.
 *   Else the person is asked whose name it is, as for any other name.
 * - **the prices** are the official ones from before the certificado's first day, not only of the days it moved.
 *
 * The network half runs before the transaction ({@link prepareFintualCertificado}).
 */
import { addDaysIso, type FundAccountTransactionsApplyDetails, type FundAccountTransactionsPayload, type FundInvestment } from "nw-tracker-contracts";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { recordCertificadoSales, settleFundSales } from "./fintualFundSales.js";
import { settleStateBonuses } from "./stateBonuses.js";
import { db } from "./db.js";
import { certPlanRows, cuotasOf, importFintualCertificado, loadExistingFlows, matchCertRowsToFlows, sameCuotas, type CertPlanRow, type FintualCertWait } from "./fintualCertImport.js";
import { aggregateFintualCertificado } from "./fintualCertificadoTransacciones.js";
import { matchFintualCertificadoInvestment } from "./fintualCertV2.js";
import { FintualGoalNamesakeError } from "./fintualGoalDeclare.js";
import { declareFintualGoalOnSerie, fetchFintualPublicSeries, FINTUAL_SERIE_PROOF_DAYS, publicSerieLabel, type FintualPublicSerie } from "./fintualGoalDiscovery.js";
import { fintualGoalById, fintualGoalByImportKey, isDocumentGoal, type FintualGoal } from "./fintualGoals.js";
import { fintualGoalNameKey, fintualGoalsKnownByNameOnly, joinFintualNamedGoalAccount, nameFintualGoalFromCertificado, raiseFintualGoalNameAmbiguous, raiseFintualGoalNameUnconfirmed } from "./fintualNamedGoals.js";
import { fetchFintualPublicSeriePrices, fintualPricesNeededFrom, fintualSeriesMissingEarlyPrices, FINTUAL_PUBLIC_SERIE_TOLERANCE_REL, firstFundUnitDay, publishedFundUnit, reconcileFundUnitSeriesWithOfficialPrices } from "./fintualPublicSeriePrice.js";
import { requireAt } from "./requireAt.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";

/** The latest printed days every public serie is held to; the ones that carry them are held to the whole history. */
const PROOF_WINDOW_DAYS = 60;

type SerieLookup =
  | { serie: FintualPublicSerie }
  /** What the certificado states proves no serie: a person declares the goal. */
  | { unproven: string }
  /** Fintual did not answer: asked again by the next run. */
  | { failed: string };

export type FintualCertificadoLookups = {
  /** By investment id, those nobody declared. */
  series: ReadonlyMap<string, SerieLookup>;
  /** By investment id: the official prices from its first day, where the app lacks them. */
  prices: ReadonlyMap<string, ReadonlyMap<string, number>>;
};

/** How near a day Fintual published nothing for must have one it did, before and after: a long weekend. */
const UNPUBLISHED_DAYS = 4;

const isPriceOf = (price: number | undefined, value: number): boolean => price != null && Math.abs(price - value) / price <= FINTUAL_PUBLIC_SERIE_TOLERANCE_REL;

/**
 * Every value a printed day states is the serie's official one. A day Fintual published nothing for says nothing
 * among days it did; anywhere else it says that the serie is another.
 */
function carriesEveryDay(official: ReadonlyMap<string, number>, printed: FundInvestment["unit_values"]): boolean {
  const publishedNear = (day: string, step: 1 | -1) => Array.from({ length: UNPUBLISHED_DAYS }, (_, i) => official.has(addDaysIso(day, step * (i + 1)))).some(Boolean);
  return printed.every(([day, value]) => {
    const price = official.get(day);
    if (price == null) return publishedNear(day, -1) && publishedNear(day, 1);
    return isPriceOf(price, value);
  });
}

const heldSeveral = (inv: FundInvestment): string | null =>
  inv.holdings.length > 1 ? `it held ${inv.holdings.map((h) => `${h.fund} ${h.serie}`).join(" and ")}, and an account is valued by one serie` : null;

async function proveSerie(inv: FundInvestment, series: readonly FintualPublicSerie[], official: (serie: number, from: string, to: string) => Promise<ReadonlyMap<string, number>>): Promise<{ lookup: SerieLookup; prices?: ReadonlyMap<string, number> }> {
  const unproven = (why: string) => ({ lookup: { unproven: why } });
  const several = heldSeveral(inv);
  if (several != null) return unproven(several);
  if (inv.unit_values.length < FINTUAL_SERIE_PROOF_DAYS) return unproven(`it prints ${inv.unit_values.length} valores cuota, and ${FINTUAL_SERIE_PROOF_DAYS} prove a serie`);
  const recent = inv.unit_values.slice(-PROOF_WINDOW_DAYS);
  const [from] = requireAt(recent, 0, "the first day of the proof");
  const [to] = requireAt(recent, recent.length - 1, "the last day of the proof");
  const matched: FintualPublicSerie[] = [];
  let priced = false;
  for (const serie of series) {
    // With the days around them, which an unpublished first or last day is judged by.
    const prices = await official(serie.id, addDaysIso(from, -UNPUBLISHED_DAYS), addDaysIso(to, UNPUBLISHED_DAYS));
    const days = recent.filter(([day]) => prices.has(day));
    if (days.length === 0) continue;
    priced = true;
    if (!days.every(([day, value]) => isPriceOf(prices.get(day), value))) continue;
    // Nothing contradicts it and it lacks days: with it undecided, no other can be called the only one.
    if (days.length < FINTUAL_SERIE_PROOF_DAYS || !carriesEveryDay(prices, recent)) return unproven(`${publicSerieLabel(serie)} may be its serie, and Fintual publishes no price of it for some of its last days`);
    matched.push(serie);
  }
  if (!priced) return unproven("Fintual publishes no prices for its last days");
  const [first] = requireAt(inv.unit_values, 0, "the first printed day");
  const whole: { serie: FintualPublicSerie; prices: ReadonlyMap<string, number> }[] = [];
  for (const serie of matched) {
    const prices = await official(serie.id, fintualPricesNeededFrom(first), chileCalendarTodayYmd());
    if (carriesEveryDay(prices, inv.unit_values)) whole.push({ serie, prices });
  }
  if (whole.length !== 1) return unproven(whole.length === 0 ? "no public serie has the valor cuota it prints on every day" : `${whole.length} public series have the same valor cuota on every day`);
  const { serie, prices } = requireAt(whole, 0, "the one serie");
  // The printed fund never picks the serie. But where Fintual lists that fund, a match with another says the true one's prices did not come.
  const fund = requireAt(inv.holdings, 0, "the fund it prints").fund;
  const sameFund = (s: FintualPublicSerie) => fintualGoalNameKey(s.fundName) === fintualGoalNameKey(fund);
  if (!sameFund(serie) && series.some(sameFund)) return unproven(`its valor cuota is that of ${publicSerieLabel(serie)}, and it prints the fund ${fund}`);
  if (serie.apv && inv.apv_regime == null) return unproven(`${publicSerieLabel(serie)} is an APV serie, and its name does not say which régimen`);
  if (!serie.apv && inv.apv_regime != null) return unproven(`its name says APV-${inv.apv_regime.toUpperCase()}, and ${publicSerieLabel(serie)} is no APV serie`);
  return { lookup: { serie }, prices };
}

/** Asks Fintual's public endpoints for what an automatic send declares goals and values them with. Nothing about the person is asked or sent. */
export async function prepareFintualCertificado(payload: FundAccountTransactionsPayload, fetchImpl?: typeof fetch): Promise<FintualCertificadoLookups> {
  const lookups = { series: new Map<string, SerieLookup>(), prices: new Map<string, ReadonlyMap<string, number>>() };
  if (!payload.automatic) return lookups;
  const asked = new Map<string, Promise<ReadonlyMap<string, number>>>();
  const official = (serie: number, from: string, to: string) => {
    const key = `${serie}|${from}|${to}`;
    const answer = asked.get(key) ?? fetchFintualPublicSeriePrices(serie, from, to, { fetchImpl });
    asked.set(key, answer);
    return answer;
  };
  const missingEarly = new Map(fintualSeriesMissingEarlyPrices().map((m) => [m.seriesKey, m.fromYmd]));
  let series: FintualPublicSerie[] | null = null;
  for (const inv of payload.investments ?? []) {
    const goal = fintualGoalById(inv.id);
    if (goal && !isDocumentGoal(goal)) continue;
    const first = inv.unit_values[0]?.[0];
    try {
      if (goal) {
        const priced = firstFundUnitDay(goal.seriesKey);
        const early = missingEarly.get(goal.seriesKey) ?? (first != null && (priced == null || priced > first) ? fintualPricesNeededFrom(first) : null);
        if (early != null) lookups.prices.set(inv.id, await official(goal.publicSerie, early, chileCalendarTodayYmd()));
        continue;
      }
      series ??= await fetchFintualPublicSeries(fetchImpl);
      const { lookup, prices } = await proveSerie(inv, series, official);
      lookups.series.set(inv.id, lookup);
      if (prices) lookups.prices.set(inv.id, prices);
    } catch (e) {
      lookups.series.set(inv.id, { failed: e instanceof Error ? e.message : String(e) });
    }
  }
  return lookups;
}

const conditionKey = (investmentId: string): string => `fintual-certificado:${investmentId}`;

function raiseWaiting(inv: { id: string; name: string }, why: string, todo: string): void {
  raiseConditionOnce(
    conditionKey(inv.id),
    "Fintual's certificado was not imported for a goal",
    `Goal ${inv.id} «${inv.name}»: ${why}. Nothing of it was written. ${todo}`
  );
}

/** Why a goal on file is not the serie it was declared on, as the certificado prices it; null when it may be. */
function pricedAsAnotherSerie(goal: FintualGoal, inv: FundInvestment): string | null {
  const off = inv.unit_values.filter(([day, value]) => {
    const stored = publishedFundUnit(goal.seriesKey, day);
    return stored != null && !isPriceOf(stored, value);
  });
  if (off.length >= FINTUAL_SERIE_PROOF_DAYS) return `the valor cuota it prints on ${off.length} days is not that of ${goal.fundName} (public serie ${goal.publicSerie}), which the goal is valued by`;
  return heldSeveral(inv);
}

/** The rows of each investment that carry movements, by its id. */
function rowsByInvestment(payload: FundAccountTransactionsPayload, maxMonth: string): Map<string, CertPlanRow[]> {
  const byId = (id: string) => id;
  const out = new Map<string, CertPlanRow[]>();
  for (const r of certPlanRows(aggregateFintualCertificado(payload.transactions, maxMonth, byId), byId)) out.set(r.goalId, [...(out.get(r.goalId) ?? []), r]);
  return out;
}

/** The goal's account, declared or waiting under the investment's own printed name. */
function accountsOfInvestment(inv: FundInvestment): number[] {
  const goal = fintualGoalById(inv.id);
  if (goal) return (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).all(goal.importKey) as { id: number }[]).map((r) => r.id);
  return fintualGoalsKnownByNameOnly().flatMap((a) => (fintualGoalNameKey(a.name) === fintualGoalNameKey(inv.name) ? [a.id] : []));
}

/**
 * The one investment whose rows every movement of the account is, one to one, or null. The rows the investment's
 * own account covers are taken by it first, and a movement after the certificado's last day proves nothing either way.
 */
function investmentOfAccount(accountId: number, investments: readonly FundInvestment[], rows: ReadonlyMap<string, readonly CertPlanRow[]>): FundInvestment | null {
  const all = loadExistingFlows([accountId]);
  const fits = investments.filter((inv) => {
    const flows = all.filter((f) => f.ymd <= inv.last_day);
    if (!flows.some((f) => f.units != null)) return false;
    const mine = rows.get(inv.id) ?? [];
    const own = accountsOfInvestment(inv).filter((id) => id !== accountId);
    const taken = matchCertRowsToFlows(mine, loadExistingFlows(own), () => own[0] ?? null);
    const free = mine.filter((r) => !taken.has(r));
    const hits = matchCertRowsToFlows(free, flows, () => accountId);
    return [...hits.values()].flat().length === flows.length && [...hits].every(([row, on]) => sameCuotas(cuotasOf(on) ?? row.cuotasNet, row.cuotasNet));
  });
  return fits.length === 1 ? requireAt(fits, 0, "the account's investment") : null;
}

/** Ties the accounts mails created to the investments their movements prove; says what it did. */
function joinAccountsByProof(investments: readonly FundInvestment[], rows: ReadonlyMap<string, readonly CertPlanRow[]>): string[] {
  const lines: string[] = [];
  const printed = (key: string) => investments.filter((i) => fintualGoalNameKey(i.name) === key);
  for (const account of fintualGoalsKnownByNameOnly()) {
    const key = fintualGoalNameKey(account.name);
    const named = printed(key);
    // One investment of that name is the goal; several, or none, and only its movements can say.
    if (named.length === 1) continue;
    const inv = investmentOfAccount(account.id, named.length > 1 ? named : investments, rows);
    if (inv == null) {
      if (named.length > 1) raiseFintualGoalNameAmbiguous(account.name, `Fintual's certificado lists ${named.length} investments named «${account.name}», and an account created from a mail waits under that name.`);
      continue;
    }
    joinFintualNamedGoalAccount(account, inv.id, inv.name);
    lines.push(`«${account.name}» is an earlier name of goal ${inv.id} «${inv.name}»: every movement of it is a row of that investment`);
  }
  return lines;
}

/** The goals this send declared whose ledger the certificado does not close, by investment id, and why. */
class DeclaredGoalsDoNotClose extends Error {
  constructor(readonly why: ReadonlyMap<string, FintualCertWait>) {
    super(`Fintual certificado: ${why.size} declared goal(s) do not close`);
  }
}

/**
 * A goal is declared with its whole ledger or not at all: one declared over part of its movements can hold
 * less than nothing, which no page can value. Those that do not close are taken back and stay as they were.
 */
export function applyFundAccountTransactions(payload: FundAccountTransactionsPayload, lookups: FintualCertificadoLookups): FundAccountTransactionsApplyDetails {
  const refused = new Map<string, FintualCertWait>();
  for (;;) {
    try {
      return db.transaction(() => {
        const applied = applyWithout(refused, payload, lookups);
        settleStateBonuses();
        if (payload.automatic) recordCertificadoSales(payload.transactions);
        settleFundSales();
        return applied;
      })();
    } catch (e) {
      if (!(e instanceof DeclaredGoalsDoNotClose)) throw e;
      forgetRolledBackSavepoint();
      for (const [id, why] of e.why) refused.set(id, why);
    }
  }
}

const TODO: Record<FintualCertWait["what"], string> = {
  differs: "Compare its movements with the certificado (npm run import:fintual-cert -w nw-tracker-ingest) and correct the ones that are wrong.",
  partial: "Ask Fintual for one of the whole period, from the goal's first deposit: the next run imports it.",
  another_serie: "The app cannot follow a goal into another fund or serie, so its value here may be wrong: compare it with what Fintual shows.",
};

function applyWithout(refused: ReadonlyMap<string, FintualCertWait>, payload: FundAccountTransactionsPayload, lookups: FintualCertificadoLookups): FundAccountTransactionsApplyDetails {
  const maxMonth = payload.max_month ?? chileCalendarTodayYmd().slice(0, 7);
  const notes: string[] = [];
  const whyNot = new Map<string, string>();
  const declared = new Set<string>();
  // An investment the app curated before goals were declared from documents is a person's: only reported.
  const otherSerie = new Map<string, string>();
  const investments = payload.automatic ? (payload.investments ?? []).filter((i) => { const g = fintualGoalById(i.id); return g == null || isDocumentGoal(g); }) : [];
  if (investments.length > 0) {
    for (const inv of investments) {
      const goal = fintualGoalById(inv.id);
      const why = goal && pricedAsAnotherSerie(goal, inv);
      if (why != null) otherSerie.set(inv.id, why);
    }
    const declarable = investments.filter((i) => fintualGoalById(i.id) != null || "serie" in (lookups.series.get(i.id) ?? {}));
    notes.push(...joinAccountsByProof(declarable, rowsByInvestment(payload, maxMonth)));
    for (const inv of investments) {
      if (fintualGoalById(inv.id)) continue;
      const doesNotClose = refused.get(inv.id);
      if (doesNotClose != null) {
        whyNot.set(inv.id, doesNotClose.why);
        raiseWaiting(inv, doesNotClose.why, TODO[doesNotClose.what]);
        continue;
      }
      const lookup = lookups.series.get(inv.id);
      if (lookup == null) throw new Error(`Fintual certificado: investment ${inv.id} was not looked up`);
      if ("failed" in lookup) {
        whyNot.set(inv.id, `its serie could not be looked up: ${lookup.failed}`);
        continue;
      }
      if ("unproven" in lookup) {
        whyNot.set(inv.id, lookup.unproven);
        raiseWaiting(inv, lookup.unproven, "Declare it from what Fintual shows: npm run fintual:declare-goal -w nw-tracker-server. The next run then imports it.");
        continue;
      }
      try {
        declareFintualGoalOnSerie(
          {
            goalId: inv.id,
            name: inv.name,
            apvRegime: inv.apv_regime,
            // The certificado does not say which goal is the reserve: the goals read corrects it (`restateFintualGoalFromRead`).
            categorySlug: inv.apv_regime == null ? "fintual_risky_norris" : null,
            listedNames: new Set((payload.investments ?? []).filter((i) => i.id !== inv.id).map((i) => fintualGoalNameKey(i.name))),
          },
          lookup.serie
        );
        nameFintualGoalFromCertificado(inv.id, inv.name);
        declared.add(inv.id);
        notes.push(`goal ${inv.id} «${inv.name}» was declared on ${publicSerieLabel(lookup.serie)}, by the ${inv.unit_values.length} valores cuota the certificado prints`);
      } catch (e) {
        // Thrown before the goal's row is written.
        if (!(e instanceof FintualGoalNamesakeError)) throw e;
        for (const a of e.accounts) raiseFintualGoalNameUnconfirmed(a.name, investments.map((i) => ({ goalId: i.id, name: i.name })));
        whyNot.set(inv.id, e.message);
      }
    }
    for (const [id, official] of lookups.prices) {
      const goal = fintualGoalById(id);
      if (goal && !otherSerie.has(id)) reconcileFundUnitSeriesWithOfficialPrices({ seriesKey: goal.seriesKey, serieId: goal.publicSerie, official, dryRun: false });
    }
  }

  const res = importFintualCertificado(payload.transactions, {
    maxMonth,
    ...(payload.automatic ? { automatic: { otherSerie, closing: new Map((payload.investments ?? []).map((i) => [i.id, { lastDay: i.last_day, units: i.units_balance }])) } } : {}),
  });
  const waiting = new Map<string, FintualCertWait>();
  for (const { importNote, why, what } of res.waiting) {
    const goal = fintualGoalByImportKey(importNote);
    if (!goal) throw new Error(`Fintual certificado: no goal is on file under ${importNote}`);
    waiting.set(goal.goalId, { why, what });
    notes.push(`goal ${goal.goalId} «${goal.name}»: nothing written, ${why}`);
  }
  const open = new Map([...waiting].filter(([id]) => declared.has(id)));
  if (open.size > 0) throw new DeclaredGoalsDoNotClose(open);
  for (const inv of investments) {
    if (whyNot.has(inv.id)) continue;
    const wait = waiting.get(inv.id);
    if (wait == null) resolveAppMessages(conditionKey(inv.id));
    else raiseWaiting(inv, wait.why, TODO[wait.what]);
  }

  const skipped = new Map<string, NonNullable<FundAccountTransactionsApplyDetails["skipped"]>[number]>();
  for (const { investment } of payload.transactions) {
    if (payload.automatic ? fintualGoalById(investment.id) : matchFintualCertificadoInvestment(investment.id, investment.name)) continue;
    const why = whyNot.get(investment.id) ?? "no goal on file has its id, so there is no account for it";
    const entry = skipped.get(investment.id) ?? { investment_id: investment.id, name: investment.name, transactions: 0, why };
    skipped.set(investment.id, { ...entry, transactions: entry.transactions + 1 });
  }
  const refs = (list: readonly { importNote: string; ymd: string; amountClp: number }[]) => list.map((r) => ({ account: r.importNote, date: r.ymd, amount_clp: r.amountClp }));
  return {
    accounts_ensured: res.accountsEnsured,
    matched: res.matched,
    missing: refs(res.missing),
    ...(res.held.length > 0 ? { held: res.held.map((h) => ({ account: h.importNote, date: h.ymd, amount_clp: h.amountClp, on_account_id: h.accountId })) } : {}),
    db_only: res.dbOnly.map((d) => ({ account: d.importNote, date: d.ymd, amount_clp: d.amountClp, kind: d.kind })),
    fund_unit_rows: res.fundUnitRows,
    ...(res.filled.length > 0 ? { filled: refs(res.filled) } : {}),
    ...(res.differs.length > 0 ? { differs: res.differs.map((d) => ({ account: d.importNote, date: d.ymd, amount_clp: d.amountClp, units_on_file: d.onFile, units_stated: d.stated })) } : {}),
    ...(skipped.size > 0 ? { skipped: [...skipped.values()] } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}
