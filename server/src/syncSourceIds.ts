/**
 * The global sync's sources by id (a leaf: the config, the status rows and the schedule all
 * name them without importing what each source does). What a source does — its stale rule,
 * schedule and runner — is its row in `globalSyncSources.ts`.
 */
/**
 * The markets whose end-of-day closes the global sync reads one source each, `stocks_<market>`, by
 * one rule (`equityEodMarketSyncDue`, `fetchStocksMarketSync`): due the market's `eod_due_local`
 * lag after the session's close, carried over until every ticker of the market has the bar. The
 * NYSE keeps a source of its own (a close is settled only by Yahoo's own daily bar) and crypto its
 * UTC day. A new exchange is a `markets` row, its entry here (the step label of the sync log) and
 * its label in i18n (`importSync.sync.sources.stocks_<market>`).
 */
export const MARKET_EOD_SOURCES = [
  { source: "stocks_santiago", market: "santiago", label: "Santiago stocks" },
  { source: "stocks_london", market: "london", label: "London stocks" },
  { source: "stocks_seoul", market: "seoul", label: "Seoul stocks" },
  { source: "stocks_tokyo", market: "tokyo", label: "Tokyo stocks" },
  { source: "stocks_hong_kong", market: "hong_kong", label: "Hong Kong stocks" },
] as const;

export type MarketEodSource = (typeof MARKET_EOD_SOURCES)[number]["source"];

/** The per-market EOD source of a market, or null (NYSE, crypto, a market with no source). */
export function marketEodSourceOf(market: string): MarketEodSource | null {
  return MARKET_EOD_SOURCES.find((m) => m.market === market)?.source ?? null;
}

export const GLOBAL_SYNC_SOURCES = [
  "afp_uno",
  "afc_cic",
  "fintual",
  "fintual_official_serie",
  "fintual_rn_composition",
  "cmf_rn_portfolio",
  "sbif_usd",
  "sbif_eur",
  "sbif_uf",
  "sbif_utm",
  "sbif_ipc",
  "sbif_ipc_food",
  "sii_uf",
  "sii_utm",
  "sii_ipc",
  "sii_observado",
  "stocks_nyse",
  ...MARKET_EOD_SOURCES.map((m) => m.source),
  "yahoo_fx_usd",
  "fx_pairs",
  "crypto_eod",
] as const;

export type GlobalSyncSource = (typeof GLOBAL_SYNC_SOURCES)[number];

export function isGlobalSyncSource(value: string): value is GlobalSyncSource {
  return (GLOBAL_SYNC_SOURCES as readonly string[]).includes(value);
}

/**
 * Sources the hosted demo never runs: they read the author's own Fintual goals, or only serve
 * the Risky Norris proxy of funds the demo does not hold. The demo syncs only the public market
 * sources its holdings need (stocks, crypto, USD/CLP, Banco Central, AFP UNO — from UNO's own API,
 * `afpUnoOfficialSource`; its AFC holds cuotas of a synthetic series of its own, not `afc_cic`, so that source reads «Not configured» too).
 * Read through the deployment profile (`config.ts`).
 */
export const DEMO_SYNC_DISABLED_SOURCES: ReadonlySet<GlobalSyncSource> = new Set([
  "fintual",
  "fintual_official_serie",
  "fintual_rn_composition",
  "cmf_rn_portfolio",
]);
