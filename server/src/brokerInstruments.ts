/**
 * What each broker calls the lines it holds (`broker_instruments`, migration 361), from its
 * positions read (`broker.positions`). Broker-neutral: Fintual's feeder sends it today, any broker's
 * can. Three uses, in order:
 *
 *  1. `registerBrokerPositionSymbols` (before the transaction): a symbol the instrument registry has
 *     never seen is registered from the price provider, so a first buy of it can create its account.
 *  2. `applyBrokerPositions`: the broker's symbol and name are kept, the name following the latest read.
 *  3. `brokerSymbolForFundName`: a notification that names only the company («… acciones de
 *     Anthropic PBC») resolves to the symbol the broker printed beside that same name.
 *
 * A dividend mail prints the pair too (`broker_dividend_names`), and is kept apart from the reads: one symbol may
 * have several names there, one name several symbols, and a read never overwrites it nor hides it.
 *
 * The name is compared as the broker prints it (case and spacing aside) — the broker's own
 * statement, never a fuzzy match: a share booked against the wrong holding is not recoverable.
 */
import type { BrokerNotification, BrokerPositionsApplyDetails, BrokerPositionsPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { marketSymbol, registerInstrument } from "./marketSymbols.js";
import { describeForImport } from "./priceProviders/importLookups.js";
import { requireAt } from "./requireAt.js";

export type BrokerSlugWithPositions = BrokerPositionsPayload["broker"];

export type BrokerPositionRegistration = {
  registered: string[];
  unregistered: { symbol: string; error: string }[];
};

/** The comparison key of a broker's name for a line: trimmed, single spaces, lower case. */
export function brokerInstrumentNameKey(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** «BRK.B» and «BRK-B» are one share class: brokers and Yahoo spell it differently. */
export const symbolKey = (symbol: string): string => symbol.trim().toUpperCase().replaceAll(".", "-");

/**
 * Registers every position symbol the instrument registry lacks (Yahoo states its market and
 * currency). Runs before the receiver's transaction because it asks the network; on a dry run it
 * only lists what it would register. A symbol the provider cannot describe is reported, not thrown:
 * the read is still stored, and a buy of that symbol stays for a person (`not registered`).
 */
export async function registerBrokerPositionSymbols(
  payload: BrokerPositionsPayload,
  opts: { dryRun: boolean }
): Promise<BrokerPositionRegistration> {
  const out: BrokerPositionRegistration = { registered: [], unregistered: [] };
  for (const p of payload.positions) {
    if (marketSymbol(p.symbol) != null) continue;
    if (opts.dryRun) {
      out.registered.push(p.symbol);
      continue;
    }
    try {
      registerInstrument(p.symbol, await describeForImport(p.symbol), "yahoo");
      out.registered.push(p.symbol);
    } catch (err) {
      out.unregistered.push({ symbol: p.symbol, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** Keeps the broker's symbol → name pairs of one positions read. */
export function applyBrokerPositions(
  payload: BrokerPositionsPayload,
  registration: BrokerPositionRegistration
): BrokerPositionsApplyDetails {
  const existing = new Set(
    (db.prepare(`SELECT symbol FROM broker_instruments WHERE broker = ?`).all(payload.broker) as { symbol: string }[]).map(
      (r) => r.symbol
    )
  );
  const upsert = db.prepare(
    `INSERT INTO broker_instruments (broker, symbol, name, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (broker, symbol) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`
  );
  const newSymbols: string[] = [];
  for (const p of payload.positions) {
    if (!existing.has(p.symbol)) newSymbols.push(p.symbol);
    upsert.run(payload.broker, p.symbol, p.name.trim(), payload.read_at, payload.read_at);
  }
  return {
    broker: payload.broker,
    positions: payload.positions.length,
    new_symbols: newSymbols,
    registered: registration.registered,
    unregistered: registration.unregistered,
  };
}

/**
 * Every symbol `broker` prints beside `fundName`: the lines of its positions reads with that name;
 * with none, the assets of its catalog (`broker_catalog_assets`, `brokerCatalog.ts`: a line the
 * account does not hold).
 */
export function brokerSymbolsForFundName(broker: BrokerSlugWithPositions, fundName: string): string[] {
  const key = brokerInstrumentNameKey(fundName);
  const held = (db.prepare(`SELECT symbol, name FROM broker_instruments WHERE broker = ?`).all(broker) as {
    symbol: string;
    name: string;
  }[]).filter((r) => brokerInstrumentNameKey(r.name) === key);
  if (held.length > 0) return held.map((r) => r.symbol);
  const listed = db
    .prepare(`SELECT symbol FROM broker_catalog_assets WHERE broker = ? AND name_key = ?`)
    .all(broker, key) as { symbol: string }[];
  return listed.map((r) => r.symbol);
}

/**
 * The one symbol of {@link brokerSymbolsForFundName}. Null with none, or with two sharing the name (a
 * share class, a unit and its warrant): a person decides.
 */
export function brokerSymbolForFundName(broker: BrokerSlugWithPositions, fundName: string): string | null {
  const symbols = brokerSymbolsForFundName(broker, fundName);
  return symbols.length === 1 ? requireAt(symbols, 0, "the broker's symbol") : null;
}

/** The name and ticker each dividend mail of a batch prints together. */
function dividendNamesIn(batch: readonly BrokerNotification[]): { name_key: string; symbol: string }[] {
  return batch.flatMap((n) => (n.kind === "dividend" && n.ticker != null && n.fund_name != null ? [{ name_key: brokerInstrumentNameKey(n.fund_name), symbol: n.ticker }] : []));
}

/** Keeps the pairs a batch's dividend mails print. A set: neither their order nor reading them again changes it. */
export function recordDividendNames(broker: BrokerSlugWithPositions, batch: readonly BrokerNotification[]): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO broker_dividend_names (broker, name_key, symbol) VALUES (?, ?, ?)`);
  for (const { name_key, symbol } of dividendNamesIn(batch)) insert.run(broker, name_key, symbol);
}

/** Every symbol the broker's dividend mails print beside a name: those on file and, before they are kept, those of `batch`. */
export function dividendSymbolsForFundName(broker: BrokerSlugWithPositions, fundName: string, batch: readonly BrokerNotification[] = []): string[] {
  const key = brokerInstrumentNameKey(fundName);
  const onFile = db.prepare(`SELECT symbol FROM broker_dividend_names WHERE broker = ? AND name_key = ? ORDER BY symbol`).all(broker, key) as { symbol: string }[];
  return [...new Set([...onFile, ...dividendNamesIn(batch).filter((d) => d.name_key === key)].map((d) => d.symbol))];
}

/** Remembers that a trade of a name was booked with nothing but the dividend mails to say its ticker. */
export function recordBookedByDividendsAlone(broker: BrokerSlugWithPositions, fundName: string): void {
  db.prepare(`UPDATE broker_dividend_names SET booked_alone = 1 WHERE broker = ? AND name_key = ?`).run(broker, brokerInstrumentNameKey(fundName));
}

/** Whether a name's trades rest on the dividend mails that print it beside `symbol` alone. */
export function bookedByDividendsAlone(broker: BrokerSlugWithPositions, fundName: string, symbol: string): boolean {
  const rows = db.prepare(`SELECT symbol FROM broker_dividend_names WHERE broker = ? AND name_key = ? AND booked_alone = 1`).all(broker, brokerInstrumentNameKey(fundName)) as { symbol: string }[];
  return rows.some((r) => symbolKey(r.symbol) === symbolKey(symbol));
}

/**
 * Where a broker's first buy of a new stock files its account: Brokerage › Acciones, whatever the
 * broker (the user's choice, 2026-11-19). Moving it elsewhere is a panel edit. Null when the bucket
 * does not exist (a database without the seeded tree): the buy then stays for a person.
 */
export const NEW_STOCK_BUCKET_SLUG = "brokerage_acciones";

export function newStockBucketSlug(): string | null {
  const row = db.prepare(`SELECT slug FROM portfolio_groups WHERE slug = ?`).get(NEW_STOCK_BUCKET_SLUG) as
    | { slug: string }
    | undefined;
  return row?.slug ?? null;
}
