/**
 * `GET /api/broker-catalogs/issuers`: every asset each broker's latest catalog read lists
 * (`broker_catalog_assets`, `brokerCatalog.ts`), grouped by its issuer's country of incorporation
 * and US estate-tax situs, by the same rules as the meter (`issuerSitus.ts`: a correction, the
 * fund list, the SEC's incorporation and forms). A listing on the Bolsa de Santiago is Chilean. A
 * warrant, unit or right the SEC lists no ticker for takes its base symbol's facts (`ABCDW` →
 * `ABCD`, `ABC-WS` → `ABC`), named as `via_symbol`. Built per request from four small tables, never
 * cached: nothing on it is a figure of the portfolio.
 */
import { BROKER_CATALOG_BROKERS, secSymbolKey, type BrokerCatalogBroker } from "nw-tracker-contracts";
import type {
  BrokerCatalogIssuersResponse,
  CatalogBuyableFilter,
  CatalogIssuerAsset,
  CatalogIssuerBasis,
  CatalogIssuerCount,
  CatalogIssuerGroup,
  CatalogIssuerSitus,
  CatalogMarketFilter,
} from "nw-tracker-contracts/dto";
import { db } from "./db.js";
import { issuerFactsOfRow, situsOfIssuerFacts, type IssuerSitusVerdict } from "./issuerSitus.js";

type AssetRow = {
  broker: BrokerCatalogBroker;
  symbol: string;
  name: string;
  buyable: number;
  asset_type: string | null;
  market: string | null;
};

type Verdict = { situs: CatalogIssuerSitus; basis: CatalogIssuerBasis | null; country: string | null; via_symbol: string | null };

const SITUS_ORDER: readonly CatalogIssuerSitus[] = ["us", "foreign", "unknown", "no_facts"];

/** Symbols a warrant, unit or right may hang from, nearest first. */
function baseSymbols(key: string): string[] {
  const out: string[] = [];
  const dash = key.indexOf("-");
  if (dash > 0) out.push(key.slice(0, dash));
  if (key.endsWith("WS") && key.length > 3) out.push(key.slice(0, -2));
  if (key.length === 5 && /[WRU]$/.test(key)) out.push(key.slice(0, 4));
  return out;
}

/** A closure over the SEC tables and the corrections, read once. */
function situsReader(): (symbol: string) => Verdict {
  const overrides = new Map(
    (db.prepare(`SELECT ticker, situs, country, note FROM issuer_situs_overrides`).all() as Array<{
      ticker: string;
      situs: "us" | "foreign";
      country: string | null;
      note: string;
    }>).map((r) => [r.ticker, r])
  );
  const tickers = new Map(
    (db.prepare(`SELECT symbol, cik, fund FROM sec_tickers`).all() as Array<{ symbol: string; cik: number; fund: number }>).map((r) => [r.symbol, r])
  );
  const issuers = new Map(
    (db
      .prepare(`SELECT cik, name, incorporation_code, incorporation_description, business_location, foreign_forms FROM sec_issuers`)
      .all() as Array<{
      cik: number;
      name: string;
      incorporation_code: string | null;
      incorporation_description: string | null;
      business_location: string | null;
      foreign_forms: number;
    }>).map((r) => [r.cik, r])
  );
  const own = (key: string): IssuerSitusVerdict | null => {
    const o = overrides.get(key);
    if (o) return { situs: o.situs, basis: "override", country: o.country, source_name: o.note };
    const t = tickers.get(key);
    if (!t) return null;
    if (t.fund === 1) return { situs: "us", basis: "fund_list", country: "United States", source_name: null };
    const issuer = issuers.get(t.cik);
    return issuer ? situsOfIssuerFacts(issuerFactsOfRow(issuer)) : null;
  };
  return (symbol) => {
    const key = secSymbolKey(symbol);
    const direct = own(key);
    if (direct) return { situs: direct.situs, basis: direct.basis, country: direct.country, via_symbol: null };
    for (const base of baseSymbols(key)) {
      const v = own(base);
      if (v) return { situs: v.situs, basis: v.basis, country: v.country, via_symbol: base };
    }
    return { situs: "no_facts", basis: null, country: null, via_symbol: null };
  };
}

function zeroCounts(): Map<BrokerCatalogBroker, number> {
  return new Map(BROKER_CATALOG_BROKERS.map((b) => [b, 0]));
}

function countsOf(m: Map<BrokerCatalogBroker, number>): CatalogIssuerCount[] {
  return BROKER_CATALOG_BROKERS.map((broker) => ({ broker, assets: m.get(broker) ?? 0 }));
}

export function buildBrokerCatalogIssuers(filters: { market: CatalogMarketFilter; buyable: CatalogBuyableFilter }): BrokerCatalogIssuersResponse {
  const latest = db.prepare(`SELECT broker, MAX(last_seen_at) AS read_at, COUNT(*) AS n FROM broker_catalog_assets GROUP BY broker`).all() as Array<{
    broker: BrokerCatalogBroker;
    read_at: string;
    n: number;
  }>;
  // Only what each broker's latest read listed: older rows are kept as name evidence, not offers.
  const rows = db
    .prepare(
      `SELECT a.broker, a.symbol, a.name, a.buyable, a.asset_type, a.market
         FROM broker_catalog_assets a
         JOIN (SELECT broker, MAX(last_seen_at) AS read_at FROM broker_catalog_assets GROUP BY broker) l
           ON l.broker = a.broker AND a.last_seen_at = l.read_at
        ORDER BY a.symbol`
    )
    .all() as AssetRow[];
  const listedPerBroker = new Map<BrokerCatalogBroker, number>();
  for (const r of rows) listedPerBroker.set(r.broker, (listedPerBroker.get(r.broker) ?? 0) + 1);

  const situsOf = situsReader();
  type Acc = { country: string | null; situs: CatalogIssuerSitus; counts: Map<BrokerCatalogBroker, number>; assets: Map<string, CatalogIssuerAsset> };
  const groups = new Map<string, Acc>();
  const totals = new Map<CatalogIssuerSitus, Map<BrokerCatalogBroker, number>>(SITUS_ORDER.map((s) => [s, zeroCounts()]));
  for (const r of rows) {
    if (filters.buyable === "buyable" && r.buyable !== 1) continue;
    // Fintual's catalog states no market: every asset it sells trades in the US.
    const market = r.market ?? "US";
    if (filters.market !== "all" && market !== filters.market) continue;
    const v: Verdict =
      market === "CL" ? { situs: "foreign", basis: "chile_listing", country: "Chile", via_symbol: null } : situsOf(r.symbol);
    const key = `${v.situs}|${v.country ?? ""}`;
    let g = groups.get(key);
    if (!g) {
      g = { country: v.country, situs: v.situs, counts: zeroCounts(), assets: new Map() };
      groups.set(key, g);
    }
    g.counts.set(r.broker, (g.counts.get(r.broker) ?? 0) + 1);
    const t = totals.get(v.situs);
    if (t) t.set(r.broker, (t.get(r.broker) ?? 0) + 1);
    const seen = g.assets.get(r.symbol);
    if (seen) {
      seen.brokers = BROKER_CATALOG_BROKERS.filter((b) => b === r.broker || seen.brokers.includes(b));
      seen.asset_type ??= r.asset_type;
    } else {
      g.assets.set(r.symbol, {
        symbol: r.symbol,
        name: r.name,
        brokers: [r.broker],
        asset_type: r.asset_type,
        market,
        basis: v.basis,
        via_symbol: v.via_symbol,
      });
    }
  }

  const out: CatalogIssuerGroup[] = [...groups.values()].map((g) => ({
    country: g.country,
    situs: g.situs,
    counts: countsOf(g.counts),
    total: g.assets.size,
    assets: g.situs === "us" ? [] : [...g.assets.values()],
  }));
  out.sort((a, b) => SITUS_ORDER.indexOf(a.situs) - SITUS_ORDER.indexOf(b.situs) || b.total - a.total || (a.country ?? "").localeCompare(b.country ?? ""));
  const secRead = db.prepare(`SELECT MAX(read_at) AS read_at FROM sec_issuers`).get() as { read_at: string | null };
  return {
    market: filters.market,
    buyable: filters.buyable,
    reads: BROKER_CATALOG_BROKERS.map((broker) => {
      const l = latest.find((x) => x.broker === broker);
      return { broker, read_at: l?.read_at ?? null, assets: listedPerBroker.get(broker) ?? 0 };
    }),
    sec_read_at: secRead.read_at,
    situs_totals: SITUS_ORDER.map((situs) => {
      const m = totals.get(situs) ?? zeroCounts();
      // Distinct assets: one both brokers sell counts once (each group's total already does).
      return { situs, counts: countsOf(m), total: out.filter((g) => g.situs === situs).reduce((a, g) => a + g.total, 0) };
    }),
    groups: out,
  };
}
