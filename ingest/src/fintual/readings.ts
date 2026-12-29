/**
 * Each read of Fintual's site: the file it is kept in (`rawReadings.ts`), what is read from it, and the
 * envelope it is sent in. The imports send what is built here, whether the answer came from the site or,
 * with `stored`, from the newest file.
 */
import {
  brokerBalancesKind,
  brokerCatalogKind,
  brokerGoalsKind,
  brokerHoldingsKind,
  brokerListedTradesKind,
  brokerMovementsKind,
  brokerPositionsKind,
  type BrokerBalance,
  type BrokerMovement,
  type BrokerPositionsPayload,
} from "nw-tracker-contracts";
import { AnswerNotKeptError } from "../paths.js";
import { NotStoredError, pruneReadings, readThroughFile, type Ask, type Read, type ReadingKind } from "../rawReadings.js";
import { crawlCatalog, fintualCatalogSearch, type CatalogCrawl } from "./catalog.js";
import { fetchFintualGoals, type FintualGoals } from "./goals.js";
import { fetchGoalsWithSavedToken } from "./goalsByToken.js";
import { fintualGql } from "./gql.js";
import type { FintualGql } from "./gqlRequest.js";
import { fetchFintualPositions } from "./positions.js";
import { fetchFintualPesoBalance, fetchFintualWalletBalance } from "./walletBalance.js";
import { fetchFintualCashInterests } from "./walletInterest.js";
import { decodeFintualTrades, decodeFintualWalletMovements, fetchFintualWalletLists, fintualWalletPending } from "./walletMovements.js";

type Positions = BrokerPositionsPayload["positions"];

type DailyKind = "positions" | "cash-interests" | "wallet-balance" | "peso-balance" | "wallet-list" | "goals";
const daily = (kind: DailyKind): ReadingKind => ({ source: "fintual", kind, keep: "daily" });
/** The whole public catalog, some megabytes: the last one, and the one before it to compare. */
const CATALOG: ReadingKind = { source: "fintual", kind: "catalog", keep: { newest: 2 } };
const CATALOG_CONCURRENCY = 3;
const CATALOG_PAUSE_MS = 150;

/** Drops the older files of a kind, once the server took its newest. */
export const pruneFintualReadings = (kind: DailyKind | "catalog"): void => pruneReadings(kind === "catalog" ? CATALOG : daily(kind), new Date());

export type FintualReadFrom = { stored: boolean; gql?: FintualGql };

function readFintual<T>(kind: ReadingKind, { stored, gql = fintualGql }: FintualReadFrom, read: (gql: FintualGql, ask: Ask) => Promise<T>): Promise<Read<T> | null> {
  return readThroughFile(kind, stored, (ask) => read((operation, query, variables, opts) => ask(operation, variables, () => gql(operation, query, variables, opts)), ask));
}

export const readPositions = (from: FintualReadFrom) => readFintual(daily("positions"), from, fetchFintualPositions);
export const readCashInterests = (from: FintualReadFrom) => readFintual(daily("cash-interests"), from, fetchFintualCashInterests);
export const readWalletBalance = (from: FintualReadFrom) => readFintual(daily("wallet-balance"), from, fetchFintualWalletBalance);
export const readPesoBalance = (from: FintualReadFrom) => readFintual(daily("peso-balance"), from, fetchFintualPesoBalance);

/** `byToken` answers the list an installation's old API token still gets (`goalsByToken.ts`). */
export const readGoals = (from: FintualReadFrom, byToken: () => Promise<unknown> = fetchGoalsWithSavedToken) =>
  readFintual(daily("goals"), from, (gql, ask) => fetchFintualGoals(gql, ask, from.stored ? null : byToken));

export function readCatalog(from: FintualReadFrom): Promise<Read<CatalogCrawl> | null> {
  return readFintual(CATALOG, from, (gql) => crawlCatalog(fintualCatalogSearch(gql), { concurrency: CATALOG_CONCURRENCY, pauseMs: from.stored ? 0 : CATALOG_PAUSE_MS }));
}

/** The list as the server compares it with the ledger. */
type ComparableList = { movements: BrokerMovement[]; balance: BrokerBalance; holdings: Positions | null };

export type WalletList = {
  /** The executed trades: read whatever else is pending or cannot be read. */
  trades: BrokerMovement[];
  compare:
    | ComparableList
    /** Something at Fintual that the balance may count and the list does not, or the other way round. */
    | { pending: string }
    /** A list the app does not read yet, or a balance the site did not give. */
    | { failed: unknown };
};

/**
 * The wallet's whole list, with the balance it must add up to and, when asked for, the shares, all in one
 * file: read apart, a list and a balance need not be of the same moment.
 */
export function readWalletList(from: FintualReadFrom, withHoldings: boolean, holdingsNotRead: (err: unknown) => void): Promise<Read<WalletList> | null> {
  return readFintual(daily("wallet-list"), from, async (gql): Promise<WalletList> => {
    const lists = await fetchFintualWalletLists(gql);
    const trades = decodeFintualTrades(lists);
    try {
      return { trades, compare: await comparableList(gql, lists, withHoldings, holdingsNotRead) };
    } catch (err) {
      if (err instanceof AnswerNotKeptError || err instanceof NotStoredError) throw err;
      return { trades, compare: { failed: err } };
    }
  });
}

async function comparableList(gql: FintualGql, lists: Record<string, unknown>, withHoldings: boolean, holdingsNotRead: (err: unknown) => void): Promise<ComparableList | { pending: string }> {
  const pending = fintualWalletPending(lists);
  if (pending !== null) return { pending };
  const movements = decodeFintualWalletMovements(lists);
  const balance = await fetchFintualWalletBalance(gql);
  if ((balance.stated.pending_asset_buys ?? 0) > 0) return { pending: "a buy" };
  let holdings: Positions | null = null;
  if (withHoldings) {
    try {
      holdings = await fetchFintualPositions(gql);
    } catch (err) {
      if (err instanceof AnswerNotKeptError) throw err;
      holdingsNotRead(err);
    }
  }
  return { movements, balance, holdings };
}

const sharesBySymbol = (positions: Positions) => positions.map((p) => ({ symbol: p.symbol, shares: p.shares }));
const source = (ref: string, read_at: string) => ({ channel: "web_session" as const, ref, fetched_at: read_at });

export const positionsEnvelope = ({ value, read_at }: Read<Positions>) => ({
  payload: brokerPositionsKind.payload.parse({ broker: "fintual", read_at, positions: value }),
  source: source(`fintual-positions-${read_at}`, read_at),
});

export const cashInterestsEnvelope = ({ value, read_at }: Read<BrokerMovement[]>) => ({
  payload: brokerMovementsKind.payload.parse({ broker: "fintual", read_at, movements: value }),
  source: source(`fintual-wallet-${read_at}`, read_at),
});

export const balanceEnvelope = ({ value, read_at }: Read<BrokerBalance>, refPrefix: string) => ({
  payload: brokerBalancesKind.payload.parse({ broker: "fintual", read_at, balances: [value] }),
  source: source(`${refPrefix}-${read_at}`, read_at),
});

export const holdingsEnvelope = ({ value, read_at }: Read<Positions>) => ({
  payload: brokerHoldingsKind.payload.parse({ broker: "fintual", read_at, holdings: sharesBySymbol(value) }),
  source: source(`fintual-holdings-${read_at}`, read_at),
});

export const walletListEnvelope = ({ movements, balance, holdings }: ComparableList, read_at: string) => ({
  payload: brokerMovementsKind.payload.parse({
    broker: "fintual",
    read_at,
    movements,
    wallet_balance: balance.cash,
    ...(holdings ? { holdings: sharesBySymbol(holdings) } : {}),
  }),
  source: source(`fintual-wallet-list-${read_at}`, read_at),
});

export const goalsEnvelope = ({ value, read_at }: Read<FintualGoals>) => ({
  payload: brokerGoalsKind.payload.parse({ broker: "fintual", currency: "clp", read_at, ...value }),
  source: source(`fintual-goals-${read_at}`, read_at),
});

export const listedTradesEnvelope = ({ value, read_at }: Read<WalletList>) => ({
  payload: brokerListedTradesKind.payload.parse({
    broker: "fintual",
    read_at,
    trades: value.trades.map((t) => ({ list_id: t.movement_id, kind: t.kind, ticker: t.ticker, occurred_on: t.occurred_on, amount: t.amount, currency: t.currency, units: t.units })),
  }),
  source: source(`fintual-listed-trades-${read_at}`, read_at),
});

export const catalogEnvelope = ({ value, read_at }: Read<CatalogCrawl>) => ({
  payload: brokerCatalogKind.payload.parse({ broker: "fintual", read_at, assets: value.assets }),
  source: source(`fintual-catalog|${read_at}`, read_at),
});
