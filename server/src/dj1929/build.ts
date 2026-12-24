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
 * - **Interest** (operación 11, plan question 3): the F22's foreign interest lines (1104: a broker's
 *   swept dollars, a foreign bank), one row per payer behind the accounts (`interestPayerKey`),
 *   the dollars summed then × the year-end observado; name, tax id and country from
 *   `dj1929_interest_payers` (`npm run dj1929:set-interest-payer -w nw-tracker-server`, or a
 *   broker's own file); no address (the SII asks none for this operation), no tax paid (none is
 *   withheld from a non-US person's portfolio interest).
 * - **Tax id:** the CUSIP a US ISIN carries (`dj1929TaxIdOfIsin`), as the brokers print it; a non-US
 *   security's is its ISIN (plan question 10), country the ISIN's. Name from the registry, address from
 *   `instrument_issuers` (`npm run instrument:set-issuer -w nw-tracker-server`).
 *
 * Only a resident year has a 1929; a non-resident year has none and a departure year is not built.
 * What the build needs and lacks is collected and returned at once (`status: "blocked"`, `problems`),
 * which the page words with the command that fixes each one.
 */
import { requireRateSeriesSynced } from "../seriesNotSynced.js";
import { dj1929TaxIdOfIsin } from "nw-tracker-contracts/formats/cusip";
import type { Dj1929CsvRow } from "nw-tracker-contracts/formats/dj1929Csv";
import type {
  Dj1929AssetRow,
  Dj1929BrokerComparison,
  Dj1929DividendRow,
  Dj1929InterestRow,
  Dj1929Payload,
  Dj1929ProblemCode,
} from "nw-tracker-contracts/dto/taxReturn";
import { accountHoldingQtyAt } from "../accountValue.js";
import { db } from "../db.js";
import { equityBrokerHoldings } from "../equityBrokerHoldings.js";
import { loadAccountPayers } from "../taxFacts/payers.js";
import { compareDj1929Broker, type Dj1929BrokerAppInterest, type Dj1929BrokerAppRow, type Dj1929Rate, type Dj1929StoredFile } from "./brokerCompare.js";
import { holdingPriceAt } from "../holdingPrices.js";
import { instrumentIssuers } from "../instrumentIssuers.js";
import { brokerOfInterestPayerKey, dj1929InterestPayers } from "../dj1929InterestPayers.js";
import { marketSymbol } from "../marketSymbols.js";
import { foreignEquityAccounts } from "../f22/foreignShares.js";
import type { F22Draft } from "../f22/types.js";

/** The order the page lists what is missing in: the dividend's own facts, then the registry's. */
const PROBLEM_ORDER: readonly Dj1929ProblemCode[] = [
  "dividend_instrument_missing",
  "dividend_detail_pending",
  "isin_missing",
  "name_missing",
  "issuer_missing",
  "interest_payer_missing",
];

/** A peso figure is compared unrounded: a cent absorbs float noise from summing in another order, never a real difference. */
const AGREE_EPS_CLP = 0.01;

/** One account's position on the valuation day. */
export type Dj1929Holding = { accountId: number; ticker: string; units: number; priceUsd: number; priceDate: string };

/** What the comparison with the brokers' own files reads (a closed year with a stored file only). */
export type Dj1929CompareFacts = {
  /** The F22's year-end observado with its date. */
  yearEndRate: Dj1929Rate;
  /** The stored observados from mid-December to mid-January: the bases a broker may have used. */
  rates: readonly Dj1929Rate[];
  /** Each security's as-traded dollar closes on the last days of the year. */
  closes: ReadonlyMap<string, readonly { date: string; priceUsd: number }[]>;
  /** Each holding's units per broker (the cash leg of its trades, `equityBrokerHoldings`; null: no cash leg). */
  holdingsByBroker: readonly { ticker: string; broker: string | null; units: number; priceDate: string }[];
  /** The broker of each sale and dividend movement (its cash leg's `broker_cash` role; null: none). */
  brokerOfMovement: ReadonlyMap<number, string | null>;
};

/** What the build reads besides the draft: the positions, the registry and the issuers (`loadDj1929Facts`). */
export type Dj1929Facts = {
  valuedOn: string;
  /** Every foreign security account's ticker (upper case), held or not. */
  tickerOfAccount: ReadonlyMap<number, string>;
  holdings: readonly Dj1929Holding[];
  symbols: ReadonlyMap<string, { name: string | null; isin: string | null }>;
  issuers: ReadonlyMap<string, { domicile: string; city: string }>;
  /** The interest payers on file, by payer key (`dj1929_interest_payers`). */
  interestPayers: ReadonlyMap<string, { name: string; taxId: string | null; country: string }>;
  /** The brokers' files stored for the año tributario. */
  brokerFiles: readonly Dj1929StoredFile[];
  /** The comparison's basis inputs: null for an open year or a year with no broker file stored. */
  compare: Dj1929CompareFacts | null;
};

/** The draft fields the 1929 reads. */
export type Dj1929Draft = Pick<
  F22Draft,
  "taxYear" | "incomeYear" | "provisional" | "regime" | "yearEndObservado" | "yearEndObservadoSubstitution" | "dividends" | "foreignShares" | "foreignInterest"
>;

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

/** Each account's broker: its first `broker_cash` payer. */
function brokerOfAccountMap(): Map<number, string> {
  const out = new Map<number, string>();
  for (const [id, payers] of loadAccountPayers()) {
    const b = payers.find((p) => p.kind === "broker");
    if (b?.kind === "broker") out.set(id, b.broker);
  }
  return out;
}

const stmtEndpoints = db.prepare(`SELECT from_account_id, to_account_id FROM movements WHERE id = ?`);

/** A movement's broker: the one endpoint that is a broker's cash; none → null, two → throw. */
function brokerOfMovementId(id: number, brokerOf: ReadonlyMap<number, string>): string | null {
  const r = stmtEndpoints.get(id) as { from_account_id: number | null; to_account_id: number | null } | undefined;
  if (!r) throw new Error(`DJ 1929: movement ${id} not found`);
  const found = [r.from_account_id, r.to_account_id].flatMap((a) => (a != null && brokerOf.has(a) ? [brokerOf.get(a)!] : []));
  if (found.length > 1) throw new Error(`DJ 1929: movement ${id} has a broker's cash on both sides`);
  return found[0] ?? null;
}

const stmtRates = db.prepare(`SELECT date, clp_per_usd AS clp FROM fx_daily_bcentral WHERE date BETWEEN ? AND ? ORDER BY date`);
const stmtRateOnOrBefore = db.prepare(`SELECT date, clp_per_usd AS clp FROM fx_daily_bcentral WHERE date <= ? ORDER BY date DESC LIMIT 1`);
const stmtFiles = db.prepare(
  `SELECT f.id, f.broker, f.file_name, f.received_at FROM broker_dj1929_files f WHERE f.tax_year = ? ORDER BY f.broker`
);
const stmtFileRows = db.prepare(
  `SELECT operation, name, tax_id, country, domicile, city, value_dec31_minor, gains_minor, losses_minor, dividends_minor, tax_paid_minor, interest_minor
   FROM broker_dj1929_rows WHERE file_id = ? ORDER BY ordinal`
);

type FileRowDb = {
  operation: number;
  name: string;
  tax_id: string | null;
  country: string;
  domicile: string | null;
  city: string | null;
  value_dec31_minor: number | null;
  gains_minor: number | null;
  losses_minor: number | null;
  dividends_minor: number | null;
  tax_paid_minor: number | null;
  interest_minor: number | null;
};

const need = (v: number | string | null, what: string): number | string => {
  if (v == null) throw new Error(`DJ 1929 broker file row: ${what} missing`);
  return v;
};

/** The brokers' files stored for the año tributario, back in the importer's row shape (pesos have no minor digits). */
function loadStoredBrokerFiles(taxYear: number): Dj1929StoredFile[] {
  const files = stmtFiles.all(taxYear) as { id: number; broker: string; file_name: string; received_at: string }[];
  return files.map((f) => ({
    broker: f.broker,
    fileName: f.file_name,
    receivedAt: f.received_at,
    rows: (stmtFileRows.all(f.id) as FileRowDb[]).map((r): Dj1929CsvRow => {
      if (r.operation === 11) {
        return { operation: 11, name: r.name, taxId: r.tax_id, country: r.country, domicile: r.domicile, city: r.city, interestClp: Number(need(r.interest_minor, "interest")), taxPaidClp: r.tax_paid_minor };
      }
      const taxId = String(need(r.tax_id, "tax id"));
      if (r.operation === 13) {
        return { operation: 13, name: r.name, taxId, country: r.country, valueDec31Clp: Number(need(r.value_dec31_minor, "value")), gainsClp: Number(need(r.gains_minor, "gains")), lossesClp: Number(need(r.losses_minor, "losses")) };
      }
      if (r.operation === 10) {
        return { operation: 10, name: r.name, taxId, country: r.country, domicile: String(need(r.domicile, "domicile")), city: String(need(r.city, "city")), dividendsClp: Number(need(r.dividends_minor, "dividends")), taxPaidClp: Number(need(r.tax_paid_minor, "tax paid")) };
      }
      throw new Error(`DJ 1929 broker file ${f.file_name}: stored row of operation ${r.operation}`);
    }),
  }));
}

/** The closes of `ticker`'s account on each of the year's last days (as-traded, settled), one per close day. */
function yearEndCloses(accountId: number, incomeYear: number): { date: string; priceUsd: number }[] {
  const out = new Map<string, number>();
  for (let day = 20; day <= 31; day++) {
    const ymd = `${incomeYear}-12-${String(day)}`;
    const qty = accountHoldingQtyAt(accountId, ymd);
    if (qty == null || qty.holding.kind !== "stock") continue;
    const price = holdingPriceAt(qty.holding, ymd, { settled: true });
    if (price == null || price.currency !== "usd") continue; // convention-ok: the F22's foreign securities are dollar-quoted by its rule
    out.set(price.as_of, price.price);
  }
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, priceUsd]) => ({ date, priceUsd }));
}

/** The positions, registry facts and issuers of the draft's year, from the database. */
export function loadDj1929Facts(draft: Dj1929Draft, todayYmd: string, opts: { compare?: boolean } = {}): Dj1929Facts {
  const valuedOn = draft.provisional ? todayYmd : `${draft.incomeYear}-12-31`;
  const accounts = foreignEquityAccounts();
  const holdings: Dj1929Holding[] = [];
  for (const a of accounts) {
    const h = holdingAt(a.accountId, a.ticker.toUpperCase(), valuedOn, !draft.provisional);
    if (h) holdings.push(h);
  }
  const brokerFiles = loadStoredBrokerFiles(draft.taxYear);
  let compare: Dj1929CompareFacts | null = null;
  // The per-broker split is read only for a comparison: the app's own rows never depend on it.
  if ((brokerFiles.length > 0 || opts.compare === true) && !draft.provisional) {
    const brokerOf = brokerOfAccountMap();
    const holdingsByBroker: { ticker: string; broker: string | null; units: number; priceDate: string }[] = [];
    for (const h of holdings) {
      const groups = equityBrokerHoldings(h.accountId, valuedOn, null);
      const sum = groups.reduce((s, g) => s + g.units, 0);
      if (Math.abs(sum - h.units) > 1e-9) throw new Error(`DJ 1929: account ${h.accountId}'s broker groups hold ${sum} units, the account ${h.units}`);
      for (const g of groups) {
        holdingsByBroker.push({ ticker: h.ticker, broker: g.cash_account_id == null ? null : (brokerOf.get(g.cash_account_id) ?? null), units: g.units, priceDate: h.priceDate });
      }
    }
    const brokerOfMovement = new Map<number, string | null>();
    for (const d of draft.foreignShares.disposals) brokerOfMovement.set(d.movementId, brokerOfMovementId(d.movementId, brokerOf));
    for (const d of draft.dividends) brokerOfMovement.set(d.movementId, brokerOfMovementId(d.movementId, brokerOf));
    const yearEnd = stmtRateOnOrBefore.get(valuedOn) as Dj1929Rate | undefined;
    if (!yearEnd) {
      requireRateSeriesSynced("observado_usd");
      throw new Error(`DJ 1929: no dólar observado on or before ${valuedOn}`);
    }
    if (yearEnd.clp !== draft.yearEndObservado) throw new Error(`DJ 1929: the observado of ${yearEnd.date} is not the F22's year-end rate`);
    const closes = new Map<string, { date: string; priceUsd: number }[]>();
    for (const a of accounts) {
      const t = a.ticker.toUpperCase();
      if (!closes.has(t)) closes.set(t, yearEndCloses(a.accountId, draft.incomeYear));
    }
    compare = {
      yearEndRate: yearEnd,
      rates: stmtRates.all(`${draft.incomeYear}-12-15`, `${draft.incomeYear + 1}-01-15`) as Dj1929Rate[],
      closes,
      holdingsByBroker,
      brokerOfMovement,
    };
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
    interestPayers: dj1929InterestPayers(new Set(draft.foreignInterest.lines.map((l) => l.payerKey))),
    brokerFiles,
    compare,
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
    year_end_observado_substitution: draft.yearEndObservadoSubstitution,
  };
  if (draft.regime === "nonresident") return { ...base, status: "not_required", reason: "nonresident", problems: [], valued_on: null, rows: [], totals: null, brokers: [] };
  if (draft.regime === "split") return { ...base, status: "not_built", reason: "departure_year", problems: [], valued_on: null, rows: [], totals: null, brokers: [] };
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

  const interestByPayer = new Map<string, { accountIds: Set<number>; usd: number }>();
  for (const l of draft.foreignInterest.lines) {
    let p = interestByPayer.get(l.payerKey);
    if (!p) interestByPayer.set(l.payerKey, (p = { accountIds: new Set(), usd: 0 }));
    p.accountIds.add(l.accountId);
    p.usd += l.usd;
  }
  for (const key of interestByPayer.keys()) if (!facts.interestPayers.has(key)) problem("interest_payer_missing", key);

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
    if (e.paid && !issuers.has(e.ticker)) problem("issuer_missing", e.ticker);
    if (sym.name != null) facts13.set(e.ticker, { name: sym.name.trim(), ...dj1929TaxIdOfIsin(sym.isin) });
  }
  if (problems.size > 0) {
    const list = PROBLEM_ORDER.filter((code) => problems.has(code)).map((code) => ({ code, tickers: [...(problems.get(code) ?? [])].sort() }));
    return { ...base, status: "blocked", reason: null, problems: list, valued_on: valuedOn, rows: [], totals: null, brokers: notCompared(facts) };
  }

  assertDj1929AgreesWithF22(draft, entries, interestByPayer, rate);

  const rows: (Dj1929AssetRow | Dj1929DividendRow | Dj1929InterestRow)[] = [];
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
  for (const [key, p] of [...interestByPayer.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const payer = requireFact(facts.interestPayers, key);
    rows.push({
      operation: 11,
      payer_key: key,
      name: payer.name,
      tax_id: payer.taxId,
      country: payer.country,
      account_ids: [...p.accountIds].sort((a, b) => a - b),
      interest_usd: p.usd,
      interest_clp: Math.round(p.usd * rate),
    });
  }
  const assets = rows.filter((r): r is Dj1929AssetRow => r.operation === 13);
  const dividends = rows.filter((r): r is Dj1929DividendRow => r.operation === 10);
  const interest = rows.filter((r): r is Dj1929InterestRow => r.operation === 11);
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
      interest_clp: sum(interest, (r) => r.interest_clp),
    },
    brokers: compareWithBrokers(draft, facts, facts13),
  };
}

function notCompared(facts: Dj1929Facts): Dj1929BrokerComparison[] {
  return facts.brokerFiles.map((f) => ({
    broker: f.broker,
    file_name: f.fileName,
    received_at: f.receivedAt,
    status: "not_compared",
    rate: null,
    price_date: null,
    rows: [],
  }));
}

/** Each stored broker file against the app's rows at that broker (`brokerCompare.ts`). */
function compareWithBrokers(
  draft: Dj1929Draft,
  facts: Dj1929Facts,
  facts13: ReadonlyMap<string, { name: string; taxId: string }>
): Dj1929BrokerComparison[] {
  const compare = facts.compare;
  if (compare == null) return notCompared(facts);
  const byBroker = appRowsByBroker(draft, facts, compare, facts13);
  const interest = appInterestByBroker(draft, facts);
  const priceDates = [...new Set([...compare.closes.values()].flatMap((cs) => cs.map((c) => c.date)))].sort();
  return facts.brokerFiles.map((file) =>
    compareDj1929Broker({
      file,
      app: byBroker.get(file.broker) ?? [],
      appInterest: interest.get(file.broker) ?? null,
      appRate: compare.yearEndRate,
      rates: compare.rates,
      priceDates,
    })
  );
}

/**
 * The app's interest at each broker (payer `broker:<slug>`): its payer fact and every credit in
 * dollars. A bank's interest is no broker's and is never compared.
 */
function appInterestByBroker(draft: Dj1929Draft, facts: Dj1929Facts): Map<string, Dj1929BrokerAppInterest> {
  const out = new Map<string, Dj1929BrokerAppInterest & { creditsUsd: number[] }>();
  for (const l of draft.foreignInterest.lines) {
    const broker = brokerOfInterestPayerKey(l.payerKey);
    if (broker == null) continue;
    let a = out.get(broker);
    if (!a) {
      const payer = requireFact(facts.interestPayers, l.payerKey);
      out.set(broker, (a = { name: payer.name, taxId: payer.taxId, country: payer.country, creditsUsd: [] }));
    }
    a.creditsUsd.push(l.usd);
  }
  return out;
}

/** The app's Sección B split per broker (null: what no broker's cash traded), in the comparer's dollars. */
function appRowsByBroker(
  draft: Dj1929Draft,
  facts: Dj1929Facts,
  compare: Dj1929CompareFacts,
  facts13: ReadonlyMap<string, { name: string; taxId: string }>
): Map<string | null, Dj1929BrokerAppRow[]> {
  type Acc = { units: number; priceDate: string | null; gainsClp: number; lossesClp: number; dividends: { grossUsd: number; withholdingUsd: number }[] };
  const byBroker = new Map<string | null, Map<string, Acc>>();
  const acc = (broker: string | null, ticker: string): Acc => {
    let m = byBroker.get(broker);
    if (!m) byBroker.set(broker, (m = new Map()));
    let a = m.get(ticker);
    if (!a) m.set(ticker, (a = { units: 0, priceDate: null, gainsClp: 0, lossesClp: 0, dividends: [] }));
    return a;
  };
  const brokerOf = (movementId: number): string | null => {
    if (!compare.brokerOfMovement.has(movementId)) throw new Error(`DJ 1929: no broker read for movement ${movementId}`);
    return compare.brokerOfMovement.get(movementId) ?? null;
  };
  for (const h of compare.holdingsByBroker) {
    const a = acc(h.broker, h.ticker);
    a.units += h.units;
    a.priceDate = h.priceDate;
  }
  const mode = draft.foreignShares.defaultMode;
  for (const d of draft.foreignShares.disposals) {
    const ticker = facts.tickerOfAccount.get(d.accountId);
    if (ticker == null) throw new Error(`DJ 1929: sale ${d.movementId} of account ${d.accountId} is not a foreign security account`);
    const a = acc(brokerOf(d.movementId), ticker);
    const r = d.resultClp[mode];
    if (r >= 0) a.gainsClp += r;
    else a.lossesClp += -r;
  }
  for (const d of draft.dividends) {
    if (d.instrumentTicker == null || d.grossUsd == null || d.withholdingUsd == null) throw new Error(`DJ 1929: dividend ${d.movementId} reached the comparison without its detail`);
    acc(brokerOf(d.movementId), d.instrumentTicker.toUpperCase()).dividends.push({ grossUsd: d.grossUsd, withholdingUsd: d.withholdingUsd });
  }
  const out = new Map<string | null, Dj1929BrokerAppRow[]>();
  for (const [broker, m] of byBroker) {
    out.set(
      broker,
      [...m.entries()].map(([ticker, a]) => {
        const f = requireFact(facts13, ticker);
        return { ticker, name: f.name, taxId: f.taxId, units: a.units, priceDate: a.units === 0 ? null : a.priceDate, closes: compare.closes.get(ticker) ?? [], gainsClp: a.gainsClp, lossesClp: a.lossesClp, dividends: a.dividends };
      })
    );
  }
  return out;
}

/**
 * The app's own rows at each broker for a closed resident year it builds, in the comparer's dollars,
 * with the F22's year-end rate: what a broker's file is held to. Null for a year with no built rows
 * (blocked, open, not required, departure). The demo generator writes its broker's file from it.
 */
export function dj1929AppRowsByBroker(
  draft: Dj1929Draft,
  todayYmd: string
): { yearEndRate: Dj1929Rate; rows: Map<string | null, Dj1929BrokerAppRow[]>; interest: Map<string, Dj1929BrokerAppInterest> } | null {
  if (draft.regime !== "resident" || draft.provisional) return null;
  const facts = loadDj1929Facts(draft, todayYmd, { compare: true });
  const payload = assembleDj1929(draft, facts);
  if (payload.status !== "built" || payload.rows.length === 0 || facts.compare == null) return null;
  const facts13 = new Map(
    payload.rows.flatMap((r) => (r.operation === 11 ? [] : [[r.ticker.toUpperCase(), { name: r.name, taxId: r.tax_id }] as const]))
  );
  return {
    yearEndRate: facts.compare.yearEndRate,
    rows: appRowsByBroker(draft, facts, facts.compare, facts13),
    interest: appInterestByBroker(draft, facts),
  };
}

/**
 * The rows hold what the F22 declares, before rounding: Σ gains − Σ losses = the foreign share
 * sales under the default frame, Σ gross and Σ withholding = the detailed dividends × the observado
 * (`f22/resident.ts`'s 1104 / 748 parts), Σ interest = the foreign interest (1104's interest part). Both read the draft's own facts, so a difference is a bug.
 */
function assertDj1929AgreesWithF22(
  draft: Dj1929Draft,
  entries: readonly TickerAcc[],
  interestByPayer: ReadonlyMap<string, { usd: number }>,
  rate: number
): void {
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
  const interest = [...interestByPayer.values()].reduce((s, p) => s + p.usd, 0) * rate;
  const f22Interest = draft.foreignInterest.usd * rate;
  if (Math.abs(interest - f22Interest) > AGREE_EPS_CLP) off.push(`interest ${interest} vs F22 ${f22Interest}`);
  if (off.length > 0) throw new Error(`DJ 1929 AT${draft.taxYear} disagrees with the F22: ${off.join("; ")}`);
}

/** The payload's rows in the SII importer's shape (`formatDj1929Csv`). */
export function dj1929CsvRows(payload: Dj1929Payload): Dj1929CsvRow[] {
  return payload.rows.map((r): Dj1929CsvRow => {
    if (r.operation === 13) return { operation: 13, name: r.name, taxId: r.tax_id, country: r.country, valueDec31Clp: r.value_dec31_clp, gainsClp: r.gains_clp, lossesClp: r.losses_clp };
    if (r.operation === 10) return { operation: 10, name: r.name, taxId: r.tax_id, country: r.country, domicile: r.domicile, city: r.city, dividendsClp: r.dividends_clp, taxPaidClp: r.tax_paid_clp };
    // No address (the SII asks none for operación 11) and no tax paid (none withheld).
    return { operation: 11, name: r.name, taxId: r.tax_id, country: r.country, domicile: null, city: null, interestClp: r.interest_clp, taxPaidClp: null };
  });
}
