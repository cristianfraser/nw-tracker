/**
 * The SII's Declaración Jurada 1929 («operaciones en el exterior», Sección B) from the ledger
 * (docs/dj1929-plan.md phase 2). One asset row (operación 13) per foreign security held during the
 * year — its value on 31 December, its gains and its losses on sales — and one dividend row
 * (operación 10) per security that paid, with the issuer's address and the tax withheld abroad.
 *
 * **Built over the F22 draft, never beside it:** the dividends, the share sales and the year-end
 * observado are the draft's own (`F22Draft.dividends`, `.foreignShares`, `.yearEndObservado`), so
 * the 1929 and the F22 cannot read different facts; {@link assertDj1929AgreesWithF22} still holds
 * the two to each other (a dividend or a sale the rows lost is a bug, thrown).
 *
 * - **Who is in it:** the F22's foreign securities (`foreignEquityAccounts`: a ticker, not a coin,
 *   not an art. 107 instrument), summed per ticker across the accounts holding it, when the
 *   security was held on 31 December, sold during the year or paid a dividend. Coins, dollar cash
 *   and funds are not listed (open questions in the plan).
 * - **Value on 31 December:** units × that day's close (on or before) × the year-end observado.
 *   An open year values today, at the latest observado, like the F22 (`provisional`).
 * - **Gains and losses:** each sale's result under the F22's default frame
 *   (`foreignShares.defaultMode`), positive results summed as gains, negative ones as losses.
 * - **Dividends:** gross and withholding in dollars × the year-end observado, per security, as
 *   `f22/resident.ts` converts them for 1104 / 748. A dividend without its broker detail is
 *   pending on the F22; on a sworn declaration it stops the build.
 * - **Tax id:** the CUSIP a US ISIN carries (`cusipOfIsin`); a non-US ISIN's identifier is open
 *   (plan question 10) and stops the build. Name from the registry, address from
 *   `instrument_issuers` (`npm run instrument:set-issuer -w nw-tracker-server`).
 *
 * Only a resident year has a 1929; a non-resident year has none and a departure year is not built.
 * What the build needs and lacks is collected and returned at once (`status: "blocked"`, `problems`),
 * which the page words with the command that fixes each one.
 */
import { cusipOfIsin } from "nw-tracker-contracts/formats/cusip";
import type { Dj1929CsvRow } from "nw-tracker-contracts/formats/dj1929Csv";
import type {
  Dj1929AssetRow,
  Dj1929DividendRow,
  Dj1929Payload,
  Dj1929ProblemCode,
} from "nw-tracker-contracts/dto/taxReturn";
import { accountHoldingQtyAt } from "../accountValue.js";
import { holdingPriceAt } from "../holdingPrices.js";
import { instrumentIssuers } from "../instrumentIssuers.js";
import { isinCountry } from "../isin.js";
import { marketSymbol } from "../marketSymbols.js";
import { foreignEquityAccounts } from "../f22/foreignShares.js";
import type { F22Draft } from "../f22/types.js";

/** The order the page lists what is missing in: the dividend's own facts, then the registry's. */
const PROBLEM_ORDER: readonly Dj1929ProblemCode[] = [
  "dividend_instrument_missing",
  "dividend_detail_pending",
  "isin_missing",
  "tax_id_unknown",
  "name_missing",
  "issuer_missing",
];

/** A peso figure is compared unrounded: a cent absorbs float noise from summing in another order, never a real difference. */
const AGREE_EPS_CLP = 0.01;

/** One account's position on the valuation day. */
export type Dj1929Holding = { accountId: number; ticker: string; units: number; priceUsd: number; priceDate: string };

/** What the build reads besides the draft: the positions, the registry and the issuers (`loadDj1929Facts`). */
export type Dj1929Facts = {
  valuedOn: string;
  /** Every foreign security account's ticker (upper case), held or not. */
  tickerOfAccount: ReadonlyMap<number, string>;
  holdings: readonly Dj1929Holding[];
  symbols: ReadonlyMap<string, { name: string | null; isin: string | null }>;
  issuers: ReadonlyMap<string, { domicile: string; city: string }>;
};

/** The draft fields the 1929 reads. */
export type Dj1929Draft = Pick<F22Draft, "taxYear" | "incomeYear" | "provisional" | "regime" | "yearEndObservado" | "dividends" | "foreignShares">;

/** Units and close of one account on `ymd`; null when it holds nothing. Throws on a held position with no dollar price. */
function holdingAt(accountId: number, ticker: string, ymd: string, settled: boolean): Dj1929Holding | null {
  const qty = accountHoldingQtyAt(accountId, ymd);
  if (qty == null || qty.holding.kind !== "stock" || Math.abs(qty.qty) < 1e-9) return null;
  const price = holdingPriceAt(qty.holding, ymd, settled ? { settled: true } : undefined);
  if (price == null) throw new Error(`DJ 1929: ${ticker} (account ${accountId}) holds ${qty.qty} on ${ymd} with no price on file`);
  // The F22 reads foreign securities in dollars only; another quote currency is not modelled.
  if (price.currency !== "usd") { // convention-ok: the F22's foreign securities are dollar-quoted by its rule
    throw new Error(`DJ 1929: ${ticker} is quoted in ${price.currency}, the 1929 reads dollar securities only`);
  }
  return { accountId, ticker, units: qty.qty, priceUsd: price.price, priceDate: price.as_of };
}

/** The positions, registry facts and issuers of the draft's year, from the database. */
export function loadDj1929Facts(draft: Dj1929Draft, todayYmd: string): Dj1929Facts {
  const valuedOn = draft.provisional ? todayYmd : `${draft.incomeYear}-12-31`;
  const accounts = foreignEquityAccounts();
  const holdings: Dj1929Holding[] = [];
  for (const a of accounts) {
    const h = holdingAt(a.accountId, a.ticker.toUpperCase(), valuedOn, !draft.provisional);
    if (h) holdings.push(h);
  }
  const tickers = new Set(accounts.map((a) => a.ticker.toUpperCase()));
  for (const d of draft.dividends) if (d.instrumentTicker != null) tickers.add(d.instrumentTicker.toUpperCase());
  const symbols = new Map<string, { name: string | null; isin: string | null }>();
  for (const t of tickers) {
    const sym = marketSymbol(t);
    symbols.set(t, { name: sym?.name ?? null, isin: sym?.isin ?? null });
  }
  return {
    valuedOn,
    tickerOfAccount: new Map(accounts.map((a) => [a.accountId, a.ticker.toUpperCase()])),
    holdings,
    symbols,
    issuers: instrumentIssuers([...tickers]),
  };
}

type TickerAcc = {
  ticker: string;
  accountIds: Set<number>;
  units: number;
  valueUsd: number;
  priceUsd: number | null;
  priceDate: string | null;
  gainsClp: number;
  lossesClp: number;
  grossUsd: number;
  withholdingUsd: number;
  paid: boolean;
  sold: boolean;
};

function requireFact<V>(m: ReadonlyMap<string, V>, ticker: string): V {
  const v = m.get(ticker);
  if (v === undefined) throw new Error(`DJ 1929: no registry facts for ${ticker}`);
  return v;
}

/** The 1929 of the draft's year, read from the database. */
export function buildDj1929(draft: Dj1929Draft, todayYmd: string): Dj1929Payload {
  return assembleDj1929(draft, draft.regime === "resident" ? loadDj1929Facts(draft, todayYmd) : null);
}

/** The 1929 from the draft and its facts (null for a year that has none to read). Pure. */
export function assembleDj1929(draft: Dj1929Draft, facts: Dj1929Facts | null): Dj1929Payload {
  const base = {
    tax_year: draft.taxYear,
    income_year: draft.incomeYear,
    provisional: draft.provisional,
    year_end_observado: draft.yearEndObservado,
  };
  if (draft.regime === "nonresident") return { ...base, status: "not_required", reason: "nonresident", problems: [], valued_on: null, rows: [], totals: null };
  if (draft.regime === "split") return { ...base, status: "not_built", reason: "departure_year", problems: [], valued_on: null, rows: [], totals: null };
  if (facts == null) throw new Error(`DJ 1929 AT${draft.taxYear}: a resident year needs its facts`);

  const valuedOn = facts.valuedOn;
  const rate = draft.yearEndObservado;
  const tickerOfAccount = facts.tickerOfAccount;
  const acc = new Map<string, TickerAcc>();
  const entry = (ticker: string): TickerAcc => {
    let e = acc.get(ticker);
    if (!e) {
      e = { ticker, accountIds: new Set(), units: 0, valueUsd: 0, priceUsd: null, priceDate: null, gainsClp: 0, lossesClp: 0, grossUsd: 0, withholdingUsd: 0, paid: false, sold: false };
      acc.set(ticker, e);
    }
    return e;
  };

  for (const h of facts.holdings) {
    const e = entry(h.ticker);
    e.accountIds.add(h.accountId);
    e.units += h.units;
    e.valueUsd += h.units * h.priceUsd;
    e.priceUsd = h.priceUsd;
    e.priceDate = h.priceDate;
  }

  const mode = draft.foreignShares.defaultMode;
  for (const d of draft.foreignShares.disposals) {
    const ticker = tickerOfAccount.get(d.accountId);
    if (ticker == null) throw new Error(`DJ 1929: sale ${d.movementId} of account ${d.accountId} is not a foreign security account`);
    const e = entry(ticker);
    e.accountIds.add(d.accountId);
    e.sold = true;
    const r = d.resultClp[mode];
    if (r >= 0) e.gainsClp += r;
    else e.lossesClp += -r;
  }

  const problems = new Map<Dj1929ProblemCode, Set<string>>();
  const problem = (code: Dj1929ProblemCode, ticker: string) => problems.set(code, (problems.get(code) ?? new Set()).add(ticker));

  for (const d of draft.dividends) {
    if (d.instrumentTicker == null) {
      problem("dividend_instrument_missing", `#${d.movementId}`);
      continue;
    }
    const e = entry(d.instrumentTicker.toUpperCase());
    e.paid = true;
    if (d.grossUsd == null || d.withholdingUsd == null) {
      problem("dividend_detail_pending", e.ticker);
      continue;
    }
    e.grossUsd += d.grossUsd;
    e.withholdingUsd += d.withholdingUsd;
  }

  const entries = [...acc.values()].sort((a, b) => a.ticker.localeCompare(b.ticker));
  const issuers = facts.issuers;
  const facts13 = new Map<string, { name: string; taxId: string; country: string }>();
  for (const e of entries) {
    const sym = facts.symbols.get(e.ticker);
    if (sym?.name == null || sym.name.trim() === "") problem("name_missing", e.ticker);
    if (sym?.isin == null) {
      problem("isin_missing", e.ticker);
      continue;
    }
    if (isinCountry(sym.isin) !== "US") {
      problem("tax_id_unknown", e.ticker);
      continue;
    }
    if (e.paid && !issuers.has(e.ticker)) problem("issuer_missing", e.ticker);
    if (sym.name != null) facts13.set(e.ticker, { name: sym.name.trim(), taxId: cusipOfIsin(sym.isin), country: "US" });
  }
  if (problems.size > 0) {
    const list = PROBLEM_ORDER.filter((code) => problems.has(code)).map((code) => ({ code, tickers: [...(problems.get(code) ?? [])].sort() }));
    return { ...base, status: "blocked", reason: null, problems: list, valued_on: valuedOn, rows: [], totals: null };
  }

  assertDj1929AgreesWithF22(draft, entries, rate);

  const rows: (Dj1929AssetRow | Dj1929DividendRow)[] = [];
  for (const e of entries) {
    const f = requireFact(facts13, e.ticker);
    rows.push({
      operation: 13,
      ticker: e.ticker,
      name: f.name,
      tax_id: f.taxId,
      country: f.country,
      account_ids: [...e.accountIds].sort((a, b) => a - b),
      units: e.units,
      price_usd: e.priceUsd,
      price_date: e.priceDate,
      value_usd: e.valueUsd,
      value_dec31_clp: Math.round(e.valueUsd * rate),
      gains_clp: Math.round(e.gainsClp),
      losses_clp: Math.round(e.lossesClp),
    });
  }
  for (const e of entries) {
    if (!e.paid) continue;
    const f = requireFact(facts13, e.ticker);
    const issuer = requireFact(issuers, e.ticker);
    rows.push({
      operation: 10,
      ticker: e.ticker,
      name: f.name,
      tax_id: f.taxId,
      country: f.country,
      domicile: issuer.domicile,
      city: issuer.city,
      gross_usd: e.grossUsd,
      withholding_usd: e.withholdingUsd,
      dividends_clp: Math.round(e.grossUsd * rate),
      tax_paid_clp: Math.round(e.withholdingUsd * rate),
    });
  }
  const assets = rows.filter((r): r is Dj1929AssetRow => r.operation === 13);
  const dividends = rows.filter((r): r is Dj1929DividendRow => r.operation === 10);
  const sum = <R>(xs: readonly R[], f: (r: R) => number) => xs.reduce((s, r) => s + f(r), 0);
  return {
    ...base,
    status: "built",
    reason: null,
    problems: [],
    valued_on: valuedOn,
    rows,
    totals: {
      value_dec31_clp: sum(assets, (r) => r.value_dec31_clp),
      gains_clp: sum(assets, (r) => r.gains_clp),
      losses_clp: sum(assets, (r) => r.losses_clp),
      dividends_clp: sum(dividends, (r) => r.dividends_clp),
      tax_paid_clp: sum(dividends, (r) => r.tax_paid_clp),
    },
  };
}

/**
 * The rows hold what the F22 declares, before rounding: Σ gains − Σ losses = the foreign share
 * sales under the default frame, Σ gross and Σ withholding = the detailed dividends × the observado
 * (`f22/resident.ts`'s 1104 / 748 parts). Both read the draft's own facts, so a difference is a bug.
 */
function assertDj1929AgreesWithF22(draft: Dj1929Draft, entries: readonly TickerAcc[], rate: number): void {
  const sales = entries.reduce((s, e) => s + e.gainsClp - e.lossesClp, 0);
  const f22Sales = draft.foreignShares.totalClp[draft.foreignShares.defaultMode];
  const detailed = draft.dividends.filter((d) => d.grossUsd != null && d.withholdingUsd != null);
  const f22Gross = detailed.reduce((s, d) => s + d.grossUsd!, 0) * rate;
  const f22Tax = detailed.reduce((s, d) => s + d.withholdingUsd!, 0) * rate;
  const gross = entries.reduce((s, e) => s + e.grossUsd, 0) * rate;
  const tax = entries.reduce((s, e) => s + e.withholdingUsd, 0) * rate;
  const off: string[] = [];
  if (Math.abs(sales - f22Sales) > AGREE_EPS_CLP) off.push(`sales ${sales} vs F22 ${f22Sales}`);
  if (Math.abs(gross - f22Gross) > AGREE_EPS_CLP) off.push(`dividends ${gross} vs F22 ${f22Gross}`);
  if (Math.abs(tax - f22Tax) > AGREE_EPS_CLP) off.push(`withholding ${tax} vs F22 ${f22Tax}`);
  if (off.length > 0) throw new Error(`DJ 1929 AT${draft.taxYear} disagrees with the F22: ${off.join("; ")}`);
}

/** The payload's rows in the SII importer's shape (`formatDj1929Csv`). */
export function dj1929CsvRows(payload: Dj1929Payload): Dj1929CsvRow[] {
  return payload.rows.map((r) =>
    r.operation === 13
      ? { operation: 13, name: r.name, taxId: r.tax_id, country: r.country, valueDec31Clp: r.value_dec31_clp, gainsClp: r.gains_clp, lossesClp: r.losses_clp }
      : { operation: 10, name: r.name, taxId: r.tax_id, country: r.country, domicile: r.domicile, city: r.city, dividendsClp: r.dividends_clp, taxPaidClp: r.tax_paid_clp }
  );
}
