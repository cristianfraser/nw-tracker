import type { BrokerCatalogBroker } from "../kinds/brokerCatalog.js";

/**
 * `GET /api/broker-catalogs/issuers` (`brokerCatalogIssuers.ts`): what each broker sells, by its
 * issuer's country and US estate-tax situs (the SEC's facts, `issuerSitus.ts`). Built on the
 * server; the page picks groups and never re-counts.
 */

/** An asset's situs on the page: the meter's three, plus no SEC facts on file. */
export type CatalogIssuerSitus = "us" | "foreign" | "unknown" | "no_facts";

/** Why an asset sits where it does: the meter's bases, or a listing on the Bolsa de Santiago. */
export type CatalogIssuerBasis =
  | "override"
  | "fund_list"
  | "us_incorporation"
  | "foreign_incorporation"
  | "foreign_private_issuer"
  | "no_incorporation_on_file"
  | "chile_listing";

export type CatalogMarketFilter = "all" | "US" | "CL";
export type CatalogBuyableFilter = "all" | "buyable";

export type CatalogIssuerAsset = {
  symbol: string;
  name: string;
  /** The brokers whose latest read lists it, in `BROKER_CATALOG_BROKERS` order. */
  brokers: BrokerCatalogBroker[];
  asset_type: string | null;
  market: string | null;
  basis: CatalogIssuerBasis | null;
  /** The listed symbol whose SEC facts decided a warrant's, unit's or right's (its base); null when its own did. */
  via_symbol: string | null;
};

export type CatalogIssuerCount = { broker: BrokerCatalogBroker; assets: number };

export type CatalogIssuerGroup = {
  /** The country of incorporation as EDGAR names it; null for no stated country. */
  country: string | null;
  situs: CatalogIssuerSitus;
  /** Assets per broker in this group, every broker listed (0 included). */
  counts: CatalogIssuerCount[];
  total: number;
  /** The group's assets by symbol; empty for the US group, which is listed by count only (most of the catalog). */
  assets: CatalogIssuerAsset[];
};

export type CatalogIssuerSitusTotal = { situs: CatalogIssuerSitus; counts: CatalogIssuerCount[]; total: number };

export type BrokerCatalogIssuersResponse = {
  market: CatalogMarketFilter;
  buyable: CatalogBuyableFilter;
  /** Each broker's latest read: when, and how many assets it listed (before the filters). */
  reads: Array<{ broker: BrokerCatalogBroker; read_at: string | null; assets: number }>;
  /** When the SEC facts were last read; null before the first read. */
  sec_read_at: string | null;
  situs_totals: CatalogIssuerSitusTotal[];
  /** Groups by situs (us, foreign, unknown, no facts), then by total, largest first. */
  groups: CatalogIssuerGroup[];
};
