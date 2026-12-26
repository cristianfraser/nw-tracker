/**
 * Every asset a broker offers (`broker_catalog_assets`, migrations 465 and 467), from its catalog read
 * (`broker.catalog`). Kept so a notification naming a line the account does not hold — one already
 * sold, or a buy whose positions read failed — still resolves to the symbol the broker itself uses
 * (`brokerSymbolForFundName` in `brokerInstruments.ts`, after the positions read's own names).
 *
 * A read upserts every listed asset (the name follows the latest read) and keeps the rows it does
 * not list: a name the broker once gave a symbol is still evidence of that symbol.
 */
import type { BrokerCatalogApplyDetails, BrokerCatalogPayload, BrokerNotificationsPayload } from "nw-tracker-contracts";
import { fundNamesTheLookupsSettle } from "./brokerFundNames.js";
import { brokerInstrumentNameKey } from "./brokerInstruments.js";
import { brokerNotificationIsBookable } from "./brokerNotifications.js";
import { db } from "./db.js";
import { pairedDividendTicker, tickerFromFundName } from "./fintualEmailImport.js";
import { marketSymbol, registerInstrument } from "./marketSymbols.js";
import { describeSymbol } from "./priceProviders/index.js";

type CatalogRow = { symbol: string; name: string };

export function applyBrokerCatalog(payload: BrokerCatalogPayload): BrokerCatalogApplyDetails {
  const stored = new Map(
    (db.prepare(`SELECT symbol, name FROM broker_catalog_assets WHERE broker = ?`).all(payload.broker) as CatalogRow[]).map(
      (r) => [r.symbol, r.name] as const
    )
  );
  const upsert = db.prepare(
    `INSERT INTO broker_catalog_assets (broker, symbol, name, name_key, broker_asset_id, buyable, asset_type, market, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (broker, symbol) DO UPDATE SET
       name = excluded.name, name_key = excluded.name_key, broker_asset_id = excluded.broker_asset_id,
       buyable = excluded.buyable, asset_type = excluded.asset_type, market = excluded.market, last_seen_at = excluded.last_seen_at`
  );
  let newSymbols = 0;
  let renamed = 0;
  for (const a of payload.assets) {
    const name = a.name.trim();
    const before = stored.get(a.symbol);
    if (before === undefined) newSymbols += 1;
    else if (before !== name) renamed += 1;
    upsert.run(
      payload.broker,
      a.symbol,
      name,
      brokerInstrumentNameKey(name),
      a.broker_id,
      a.buyable ? 1 : 0,
      a.asset_type ?? null,
      a.market ?? null,
      payload.read_at,
      payload.read_at
    );
  }
  const listed = new Set(payload.assets.map((a) => a.symbol));
  const notListed = [...stored.keys()].filter((s) => !listed.has(s)).length;
  return { broker: payload.broker, assets: payload.assets.length, new_symbols: newSymbols, renamed, not_listed: notListed };
}

/**
 * Before a `broker.notifications` apply: registers, from Yahoo, the symbol a buy states (Racional
 * prints it) or the one a Fintual buy's fund name resolves to, when the instrument registry lacks
 * it, so a first buy of a line the account never held (resolved from the catalog, not from a
 * positions read, whose `prepare` registers its own) books on its own. Nothing is written on a dry run. A symbol Yahoo cannot describe stays
 * unregistered: the planner then reports the buy as «not registered», for a person.
 *
 * Only a buy, a sale or a dividend the planner could book registers anything, and only a listing quoted in the currency
 * the mail paid in: a bare Bolsa symbol may be another company's in New York, and the registry row
 * outlives the send.
 */
export async function registerNotifiedFundSymbols(
  payload: BrokerNotificationsPayload,
  opts: { dryRun: boolean; describe?: typeof describeSymbol }
): Promise<{ registered: string[]; unregistered: { symbol: string; error: string }[] }> {
  const out: { registered: string[]; unregistered: { symbol: string; error: string }[] } = { registered: [], unregistered: [] };
  /** Symbol → the currency its buy was paid in. */
  const wanted = new Map<string, string>();
  /** Names this payload's own lookups settle: stored by the apply, registered here. */
  const settling = payload.broker === "fintual" ? fundNamesTheLookupsSettle(payload, (n) => pairedDividendTicker(n, payload.notifications) != null) : new Map<string, string>();
  const displayedAs = db.prepare(`SELECT 1 FROM market_symbols WHERE display_symbol = ? LIMIT 1`);
  for (const n of payload.notifications) {
    // A sale, and a dividend Fintual books from its mail, create their position too (`positionOpeningHoldings.ts`).
    const createsPosition = n.kind === "buy" || n.kind === "sell" || (n.kind === "dividend" && payload.broker === "fintual");
    if (!createsPosition || n.currency == null || !brokerNotificationIsBookable(n)) continue;
    // The symbol the mail states itself (Racional's «Invertiste en … (TICKER)»), else the one Fintual's fund name resolves to.
    const symbol = n.ticker != null ? n.ticker.trim().toUpperCase() : payload.broker === "fintual" && n.fund_name != null ? (tickerFromFundName(n.fund_name) ?? settling.get(brokerInstrumentNameKey(n.fund_name)) ?? null) : null;
    // A symbol the registry already shows under another provider symbol (a Bolsa line, «X» for `X.SN`) is that instrument.
    if (symbol != null && marketSymbol(symbol) == null && !displayedAs.get(symbol)) wanted.set(symbol, n.currency);
  }
  for (const [symbol, paidIn] of wanted) {
    if (opts.dryRun) {
      out.registered.push(symbol);
      continue;
    }
    try {
      const facts = await (opts.describe ?? describeSymbol)(symbol, "yahoo");
      if (facts.quote_currency !== paidIn) {
        throw new Error(`Yahoo's ${symbol} is quoted in ${facts.quote_currency ?? "no currency"} and the mail paid in ${paidIn}: another listing`);
      }
      registerInstrument(symbol, facts, "yahoo");
      out.registered.push(symbol);
    } catch (err) {
      out.unregistered.push({ symbol, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
