/**
 * The US estate-tax exposure meter (docs/history/us-estate-tax-plan.md, `GET /api/tax/us-estate-exposure`):
 * what a US estate tax would reach if the person died today as a nonresident not a US citizen, and
 * the tax on it (law in `usEstateTaxLaw.ts`). A meter, not a return: no debts, no deductions, no
 * gifts, no treaty (Chile has none with the US for estates).
 *
 * Stocks and options only, plus dollar cash so its treatment is visible:
 * - a stock (or a fund's shares) whose ISIN names the US is US-situs (§2104(a)), unless the SEC's
 *   facts on its issuer say it is a foreign corporation behind a US ISIN (an ADR, New York registry
 *   shares; `issuerSitus.ts`, read monthly by `security.issuers`, or a hand correction); a
 *   money-market fund is shown apart;
 * - another country's ISIN is not US-situs;
 * - a long option's situs is unsettled; a written option is a liability, left out;
 * - dollars in a US bank are not US-situs (§2105(b)(1)); at a broker they may be a sweep into US
 *   shares, so they are shown apart.
 * A held stock without an ISIN on file throws (`UsEstateIsinMissingError`): the registry must say
 * where the issuer is, never the ticker. A held stock with a US ISIN and no SEC facts on its issuer
 * throws too (`UsEstateSecFactsMissingError`): an unsponsored OTC ADR has a US ISIN and files
 * nothing with the SEC, so it must stop here, not count.
 *
 * A US residency period open today means a US domicile is plausible: the meter's rule is not the
 * one that applies, so the payload says so and lists nothing (no ISIN read either).
 */
import type {
  UsEstateExposureClass,
  UsEstateExposureReason,
  UsEstateExposureResponse,
  UsEstateExposureRow,
} from "nw-tracker-contracts/dto";
import { accountProfileOptional } from "./accountProfile.js";
import { accountTodayValue, todayValueInUnit } from "./accountTodayValue.js";
import { accountHoldingQtyAt } from "./accountValue.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { isinCountry } from "./isin.js";
import { issuerSitusOfTicker } from "./issuerSitus.js";
import { requireMarketSymbol } from "./marketSymbols.js";
import { loadAccountPayers, type AccountPayer } from "./taxFacts/payers.js";
import { taxResidencyOn } from "./taxResidency.js";
import {
  US_ESTATE_NRA_FILING_THRESHOLD,
  US_ESTATE_NRA_UNIFIED_CREDIT,
  usEstateNraTax,
} from "./usEstateTaxLaw.js";
import { requireDollarRates } from "./noDataYet.js";

/** The statute's currency: every figure of the meter is in it, whatever the display unit. */
const USD = "usd"; // convention-ok: US estate tax is stated in dollars

/** Held stocks whose registry row has no ISIN: the meter cannot say where their issuer is. */
export class UsEstateIsinMissingError extends Error {
  readonly tickers: readonly string[];
  constructor(tickers: readonly string[]) {
    super(
      `US estate exposure: no ISIN on file for ${tickers.join(", ")}; ` +
        `set each with npm run instrument:set-isin -w nw-tracker-server -- --ticker=<ticker> --isin=<isin> --apply`
    );
    this.tickers = tickers;
  }
}

/** Held stocks with a US ISIN whose issuer the SEC facts do not cover. */
export class UsEstateSecFactsMissingError extends Error {
  readonly tickers: readonly string[];
  constructor(tickers: readonly string[]) {
    super(
      `US estate exposure: no SEC issuer facts for ${tickers.join(", ")}; ` +
        `read them with npm run fetch:sec-issuers -w nw-tracker-ingest -- --force, or set the issuer's situs with ` +
        `npm run instrument:set-situs -w nw-tracker-server -- --ticker=<ticker> --situs=us|foreign --note=<why> --apply`
    );
    this.tickers = tickers;
  }
}

const CLASS_ORDER: Record<UsEstateExposureClass, number> = { counted: 0, ambiguous: 1, excluded: 2 };

/** A held quantity, read as zero below this (float dust from summed movements). */
const HELD_EPS = 1e-9;

type StockClass = { cls: UsEstateExposureClass; reason: UsEstateExposureReason; issuer_country: string | null };

/** A held stock's class; null when its ISIN names the US and the SEC facts do not cover its issuer. */
function stockClass(ticker: string, isin: string, instrumentType: string | null): StockClass | null {
  if (isinCountry(isin) !== "US") return { cls: "excluded", reason: "foreign_issuer", issuer_country: null };
  // Yahoo's quote type for a money-market fund: US shares, but held like a deposit; shown apart.
  if (instrumentType === "MONEYMARKET") return { cls: "ambiguous", reason: "money_market_fund", issuer_country: null };
  const situs = issuerSitusOfTicker(ticker);
  if (situs == null) return null;
  if (situs.situs === "foreign") return { cls: "excluded", reason: "foreign_issuer_us_isin", issuer_country: situs.country };
  // A US ISIN and no foreign fact (a US incorporation, a fund-list ticker, or a record that states
  // no incorporation and files no foreign-issuer report): US stock.
  return { cls: "counted", reason: "us_issuer", issuer_country: null };
}

function cashClass(payers: readonly AccountPayer[]): { cls: UsEstateExposureClass; reason: UsEstateExposureReason } {
  if (payers.some((p) => p.kind === "broker")) return { cls: "ambiguous", reason: "broker_cash" };
  const bank = payers.find((p) => p.kind === "bank");
  if (bank) return bank.country === "US" ? { cls: "excluded", reason: "us_bank_deposit" } : { cls: "excluded", reason: "foreign_bank_deposit" };
  return { cls: "ambiguous", reason: "cash_holder_unknown" };
}

function usdValueToday(accountId: number): number {
  const v = accountTodayValue(accountId);
  if (!v) {
    requireDollarRates();
    throw new Error(`US estate exposure: account ${accountId} holds something but has no value today`);
  }
  const usd = todayValueInUnit(accountId, v, USD);
  if (usd == null) throw new Error(`US estate exposure: account ${accountId} has no dollar rate today`);
  return roundToCurrency(usd, USD);
}

/** The rows: every account holding a stock, an option or dollar cash today (`accountIds` narrows, for tests). */
function exposureRows(today: string, accountIds?: readonly number[]): UsEstateExposureRow[] {
  const accounts = db.prepare(`SELECT id, name FROM accounts ORDER BY name, import_key`).all() as { id: number; name: string }[];
  const only = accountIds ? new Set(accountIds) : null;
  const payers = loadAccountPayers();
  const rows: UsEstateExposureRow[] = [];
  const missing = new Set<string>();
  const noSecFacts = new Set<string>();
  for (const a of accounts) {
    if (only && !only.has(a.id)) continue;
    const profile = accountProfileOptional(a.id);
    if (!profile) continue;
    const h = profile.holding;
    const isCash = h.kind === "currency" && h.code === USD;
    if (h.kind !== "stock" && h.kind !== "option" && !isCash) continue;
    const held = accountHoldingQtyAt(a.id, today);
    if (!held || Math.abs(held.qty) <= HELD_EPS) continue;
    const base = { account_id: a.id, account_name: a.name };
    if (h.kind === "stock") {
      const sym = requireMarketSymbol(h.ticker);
      if (sym.isin == null) {
        missing.add(sym.ticker);
        continue;
      }
      const sc = stockClass(sym.ticker, sym.isin, sym.instrument_type);
      if (sc == null) {
        noSecFacts.add(sym.ticker);
        continue;
      }
      rows.push({
        ...base,
        symbol: sym.display_symbol,
        isin: sym.isin,
        class: sc.cls,
        reason: sc.reason,
        issuer_country: sc.issuer_country,
        value: usdValueToday(a.id),
      });
    } else if (h.kind === "option") {
      const short = held.qty < 0;
      rows.push({
        ...base,
        symbol: h.occSymbol,
        isin: null,
        class: short ? "excluded" : "ambiguous",
        reason: short ? "short_option" : "option_contract",
        issuer_country: null,
        value: usdValueToday(a.id),
      });
    } else {
      const { cls, reason } = cashClass(payers.get(a.id) ?? []);
      rows.push({ ...base, symbol: null, isin: null, class: cls, reason, issuer_country: null, value: usdValueToday(a.id) });
    }
  }
  if (missing.size > 0) throw new UsEstateIsinMissingError([...missing].sort());
  if (noSecFacts.size > 0) throw new UsEstateSecFactsMissingError([...noSecFacts].sort());
  return rows.sort((x, y) => CLASS_ORDER[x.class] - CLASS_ORDER[y.class] || y.value - x.value);
}

export function buildUsEstateExposure(opts?: { accountIds?: readonly number[] }): UsEstateExposureResponse {
  const today = chileCalendarTodayYmd();
  const residency = taxResidencyOn(today);
  const common = {
    as_of_date: today,
    currency: USD,
    filing_threshold: US_ESTATE_NRA_FILING_THRESHOLD,
    unified_credit: US_ESTATE_NRA_UNIFIED_CREDIT,
  } as const;
  const residencyDto = {
    jurisdiction: residency.jurisdiction,
    declared: residency.declared,
    since: residency.period?.fromDate ?? null,
  };
  if (residency.jurisdiction === "us") {
    return { ...common, residency: { mode: "us_domicile", ...residencyDto }, totals: null, rows: [] };
  }
  const rows = exposureRows(today, opts?.accountIds);
  const sumOf = (cls: UsEstateExposureClass) => sumInCurrency(rows.filter((r) => r.class === cls).map((r) => r.value), USD);
  const counted = sumOf("counted");
  const ambiguous = sumOf("ambiguous");
  const withAmbiguous = sumInCurrency([counted, ambiguous], USD);
  const countOf = (cls: UsEstateExposureClass) => rows.filter((r) => r.class === cls).length;
  return {
    ...common,
    residency: { mode: "meter", ...residencyDto },
    totals: {
      counted,
      ambiguous,
      counted_with_ambiguous: withAmbiguous,
      excluded: sumOf("excluded"),
      tax_counted: roundToCurrency(usEstateNraTax(counted), USD),
      tax_with_ambiguous: roundToCurrency(usEstateNraTax(withAmbiguous), USD),
      threshold_share_counted: counted / US_ESTATE_NRA_FILING_THRESHOLD,
      threshold_share_with_ambiguous: withAmbiguous / US_ESTATE_NRA_FILING_THRESHOLD,
      over_threshold_counted: counted > US_ESTATE_NRA_FILING_THRESHOLD,
      over_threshold_with_ambiguous: withAmbiguous > US_ESTATE_NRA_FILING_THRESHOLD,
      counts: { counted: countOf("counted"), ambiguous: countOf("ambiguous"), excluded: countOf("excluded") },
    },
    rows,
  };
}
