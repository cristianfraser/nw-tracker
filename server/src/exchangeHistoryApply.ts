/**
 * `exchange.account_history` → the exchange's peso wallet, one account per coin that appears, and one movement per
 * executed event, each with its kind (`buda_wallet_movement_kinds`, `crypto_movement_kinds`) and a trade with the
 * exchange's own record (`crypto_trade_details`).
 *
 * A send of the whole history is applied every time, so each event first looks for its movements on file: a trade by
 * the id its document gives it or, stated by the other route, by its facts; the rest by what they say
 * (`exchangeHistoryRecognition.ts`). What is on file is never restated: a
 * person may have answered what the history leaves open, and a trade on file that differs is reported. An event that a
 * row on file may be, or not, is not written: a person settles it. Which bank line paid a deposit is not decided here: the
 * deposit pairing reads the wallet's rows (`depositDebitPairs.ts`), whichever of the two documents came first.
 *
 * - A trade moves exactly what the exchange says was paid and received; its commission is inside those legs.
 * - A coin sent leaves at its market value that day (that day's close at that day's rate). Its network fee is written
 *   only when stated: beside a send an earlier import wrote and that says none, as a row of its own that arrived with the
 *   send. Beside a person's send it is left to them, who may have it on file in another form. One on file that says
 *   another fee is reported, never restated.
 * - A coin received has units and no pesos: nothing says what it cost (`coin_in`), nor whether it is one sent before.
 * - A swap is valued on both legs at the market value of the coin bought.
 * - What the feeder could not state whole (`held`) is only looked for (`heldOnFile`).
 */
import {
  addDaysIso,
  compareDecimals,
  type ExchangeAccountHistoryApplyDetails,
  type ExchangeAccountHistoryPayload,
  type ExchangeCoin,
  type ExchangeEvent,
  type ExchangeTrade,
} from "nw-tracker-contracts";
import { BUDA_ACCOUNT_IMPORT_KEY, COIN_ACCOUNT_IMPORT_KEYS } from "./accountIdentityKeys.js";
import { upsertEquityDailySeries } from "./brokerageEquityMtm.js";
import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda, recordBudaWalletMovementKind, recordBudaWalletMovementKindIfNone } from "./budaWallet.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { loadCryptoMovementKinds, recordCryptoMovementKind, type CryptoMovementKind } from "./cryptoMovementKinds.js";
import { recordCryptoTradeDetail } from "./cryptoTradeDetails.js";
import { db } from "./db.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { capCryptoEodSeriesToCompletedUtcDay } from "./equityEodSync.js";
import { equityCloseOnDate } from "./equityQuote.js";
import { fetchYahooDailyClosesOfMarket, YahooUnknownSymbolError, type EodCloseSeries } from "./equityYahooEod.js";
import { movementArrival, movementArrivesAs } from "./flows/flowFirstSeen.js";
import { recogniseEvents, sameUnits, tradeFacts, TRADE_PESOS_ROUNDING, type CoinRow, type TradeRow, type WalletRow } from "./exchangeHistoryRecognition.js";
import { createImportedAccount } from "./importedAccounts.js";
import { marketSymbol, registerInstrument, type InstrumentFacts } from "./marketSymbols.js";
import { minorAmountSql } from "./moneySql.js";
import { insertMovement, movementWrite } from "./movementWrites.js";
import { describeSymbol } from "./priceProviders/index.js";
import { isWeekendYmd } from "./marketHolidays.js";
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

/** An event in the words a person finds it by. */
function factsOf(e: ExchangeEvent): ExchangeAccountHistoryApplyDetails["new_events"][number] {
  if (e.type === "trade") return { day: dayOf(e), type: e.type, asset: e.coin, amount: (e.received.asset === e.coin ? e.received : e.paid).amount };
  if (e.type === "cash_deposit" || e.type === "cash_withdrawal") return { day: e.day, type: e.type, asset: e.currency, amount: String(e.amount) };
  return { day: e.day, type: e.type, asset: e.coin, amount: e.units };
}

function coinsOf(e: ExchangeEvent): ExchangeCoin[] {
  if (e.type === "cash_deposit" || e.type === "cash_withdrawal") return [];
  if (e.type !== "trade") return [e.coin];
  return [e.paid.asset, e.received.asset].flatMap((a) => (a === "btc" || a === "eth" ? [a] : []));
}

/** The coin whose market value of the day states the pesos of an event: a coin sent, or the one a swap bought. */
function valuedCoinOf(e: ExchangeEvent): ExchangeCoin | null {
  if (e.type === "coin_send") return e.coin;
  return e.type === "trade" && coinsOf(e).length === 2 ? e.coin : null;
}

/**
 * Whether the closes on file start after `first` or miss one of `days`. Read off the table: `equityCloseOnDate` refuses
 * a coin nobody registered, which may have closes on file.
 */
export function lacksCloses(ticker: string, first: string, days: readonly string[]): boolean {
  const onFile = new Set(db.prepare(`SELECT trade_date FROM equity_daily WHERE ticker = ?`).pluck().all(ticker) as string[]);
  return ![...onFile].some((d) => d <= first) || days.some((d) => !onFile.has(d));
}

/**
 * What the coins of the history need before the transaction: the instrument, when nobody registered it, and its daily
 * closes, when none on file is as old as its first event (the end-of-day source reads 30 days, and its provider a year)
 * or a day whose moves are valued at the market has none.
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
    if (lacksCloses(ticker, first, payload.events.filter((e) => valuedCoinOf(e) === coin).map(dayOf))) {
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
  // The day's dollar: a weekend's is Friday's. An older one would write a value that a later send would not.
  const weekday = [0, 1, 2].map((back) => addDaysIso(day, -back)).find((d) => !isWeekendYmd(d));
  const rates = db.prepare(`SELECT MIN(date) AS first, MAX(date) AS last FROM fx_daily`).get() as { first: string | null; last: string | null };
  if (weekday === undefined || rates.first == null || rates.last == null || rates.first > day || rates.last < weekday) {
    throw new SeriesSourceDownError(`the dollar of ${day}, which values the coins that moved that day, is not stored yet`);
  }
  return Math.round(convertFlow(Number(units) * close, "usd", HOME_CURRENCY, day));
}

const yesterday = (): string => addDaysIso(chileCalendarTodayYmd(), -1);

/** The accounts of the history, found or created when its first event needs them. */
class ExchangeAccounts {
  readonly created: string[] = [];
  private readonly ids = new Map<string, number>();

  wallet(): number {
    return this.get("wallet", () => loadBudaBufferAccountId(), () => createImportedAccount({ ...WALLET, importKey: BUDA_ACCOUNT_IMPORT_KEY }));
  }

  /** Whether a coin has its account, which this does not create. */
  holds(coin: ExchangeCoin): boolean {
    this.wallet();
    return this.findCoin(coin) != null;
  }

  private findCoin(coin: ExchangeCoin): number | null {
    const { ticker } = COINS[coin];
    const tickerOf = db.prepare(`SELECT equity_ticker FROM accounts WHERE id = ?`).pluck();
    const held = [...loadCryptoCoinAccountIdsFundedByBuda()].filter((id) => tickerOf.get(id) === ticker);
    if (held.length > 1) throw new Error(`accounts ${held.join(", ")} all hold the exchange's ${ticker}: one coin is one account`);
    return held[0] ?? null;
  }

  coin(coin: ExchangeCoin): number {
    // The coin accounts are the ones beside the wallet: it comes first.
    this.wallet();
    const { ticker, name, assetGroupSlug } = COINS[coin];
    return this.get(
      coin,
      () => this.findCoin(coin),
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

/** The rows of the exchange's accounts that its events may be: a trade by its coin's row alone. */
function rowsOnFile(exchange: ExchangeAccountHistoryPayload["exchange"], accounts: ExchangeAccounts, coins: ReadonlySet<ExchangeCoin>): { wallet: WalletRow[]; coins: CoinRow[]; trades: TradeRow[] } {
  // Coins may be on file without a wallet: their accounts are found beside it, so it is there first.
  const id = accounts.wallet();
  for (const coin of coins) {
    const ids = db.prepare(`SELECT id FROM movements WHERE account_id = ?`).pluck().all(accounts.coin(coin)) as number[];
    // One without its kind is a row no event could be compared with.
    loadCryptoMovementKinds(ids);
  }
  // One that a person typed has no kind, and a transfer of theirs names both accounts.
  const wallet = db
    .prepare(
      `SELECT m.id, substr(m.occurred_on, 1, 10) AS day, k.kind, ABS(${minorAmountSql("m.amount_minor", "m.currency")}) AS amount,
              IIF(m.to_account_id = @id OR (m.account_id = @id AND m.amount_minor > 0), 'in', 'out') AS side
       FROM movements m LEFT JOIN buda_wallet_movement_kinds k ON k.movement_id = m.id
       WHERE @id IN (m.account_id, m.from_account_id, m.to_account_id) AND m.currency = @currency AND COALESCE(k.kind, 'abono') IN ('abono', 'retiro')`
    )
    .all({ id, currency: HOME_CURRENCY }) as WalletRow[];
  const ofCoin = db.prepare(
    `SELECT m.id, substr(m.occurred_on, 1, 10) AS day, ABS(m.units_delta) AS units, k.kind,
            EXISTS (SELECT 1 FROM flow_evidence e WHERE e.source_table = 'movements' AND e.source_row_id = m.id AND e.source_kind = 'broker_document' AND e.document_key LIKE @document) AS byImport
     FROM movements m JOIN crypto_movement_kinds k ON k.movement_id = m.id
     WHERE m.account_id = @account AND k.kind IN ('coin_out', 'send_fee', 'coin_in', 'round_trip_return') ORDER BY m.id`
  );
  const tradesOfCoin = db.prepare(
    `SELECT m.id, substr(m.occurred_on, 1, 10) AS day, IIF(k.kind = 'swap_in', 'swap', k.kind) AS side, ABS(m.units_delta) AS units,
            ABS(${minorAmountSql("m.amount_minor", "m.currency")}) AS pesos, d.exchange_trade_id AS tradeId, replace(substr(d.created_at, 1, 19), 'T', ' ') AS at
     FROM movements m JOIN crypto_movement_kinds k ON k.movement_id = m.id LEFT JOIN crypto_trade_details d ON d.movement_id = m.id
     WHERE m.account_id = ? AND k.kind IN ('buy', 'sell', 'swap_in') ORDER BY m.id`
  );
  return {
    wallet,
    coins: [...coins].flatMap((coin) => (ofCoin.all({ account: accounts.coin(coin), document: `${exchange}|%` }) as (Omit<CoinRow, "coin" | "byImport"> & { byImport: number })[]).map((r) => ({ ...r, byImport: r.byImport === 1, coin }))),
    trades: [...coins].flatMap((coin) => (tradesOfCoin.all(accounts.coin(coin)) as Omit<TradeRow, "coin">[]).map((r) => ({ ...r, coin }))),
  };
}

/**
 * Which of `held` are on file, by their place. They change nothing of what is written: a row that a stated event took is
 * not looked at, and one that an unclear stated event may be is asked for by both, the stated one first. A send is on file
 * only by a row of its own units: a larger one may hold the fee of a send stated whole, and here it could be any other.
 */
function heldOnFile({ events, held = [] }: ExchangeAccountHistoryPayload, onFile: ReturnType<typeof rowsOnFile>, recognised: ReturnType<typeof recogniseEvents>): number[] {
  const taken = new Set([...recognised.values()].flatMap((r) => (r.as === "on_file" ? [r.movementId] : [])));
  const free = <R extends { id: number }>(rows: readonly R[]) => rows.filter((r) => !taken.has(r.id));
  const unclear = events.filter((e) => recognised.get(e)?.as === "unclear");
  const found = recogniseEvents([...unclear, ...held], { wallet: free(onFile.wallet), coins: free(onFile.coins), trades: free(onFile.trades) });
  return held.flatMap((e, i) => {
    const own = found.get(e);
    if (own?.as !== "on_file") return [];
    return e.type !== "coin_send" || onFile.coins.some((r) => r.id === own.movementId && r.kind === "coin_out" && sameUnits(r.units, Number(e.units))) ? [i] : [];
  });
}

/** `app_settings`: since when the API's route of an exchange writes here by itself. */
const apiWritesSinceKey = (exchange: string): string => `exchange_api_writes_since:${exchange}`;

/**
 * Whether the API's route may write. A person's send always may, and answers for the scheduled ones that follow, whatever
 * it added. A scheduled one may once that happened, or where no crypto account holds a movement: elsewhere the history is
 * on file from another source, and a person reads first what this one would add to it.
 */
function apiMayWrite(payload: ExchangeAccountHistoryPayload): boolean {
  const key = apiWritesSinceKey(payload.exchange);
  if (db.prepare(`SELECT 1 FROM app_settings WHERE key = ?`).get(key) !== undefined) return true;
  const held = db
    .prepare(
      `SELECT 1 FROM movements m JOIN accounts a ON a.id IN (m.account_id, m.from_account_id, m.to_account_id)
       JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug LIKE 'brokerage_crypto__%' LIMIT 1`
    )
    .get();
  if (payload.unattended && held !== undefined) return false;
  db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`).run(key, chileCalendarTodayYmd());
  return true;
}

/** Runs in the receiver's transaction; `prepared` is what {@link prepareExchangeCoins} returned, `route` where the history was read. */
export function applyExchangeAccountHistory(payload: ExchangeAccountHistoryPayload, prepared: readonly ExchangeCoinFacts[], route: "file" | "api" = "file"): ExchangeAccountHistoryApplyDetails {
  return movementWrite(() => {
    if (route === "api" && !apiMayWrite(payload)) {
      return { accounts_created: [], written: {}, on_file: 0, waiting_for_first_apply: true, new_events: [], fees_added: [], differing: [], gaps: { sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] } };
    }
    storeCoinFacts(prepared);
    const accounts = new ExchangeAccounts();
    const coinOf = (e: ExchangeEvent) => ("coin" in e ? [e.coin] : []);
    const onFile = rowsOnFile(payload.exchange, accounts, new Set([...payload.events.flatMap(coinOf), ...(payload.held ?? []).flatMap(coinOf).filter((c) => accounts.holds(c))]));
    const recognised = recogniseEvents(payload.events, onFile);
    const held = payload.held ? { held_on_file: heldOnFile(payload, onFile, recognised) } : {};
    const details: ExchangeAccountHistoryApplyDetails = {
      accounts_created: accounts.created,
      written: {},
      on_file: 0,
      new_events: [],
      fees_added: [],
      differing: [],
      gaps: { sends_without_fee: [], receives_without_cost: [], unclear: [], fees_unsettled: [] },
      ...held,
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
      const found = recognised.get(t);
      if (found === undefined) throw new Error(`trade ${t.trade_id}: not judged against the rows on file`);
      if (found.as === "unclear") {
        details.gaps.unclear.push(factsOf(t));
        return;
      }
      if (found.as === "on_file") {
        details.on_file += 1;
        const row = onFile.trades.find((r) => r.id === found.movementId);
        if (row === undefined) throw new Error(`trade ${t.trade_id}: movement ${found.movementId} is no trade on file`);
        const differs = tradeDifference(t, row);
        if (differs != null) details.differing.push({ trade_id: t.trade_id, day, coin: t.coin, ...differs });
        return;
      }
      details.new_events.push(factsOf(t));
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

    for (const e of payload.events) {
      if (e.type === "trade") {
        applyTrade(e);
        continue;
      }
      const isCash = e.type === "cash_deposit" || e.type === "cash_withdrawal";
      const key = isCash ? eventKey(e.type, e.day, e.amount) : eventKey(e.type, e.day, e.coin, e.units);
      const found = recognised.get(e);
      if (found === undefined) throw new Error(`${key}: not judged against the rows on file`);
      if (found.as === "unclear") {
        details.gaps.unclear.push(factsOf(e));
        continue;
      }
      if (found.as === "new") details.new_events.push(factsOf(e));
      if (found.as === "on_file") details.on_file += 1;
      if (isCash) {
        const kind = e.type === "cash_deposit" ? "abono" : "retiro";
        if (found.as === "on_file") recordBudaWalletMovementKindIfNone(found.movementId, kind);
        else recordBudaWalletMovementKind(write(accounts.wallet(), e.day, kind, e.type === "cash_deposit" ? e.amount : -e.amount, key), kind);
      } else if (e.type === "coin_receive") {
        if (found.as === "new") writeCoin(e.coin, e.day, "coin_in", 0, e.units, key);
        if (found.as === "new" || !found.answered) details.gaps.receives_without_cost.push({ day: e.day, coin: e.coin, units: e.units });
      } else {
        if (found.as === "new") writeCoin(e.coin, e.day, "coin_out", -marketValue(e.coin, e.units, e.day), `-${e.units}`, key);
        else if (found.answered) {
          if (e.network_fee != null && found.fee != null && !sameUnits(found.fee, Number(e.network_fee))) {
            const say = (fee: string | number) => `${e.units} ${e.coin} sent with a network fee of ${fee}`;
            details.differing.push({ trade_id: null, day: e.day, coin: e.coin, on_file: say(Number(found.fee.toFixed(9))), stated: say(e.network_fee) });
          }
          continue;
        }
        if (e.network_fee == null) details.gaps.sends_without_fee.push({ day: e.day, coin: e.coin, units: e.units });
        else if (found.as === "on_file" && found.feeHeld) details.gaps.fees_unsettled.push({ day: e.day, coin: e.coin, units: e.units, fee: e.network_fee });
        else if (compareDecimals(e.network_fee, "0") > 0) {
          const fee = writeCoin(e.coin, e.day, "send_fee", 0, `-${e.network_fee}`, key, "cash_fee");
          // Part of a send on file: old coins, whose fee only now has a document.
          if (found.as === "on_file") {
            movementArrivesAs(fee, movementArrival(found.movementId));
            details.fees_added.push({ day: e.day, coin: e.coin, units: e.units, fee: e.network_fee });
          }
        }
      }
    }
    return details;
  });
}

/** How the coin row on file differs from the trade as stated, or null. A swap's pesos are the app's own; a row the other route wrote rounds them its own way. */
function tradeDifference(t: ExchangeTrade, row: TradeRow): { on_file: string; stated: string } | null {
  const { units, pesos } = tradeFacts(t);
  const rounding = row.tradeId === t.trade_id ? 0 : TRADE_PESOS_ROUNDING;
  if (sameUnits(row.units, units) && (pesos == null || Math.abs(pesos - row.pesos) <= rounding)) return null;
  const say = (u: string | number, p: number | null) => `${u} ${t.coin}${p == null ? "" : ` for ${p} pesos`}`;
  return { on_file: say(row.units, pesos == null ? null : row.pesos), stated: say(t.received.asset === t.coin ? t.received.amount : t.paid.amount, pesos) };
}
