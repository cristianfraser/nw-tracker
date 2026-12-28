/**
 * The accounts a Racional document needs and an install built from nothing lacks, created from what the
 * document states: the position of a ticker (`racionalNewPositionBucket`, `createRacionalPosition`, used by
 * the mails and by the movement list) and the caja of a managed portfolio.
 *
 * A managed portfolio's fund is bought and sold in pesos by the portfolio, never by a «compra» of its own:
 * the purchase mail names it with its pesos, and once it is sold only the movement list does. So the list
 * creates the position too, on the instrument the registry holds under the symbol Racional prints and the
 * currency the row was paid in. A symbol nothing resolves leaves its row for a person (`held`).
 */
import type { BrokerMovement, BrokerMovementsPayload } from "nw-tracker-contracts";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { racionalEquityAccountId } from "./brokerAdapter.js";
import { AccountNotFoundError, accountWithRoleOptional } from "./accountRoles.js";
import { newStockBucketSlug } from "./brokerInstruments.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { isHomeCurrency } from "./displayUnits.js";
import { registerInstrument } from "./marketSymbols.js";
import { describeForImport, type ImportLookup } from "./priceProviders/importLookups.js";
import { ProviderNotAskedError } from "./priceProviders/index.js";
import { yahooSantiagoSymbol } from "./priceProviders/yahooSymbol.js";

const CAJA_CATEGORY = "caja_portafolio_racional";
const CAJA_IMPORT_KEY = `import:panel|kind=clp|key=${CAJA_CATEGORY}`;
const CAJA_NAME = "Caja portafolio Racional";

/** Every portfolio caja on file: one made by hand under `brokerage_cash`, and the one created here. */
function portfolioCajaIds(): number[] {
  return (
    db
      .prepare(
        `SELECT a.id FROM accounts a
         JOIN asset_groups g ON g.id = a.asset_group_id
         WHERE g.slug GLOB 'brokerage_cash__caja_*' OR a.import_key = ?`
      )
      .all(CAJA_IMPORT_KEY) as { id: number }[]
  ).map((r) => r.id);
}

/**
 * The caja of the managed portfolio, where Racional charges its commissions. Exactly one such
 * account, else null (never guess which caja to charge).
 */
export function portfolioCajaClpAccountId(): number | null {
  const ids = portfolioCajaIds();
  return ids.length === 1 ? ids[0]! : null;
}

/** Creates the caja a document states when none is on file, empty, beside the stocks (a caja is filed in Brokerage). */
export function ensurePortfolioCaja(): { name: string; import_key: string; account_id: number } | null {
  if (portfolioCajaIds().length > 0) return null;
  const bucket = newStockBucketSlug();
  if (bucket == null) return null;
  const made = createPanelAccount({
    account: { account_type: "clp_cash", name: CAJA_NAME, bucket_slug: bucket, category_slug: CAJA_CATEGORY, exclude_from_group_totals: false },
  });
  return { name: CAJA_NAME, import_key: CAJA_IMPORT_KEY, account_id: made.account_id };
}

/** The buckets the equity accounts bought through Racional's dollars live in. */
function racionalPositionBuckets(racionalUsdId: number): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT pg.slug AS slug
       FROM movements m
       JOIN accounts a ON a.id = m.to_account_id
       JOIN portfolio_groups pg ON pg.id = a.primary_portfolio_group_id
       WHERE m.from_account_id = ? AND m.units_delta IS NOT NULL`
    )
    .all(racionalUsdId) as { slug: string }[];
  return rows.map((r) => r.slug);
}

function racionalHoldsNoPosition(racionalUsdId: number): boolean {
  return db.prepare(`SELECT 1 FROM movements WHERE from_account_id = ? AND units_delta IS NOT NULL LIMIT 1`).get(racionalUsdId) === undefined;
}

/**
 * Where a new Racional position is filed: Brokerage › Acciones for the first one, else the one bucket its
 * siblings live in. Null with several (never guess placement).
 */
export function racionalNewPositionBucket(racionalUsdId: number | null): string | null {
  if (racionalUsdId == null || racionalHoldsNoPosition(racionalUsdId)) return newStockBucketSlug();
  const buckets = racionalPositionBuckets(racionalUsdId);
  return buckets.length === 1 ? buckets[0]! : null;
}

/** `createPanelAccount` refusing what it was asked for, as opposed to a fault of the app. */
function isCreatorRefusal(e: unknown): e is Error & { status: number } {
  return e instanceof Error && "status" in e && typeof e.status === "number" && e.status >= 400 && e.status < 500;
}

/** The position of a registered `ticker`: the account that holds it, or a new one in `bucketSlug`. */
export function ensureRacionalPosition(ticker: string, name: string, bucketSlug: string): { account_id: number; created: boolean } {
  const holders = accountsWithEquityTicker(ticker);
  if (holders.length > 1) throw new Error(`ticker ${ticker} became ambiguous during apply`);
  if (holders.length === 1) return { account_id: holders[0]!, created: false };
  const made = createPanelAccount({
    account: { account_type: "equity", name, bucket_slug: bucketSlug, ticker, exclude_from_group_totals: false },
  });
  return { account_id: made.account_id, created: true };
}

/** A listed movement of an instrument (a trade, a dividend): its symbol; null for cash or a row that names none. */
function listedSymbol(m: BrokerMovement): string | null {
  return (m.kind === "buy" || m.kind === "sell" || m.kind === "dividend") && m.ticker != null ? m.ticker.trim().toUpperCase() : null;
}

function noAccountHolds(symbol: string): boolean {
  try {
    racionalEquityAccountId(symbol);
    return false;
  } catch (e) {
    if (e instanceof AccountNotFoundError) return true;
    return false; // several accounts: the plan holds the row and says so
  }
}

/** The registered instruments Racional may print as `symbol`, quoted in the currency the movement was paid in. */
function registeredAs(symbol: string, currency: string): string[] {
  return (
    db.prepare(`SELECT ticker FROM market_symbols WHERE (ticker = ? OR display_symbol = ?) AND quote_currency = ? ORDER BY ticker`).all(symbol, symbol, currency) as {
      ticker: string;
    }[]
  ).map((r) => r.ticker);
}

export type ListedInstrumentRegistration = { registered: string[]; unregistered: { symbol: string; currency: string; error: string; not_asked?: true }[] };

/**
 * Before a Racional read is applied (it asks the network): registers the instrument of each listed movement
 * no account holds and the registry does not know. Racional prints a Chilean instrument by its bare Bolsa
 * symbol, which may be another company's in New York, so the row's own currency says which listing is asked
 * for, and the answer counts only when it is quoted in it and shows that symbol. Nothing is written on a dry
 * run. One the provider cannot describe is reported, not thrown: its row is held.
 */
export async function registerListedInstruments(
  payload: BrokerMovementsPayload,
  opts: { dryRun: boolean; describe?: ImportLookup }
): Promise<ListedInstrumentRegistration> {
  const out: ListedInstrumentRegistration = { registered: [], unregistered: [] };
  if (payload.broker !== "racional") return out;
  const wanted = new Map<string, { symbol: string; currency: string }>();
  for (const m of payload.movements) {
    const symbol = listedSymbol(m);
    if (symbol == null || !noAccountHolds(symbol) || registeredAs(symbol, m.currency).length > 0) continue;
    wanted.set(`${symbol}|${m.currency}`, { symbol, currency: m.currency });
  }
  for (const { symbol, currency } of wanted.values()) {
    const ticker = isHomeCurrency(currency) ? yahooSantiagoSymbol(symbol) : symbol;
    if (opts.dryRun) {
      out.registered.push(ticker);
      continue;
    }
    try {
      const facts = await (opts.describe ?? describeForImport)(ticker, "yahoo");
      if (facts.quote_currency !== currency || (facts.display_symbol !== symbol && ticker !== symbol)) {
        throw new Error(`Yahoo's ${ticker} is ${facts.display_symbol} quoted in ${facts.quote_currency ?? "no currency"}, and Racional's ${symbol} was paid in ${currency}: another listing`);
      }
      registerInstrument(ticker, facts, "yahoo");
      out.registered.push(ticker);
    } catch (err) {
      out.unregistered.push({
        symbol,
        currency,
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ProviderNotAskedError ? { not_asked: true as const } : {}),
      });
    }
  }
  return out;
}

/**
 * Creates the positions and the caja a movement list states and no account holds. Returns what it created,
 * and why a symbol got no position (its rows are held).
 */
export function ensureListedAccounts(
  movements: readonly BrokerMovement[],
  registration: ListedInstrumentRegistration | null
): { created: { name: string; account_id: number }[]; unresolved: Map<string, string> } {
  const created: { name: string; account_id: number }[] = [];
  const unresolved = new Map<string, string>();
  for (const m of movements) {
    if (m.kind === "portfolio_cash_withdrawal" && isHomeCurrency(m.currency)) {
      const caja = ensurePortfolioCaja();
      if (caja != null) created.push({ name: caja.name, account_id: caja.account_id });
    }
    const symbol = listedSymbol(m);
    if (symbol == null || m.incomplete != null || !noAccountHolds(symbol)) continue;
    const tickers = registeredAs(symbol, m.currency);
    if (tickers.length !== 1) {
      const lookup = registration?.unregistered.find((u) => u.symbol === symbol && u.currency === m.currency);
      unresolved.set(
        symbol,
        tickers.length > 1
          ? `no account holds ${symbol}, and ${tickers.length} registered instruments show that symbol (${tickers.join(", ")})`
          : lookup?.not_asked
            ? `no account holds ${symbol}, and its instrument was not looked up yet: ${lookup.error}; it is asked again by itself`
            : `no account holds ${symbol}, and no instrument of that symbol quoted in ${m.currency.toUpperCase()} could be found${lookup ? ` (${lookup.error})` : ""}`
      );
      continue;
    }
    const bucket = racionalNewPositionBucket(accountWithRoleOptional("broker_cash", "racional|usd"));
    if (bucket == null) {
      unresolved.set(symbol, `no account holds ${symbol}, and Racional's positions are in several buckets: where it goes is not certain`);
      continue;
    }
    try {
      // Its own savepoint: an instrument the account creator refuses (a coin) holds its rows, not the list.
      const made = db.transaction(() => ensureRacionalPosition(tickers[0]!, symbol, bucket))();
      if (made.created) created.push({ name: symbol, account_id: made.account_id });
    } catch (e) {
      if (!isCreatorRefusal(e)) throw e;
      unresolved.set(symbol, `no account holds ${symbol}, and none could be created: ${e.message}`);
    }
  }
  return { created, unresolved };
}
