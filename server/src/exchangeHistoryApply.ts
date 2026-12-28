/**
 * `exchange.account_history` → the exchange's peso wallet, one account per coin that appears, and one movement per
 * executed event, each with its kind (`buda_wallet_movement_kinds`, `crypto_movement_kinds`) and a trade with the
 * exchange's own record (`crypto_trade_details`).
 *
 * A send of the whole history is applied every time, so each event first looks for its movements on file: a trade by
 * the exchange's id, the rest by day and amount, one to one. What is on file is never restated: a person may have
 * answered what the history leaves open (a send whose coins came back is only its fee, a coin received the units that
 * returned), and a trade on file that differs is reported. Which bank line paid a deposit is not decided here: the
 * deposit pairing reads the wallet's rows (`depositDebitPairs.ts`), whichever of the two documents came first.
 *
 * - A trade moves exactly what the exchange says was paid and received; its commission is inside those legs.
 * - A coin sent leaves at its market value that day (that day's close at that day's rate). Its network fee is written
 *   only when stated.
 * - A coin received has units and no pesos: nothing says what it cost (`coin_in`), nor whether it is one sent before.
 * - A swap is valued on both legs at the market value of the coin bought.
 */
import {
  compareDecimals,
  type ExchangeAccountHistoryApplyDetails,
  type ExchangeAccountHistoryPayload,
  type ExchangeCoin,
  type ExchangeEvent,
  type ExchangeTrade,
} from "nw-tracker-contracts";
import { BUDA_ACCOUNT_IMPORT_KEY, COIN_ACCOUNT_IMPORT_KEYS } from "./accountIdentityKeys.js";
import { upsertEquityDailySeries } from "./brokerageEquityMtm.js";
import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda, recordBudaWalletMovementKind } from "./budaWallet.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { recordCryptoMovementKind, type CryptoMovementKind } from "./cryptoMovementKinds.js";
import { recordCryptoTradeDetail } from "./cryptoTradeDetails.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { capCryptoEodSeriesToCompletedUtcDay } from "./equityEodSync.js";
import { equityCloseOnDate } from "./equityQuote.js";
import { fetchYahooDailyClosesOfMarket, YahooUnknownSymbolError, type EodCloseSeries } from "./equityYahooEod.js";
import { createImportedAccount } from "./importedAccounts.js";
import { marketSymbol, registerInstrument, type InstrumentFacts } from "./marketSymbols.js";
import { minorAmountSql } from "./moneySql.js";
import { insertMovement, movementWrite } from "./movementWrites.js";
import { describeSymbol } from "./priceProviders/index.js";
import { convertFlow } from "./rates.js";
import { SeriesSourceDownError } from "./seriesNotSynced.js";

const COINS: Readonly<Record<ExchangeCoin, { ticker: string; name: string; assetGroupSlug: string }>> = {
  btc: { ticker: "BTC-USD", name: "Bitcoin", assetGroupSlug: "brokerage_crypto__bitcoin" },
  eth: { ticker: "ETH-USD", name: "Ether", assetGroupSlug: "brokerage_crypto__eth" },
};
const WALLET = { name: "Buda CLP", assetGroupSlug: "brokerage_crypto__buda_clp" };
/** Days read before a coin's first event. */
const HISTORY_MARGIN_DAYS = 7;

export type ExchangeCoinFacts = { ticker: string; facts: InstrumentFacts | null; closes: EodCloseSeries | null };

const dayOf = (e: ExchangeEvent): string => (e.type === "trade" ? e.at.slice(0, 10) : e.day);

function coinsOf(e: ExchangeEvent): ExchangeCoin[] {
  if (e.type === "cash_deposit" || e.type === "cash_withdrawal") return [];
  if (e.type !== "trade") return [e.coin];
  return [e.paid.asset, e.received.asset].flatMap((a) => (a === "btc" || a === "eth" ? [a] : []));
}

/**
 * What the coins of the history need before the transaction: the instrument, when nobody registered it, and its daily
 * closes, when none on file is as old as its first event (the end-of-day source reads 30 days, and its provider a year).
 */
export async function prepareExchangeCoins(
  payload: ExchangeAccountHistoryPayload,
  fetchCloses: (ticker: string, market: string, days: number) => Promise<EodCloseSeries> = fetchYahooDailyClosesOfMarket,
  now: Date = new Date()
): Promise<ExchangeCoinFacts[]> {
  const firstDay = new Map<ExchangeCoin, string>();
  for (const e of payload.events) {
    for (const coin of coinsOf(e)) {
      const known = firstDay.get(coin);
      if (known === undefined || dayOf(e) < known) firstDay.set(coin, dayOf(e));
    }
  }
  const out: ExchangeCoinFacts[] = [];
  for (const [coin, first] of firstDay) {
    const { ticker } = COINS[coin];
    const registered = marketSymbol(ticker);
    const facts = registered == null ? await describeSymbol(ticker, "coingecko") : null;
    const market = (registered ?? facts)?.market_kind;
    if (market == null) throw new Error(`${ticker}: no provider describes it`);
    let closes: EodCloseSeries | null = null;
    if (db.prepare(`SELECT 1 FROM equity_daily WHERE ticker = ? AND trade_date <= ? LIMIT 1`).get(ticker, first) === undefined) {
      const days = Math.ceil((now.getTime() - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + HISTORY_MARGIN_DAYS;
      try {
        closes = capCryptoEodSeriesToCompletedUtcDay(await fetchCloses(ticker, market, days), now);
      } catch (err) {
        if (err instanceof YahooUnknownSymbolError) throw err;
        throw new SeriesSourceDownError(`${ticker}: its daily closes since ${first} could not be read (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    out.push({ ticker, facts, closes });
  }
  return out;
}

/** Stores what {@link prepareExchangeCoins} read; a close on file stays as it is. */
function storeCoinFacts(prepared: readonly ExchangeCoinFacts[]): void {
  for (const { ticker, facts, closes } of prepared) {
    if (facts != null && marketSymbol(ticker) == null) registerInstrument(ticker, facts, "coingecko");
    if (closes == null) continue;
    const missing = closes.dates.map((d, i) => ({ d, close: closes.closes[i] })).filter((r): r is { d: string; close: number } => r.close != null && equityCloseOnDate(ticker, r.d) == null);
    upsertEquityDailySeries(ticker, { dates: missing.map((r) => r.d), closes: missing.map((r) => r.close) });
  }
}

/** The pesos `units` of a coin were worth on `day`: that UTC day's own close, at that day's stored dollar. */
function marketValue(coin: ExchangeCoin, units: string, day: string): number {
  const { ticker } = COINS[coin];
  const close = equityCloseOnDate(ticker, day);
  if (close == null) {
    const message = `${ticker} has no close of ${day}, which values the coins that moved that day`;
    // The day is not over in UTC, or its close is read tonight.
    if (day >= yesterday()) throw new SeriesSourceDownError(`${message}: it is not published yet`);
    throw new Error(message);
  }
  return Math.round(convertFlow(Number(units) * close, "usd", HOME_CURRENCY, day));
}

const yesterday = (): string => new Date(Date.parse(`${chileCalendarTodayYmd()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The accounts of the history, found or created when its first event needs them. */
class ExchangeAccounts {
  readonly created: string[] = [];
  private readonly ids = new Map<string, number>();

  wallet(): number {
    return this.get("wallet", () => loadBudaBufferAccountId(), () => createImportedAccount({ ...WALLET, importKey: BUDA_ACCOUNT_IMPORT_KEY }));
  }

  coin(coin: ExchangeCoin): number {
    // The coin accounts are the ones beside the wallet: it comes first.
    this.wallet();
    const { ticker, name, assetGroupSlug } = COINS[coin];
    return this.get(
      coin,
      () => {
        const tickerOf = db.prepare(`SELECT equity_ticker FROM accounts WHERE id = ?`).pluck();
        const held = [...loadCryptoCoinAccountIdsFundedByBuda()].filter((id) => tickerOf.get(id) === ticker);
        if (held.length > 1) throw new Error(`accounts ${held.join(", ")} all hold the exchange's ${ticker}: one coin is one account`);
        return held[0] ?? null;
      },
      () => createImportedAccount({ name, assetGroupSlug, importKey: COIN_ACCOUNT_IMPORT_KEYS[coin], equityTicker: ticker })
    );
  }

  name(id: number): string {
    return db.prepare(`SELECT name FROM accounts WHERE id = ?`).pluck().get(id) as string;
  }

  private get(key: string, find: () => number | null, create: () => number): number {
    const known = this.ids.get(key);
    if (known !== undefined) return known;
    let id = find();
    if (id == null) {
      id = create();
      this.created.push(this.name(id));
    }
    this.ids.set(key, id);
    return id;
  }
}

type CoinRow = { id: number; day: string; units: number; kind: CryptoMovementKind };

/** The rows on file that no trade states, each to be claimed by one event. */
class UnclaimedRows {
  private readonly cash = new Map<string, number>();
  private readonly coins = new Map<string, CoinRow[]>();

  constructor(private readonly accounts: ExchangeAccounts) {
    const wallet = loadBudaBufferAccountId();
    if (wallet == null) return;
    const rows = db
      .prepare(
        `SELECT substr(m.occurred_on, 1, 10) AS day, k.kind, ABS(${minorAmountSql("m.amount_minor", "m.currency")}) AS amount, COUNT(*) AS n
         FROM movements m JOIN buda_wallet_movement_kinds k ON k.movement_id = m.id
         WHERE ? IN (m.account_id, m.from_account_id, m.to_account_id) AND k.kind IN ('abono', 'retiro') GROUP BY 1, 2, 3`
      )
      .all(wallet) as { day: string; kind: string; amount: number; n: number }[];
    for (const r of rows) this.cash.set(`${r.day}|${r.kind}|${r.amount}`, r.n);
  }

  takeCash(day: string, kind: "abono" | "retiro", amount: number): boolean {
    const key = `${day}|${kind}|${amount}`;
    const left = this.cash.get(key) ?? 0;
    if (left > 0) this.cash.set(key, left - 1);
    return left > 0;
  }

  /** The row that is this send or receipt: the first the preferences find on its day. */
  takeCoin(coin: ExchangeCoin, day: string, preferences: readonly ((r: CoinRow) => boolean)[]): CoinRow | null {
    const rows = this.rowsOf(coin);
    for (const fits of preferences) {
      const at = rows.findIndex((r) => r.day === day && fits(r));
      if (at >= 0) return rows.splice(at, 1)[0] ?? null;
    }
    return null;
  }

  private rowsOf(coin: ExchangeCoin): CoinRow[] {
    let rows = this.coins.get(coin);
    if (rows === undefined) {
      rows = db
        .prepare(
          `SELECT m.id, substr(m.occurred_on, 1, 10) AS day, ABS(m.units_delta) AS units, k.kind
           FROM movements m JOIN crypto_movement_kinds k ON k.movement_id = m.id
           WHERE m.account_id = ? AND k.kind IN ('coin_out', 'send_fee', 'coin_in', 'round_trip_return') ORDER BY units, m.id`
        )
        .all(this.accounts.coin(coin)) as CoinRow[];
      this.coins.set(coin, rows);
    }
    return rows;
  }
}

/** Half of the ninth decimal: the exchange counts coins to that. */
const UNITS_EPS = 5e-10;
const sameUnits = (a: number, b: number): boolean => Math.abs(a - b) < UNITS_EPS;

/** Runs in the receiver's transaction; `prepared` is what {@link prepareExchangeCoins} returned. */
export function applyExchangeAccountHistory(payload: ExchangeAccountHistoryPayload, prepared: readonly ExchangeCoinFacts[]): ExchangeAccountHistoryApplyDetails {
  return movementWrite(() => {
    storeCoinFacts(prepared);
    const accounts = new ExchangeAccounts();
    const unclaimed = new UnclaimedRows(accounts);
    const details: ExchangeAccountHistoryApplyDetails = {
      accounts_created: accounts.created,
      written: {},
      on_file: 0,
      differing: [],
      gaps: { sends_without_fee: [], receives_without_cost: [] },
    };
    const count = (accountId: number, kind: string) => {
      const ofAccount = (details.written[accounts.name(accountId)] ??= {});
      ofAccount[kind] = (ofAccount[kind] ?? 0) + 1;
    };
    const write = (accountId: number, day: string, kind: string, amount: number, key: string, more: { units?: string; flowKind?: string } = {}): number => {
      const id = insertMovement({
        accountId,
        amount,
        currency: HOME_CURRENCY,
        occurredOn: day,
        note: `import:${payload.exchange}|${kind}`,
        unitsDelta: more.units ?? null,
        flowKind: more.flowKind ?? null,
        evidence: { kind: "broker_document", documentKey: `${payload.exchange}|${key}|${kind}`, generatedNote: true },
      });
      count(accountId, kind);
      return id;
    };
    const writeCoin = (coin: ExchangeCoin, day: string, kind: CryptoMovementKind, amount: number, units: string, key: string, flowKind?: string): number => {
      const id = write(accounts.coin(coin), day, kind, amount, key, { units, flowKind });
      recordCryptoMovementKind(id, kind);
      return id;
    };

    const applyTrade = (t: ExchangeTrade): void => {
      const day = dayOf(t);
      const onFile = tradeOnFile(t.trade_id);
      if (onFile != null) {
        details.on_file += 1;
        const differs = tradeDifference(t, onFile);
        if (differs != null) details.differing.push({ trade_id: t.trade_id, day, coin: t.coin, ...differs });
        return;
      }
      const key = `trade ${t.trade_id}`;
      const record = (movementId: number) =>
        recordCryptoTradeDetail({
          movementId,
          exchangeTradeId: t.trade_id,
          units: t.units,
          price: t.price,
          priceCurrency: t.price_currency,
          feeAmount: t.fee,
          feeCurrency: t.fee_currency,
          createdAt: t.at.replace(" ", "T"),
        });
      const { paid, received } = t;
      if (paid.asset !== "clp" && received.asset !== "clp") { // convention-ok: the wallet of the one exchange read is in pesos
        const value = marketValue(received.asset, t.units, day);
        writeCoin(paid.asset, day, "swap_out", -value, `-${paid.amount}`, key);
        record(writeCoin(received.asset, day, "swap_in", value, received.amount, key));
        return;
      }
      const buy = received.asset === t.coin;
      const kind = buy ? "buy" : "sell";
      const pesos = Number(buy ? paid.amount : received.amount);
      recordBudaWalletMovementKind(write(accounts.wallet(), day, kind, buy ? -pesos : pesos, key), kind);
      record(writeCoin(t.coin, day, kind, buy ? pesos : -pesos, buy ? received.amount : `-${paid.amount}`, key));
    };

    // How many like it came before on its day: two equal ones are two movements.
    const nth = new Map<string, number>();
    const eventKey = (...facts: (string | number)[]): string => {
      const base = facts.join(" ");
      const n = (nth.get(base) ?? 0) + 1;
      nth.set(base, n);
      return n === 1 ? base : `${base} #${n}`;
    };

    const onFileSends = claimSends(payload.events.filter((e) => e.type === "coin_send"), unclaimed);

    for (const e of payload.events) {
      if (e.type === "trade") {
        applyTrade(e);
      } else if (e.type === "cash_deposit" || e.type === "cash_withdrawal") {
        const kind = e.type === "cash_deposit" ? "abono" : "retiro";
        const key = eventKey(e.type, e.day, e.amount);
        if (unclaimed.takeCash(e.day, kind, e.amount)) details.on_file += 1;
        else recordBudaWalletMovementKind(write(accounts.wallet(), e.day, kind, e.type === "cash_deposit" ? e.amount : -e.amount, key), kind);
      } else if (e.type === "coin_receive") {
        const key = eventKey(e.type, e.day, e.coin, e.units);
        const row = unclaimed.takeCoin(e.coin, e.day, [(r) => r.kind === "coin_in" && sameUnits(r.units, Number(e.units)), (r) => r.kind === "round_trip_return"]);
        if (row != null) details.on_file += 1;
        else writeCoin(e.coin, e.day, "coin_in", 0, e.units, key);
        if (row?.kind !== "round_trip_return") details.gaps.receives_without_cost.push({ day: e.day, coin: e.coin, units: e.units });
      } else {
        const key = eventKey(e.type, e.day, e.coin, e.units);
        const row = onFileSends.get(e) ?? null;
        if (row != null) details.on_file += 1;
        else writeCoin(e.coin, e.day, "coin_out", -marketValue(e.coin, e.units, e.day), `-${e.units}`, key);
        // A person's row that is the fee alone, or more than what was sent, holds the fee.
        if (row != null && !(row.kind === "coin_out" && sameUnits(row.units, Number(e.units)))) continue;
        // One entered beside the send, by hand or by a history that stated it.
        if (unclaimed.takeCoin(e.coin, e.day, [(r) => r.kind === "send_fee"]) != null) continue;
        if (e.network_fee == null) details.gaps.sends_without_fee.push({ day: e.day, coin: e.coin, units: e.units });
        else if (compareDecimals(e.network_fee, "0") > 0) writeCoin(e.coin, e.day, "send_fee", 0, `-${e.network_fee}`, key, "cash_fee");
      }
    }
    return details;
  });
}

/**
 * The row on file of each send: first the ones of exactly its units, then the ones a person wrote with the fee inside
 * (the largest sends first: a row holds at least what was sent), then a fee alone, whose coins came back. Every send
 * claims by one rule before the next is tried, or one would take the row that is exactly another's.
 */
function claimSends(sends: readonly Extract<ExchangeEvent, { type: "coin_send" }>[], unclaimed: UnclaimedRows): Map<ExchangeEvent, CoinRow> {
  const claimed = new Map<ExchangeEvent, CoinRow>();
  const largestFirst = [...sends].sort((a, b) => compareDecimals(b.units, a.units));
  const rules: ((r: CoinRow, units: number) => boolean)[] = [
    (r, units) => r.kind === "coin_out" && sameUnits(r.units, units),
    (r, units) => r.kind === "coin_out" && r.units > units,
    (r) => r.kind === "send_fee",
  ];
  for (const rule of rules) {
    for (const s of largestFirst) {
      if (claimed.has(s)) continue;
      const row = unclaimed.takeCoin(s.coin, s.day, [(r) => rule(r, Number(s.units))]);
      if (row != null) claimed.set(s, row);
    }
  }
  return claimed;
}

type TradeRow = { units: number; amount: number };

function tradeOnFile(tradeId: string): TradeRow | null {
  const row = db
    .prepare(
      `SELECT ABS(m.units_delta) AS units, ABS(${minorAmountSql("m.amount_minor", "m.currency")}) AS amount
       FROM crypto_trade_details d JOIN movements m ON m.id = d.movement_id WHERE d.exchange_trade_id = ?`
    )
    .get(tradeId) as TradeRow | undefined;
  return row ?? null;
}

/** How the coin row on file differs from the trade as stated, or null. A swap's pesos are the app's own. */
function tradeDifference(t: ExchangeTrade, row: TradeRow): { on_file: string; stated: string } | null {
  const bought = t.received.asset === t.coin;
  const units = bought ? t.received.amount : t.paid.amount;
  const cash = bought ? t.paid : t.received;
  const pesos = cash.asset === "clp" ? Number(cash.amount) : null; // convention-ok: the wallet of the one exchange read is in pesos
  if (sameUnits(row.units, Number(units)) && (pesos == null || pesos === row.amount)) return null;
  const say = (u: string | number, p: number | null) => `${u} ${t.coin}${p == null ? "" : ` for ${p} pesos`}`;
  return { on_file: say(row.units, pesos == null ? null : row.amount), stated: say(units, pesos) };
}
