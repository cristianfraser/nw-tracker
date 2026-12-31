import { exchangeAccountHistoryKind, ingestEnvelopeSchema, type IngestEnvelope, type ExchangeAccountHistoryPayload, type ExchangeEvent, type ExchangeTrade } from "nw-tracker-contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureCacheFresh } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { wholeYearWindow } from "./dateWindow.js";
import { db } from "./db.js";
import { planDepositDebits } from "./depositDebitPairs.js";
import { applyExchangeAccountHistory, lacksCloses, prepareExchangeCoins, type ExchangeCoinFacts } from "./exchangeHistoryApply.js";
import { monthlyPerfForAccountId } from "./groupMonthlyPerfConsolidation.js";
import { INGEST_HANDLERS } from "./ingestHandlers.js";
import { receiveIngestDocument, rolledBack } from "./ingestReceiver.js";
import { recordCryptoMovementKind } from "./cryptoMovementKinds.js";
import { maxFirstSeenSeq, movementArrival } from "./flows/flowFirstSeen.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { insertMovement } from "./movementWrites.js";
import { marketSymbol } from "./marketSymbols.js";
import { SeriesSourceDownError } from "./seriesNotSynced.js";
import { cryptoDisposalFacts } from "./taxFacts/disposals.js";
import { CoinCostUnknownError } from "./taxLots.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { valuationIncompleteOf } from "./valuationIncomplete.js";

beforeAll(() => ensureCacheFresh());
afterEach(() => ensureCacheFresh());

const D = (n: number) => `2012-03-${String(n).padStart(2, "0")}`;
const CLOSES = { "BTC-USD": 10_000, "ETH-USD": 1_000 };
const RATE = 500;

/** An install with no crypto account, in which every day of the fixtures has its closes and its dollar. */
function emptyInstall<T>(fn: () => T): T {
  return rolledBack(() => {
    const crypto = `SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug LIKE 'brokerage_crypto__%'`;
    db.exec(`DELETE FROM movements WHERE account_id IN (${crypto}) OR from_account_id IN (${crypto}) OR to_account_id IN (${crypto}); DELETE FROM accounts WHERE id IN (${crypto});`);
    db.prepare(`DELETE FROM equity_daily WHERE ticker IN ('BTC-USD', 'ETH-USD')`).run();
    return fn();
  });
}
const PREPARED: ExchangeCoinFacts[] = Object.entries(CLOSES).map(([ticker, close]) => ({
  ticker,
  facts: null,
  closes: { dates: Array.from({ length: 28 }, (_, i) => D(i + 1)), closes: Array.from({ length: 28 }, () => close) },
}));

const buy = (id: string, day: number, more: Partial<ExchangeTrade> = {}): ExchangeTrade => ({
  type: "trade", at: `${D(day)} 10:20:30`, trade_id: id, coin: "eth", units: "0.5", price: "600000", price_currency: "clp", fee: "0.004", fee_currency: "eth",
  paid: { asset: "clp", amount: "300000" }, received: { asset: "eth", amount: "0.496" }, ...more,
});
const sell = (id: string, day: number): ExchangeTrade => ({
  ...buy(id, day), units: "0.1", fee: "480", fee_currency: "clp", paid: { asset: "eth", amount: "0.1" }, received: { asset: "clp", amount: "59520" },
});
const buyBtc = buy("vt-btc", 3, { coin: "btc", units: "0.02", price: "5000000", fee: "800", fee_currency: "clp", paid: { asset: "clp", amount: "100800" }, received: { asset: "btc", amount: "0.02" } });
const swap = buy("vt-swap", 8, { units: "0.1", price: "0.1", price_currency: "btc", fee: "0.0008", fee_currency: "eth", paid: { asset: "btc", amount: "0.01" }, received: { asset: "eth", amount: "0.0992" } });
const HISTORY: ExchangeEvent[] = [
  { type: "cash_deposit", day: D(2), amount: 456_789, currency: "clp" },
  buyBtc,
  buy("vt-buy", 4),
  sell("vt-sell", 5),
  swap,
  { type: "coin_send", day: D(9), coin: "eth", units: "0.2", network_fee: null },
  { type: "coin_receive", day: D(12), coin: "eth", units: "0.19" },
  { type: "cash_withdrawal", day: D(14), amount: 50_000, currency: "clp" },
];
/** Checked by the contract, as the receiver does. */
const payload = (events: ExchangeEvent[]): ExchangeAccountHistoryPayload => exchangeAccountHistoryKind.payload.parse({ exchange: "buda", events }) as ExchangeAccountHistoryPayload;
const apply = (events: ExchangeEvent[] = HISTORY) => {
  storeRates();
  return applyExchangeAccountHistory(payload(events), PREPARED);
};
const storeRates = () =>
  void db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) SELECT value, ? FROM json_each(?)`).run(RATE, JSON.stringify(PREPARED[0]?.closes?.dates));
/** The same through the API's route, which a schedule runs too. */
const applyApi = (events: ExchangeEvent[], more: { unattended?: true } = {}) => {
  storeRates();
  return applyExchangeAccountHistory({ ...payload(events), ...more }, PREPARED, "api");
};
const idOf = (key: string) => db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).pluck().get(key) as number;
const ETH = "import:excel|key=eth";
const coinRows = (key: string) =>
  db.prepare(`SELECT m.occurred_on AS day, k.kind, m.amount_minor AS pesos, m.units_delta AS units FROM movements m JOIN crypto_movement_kinds k ON k.movement_id = m.id WHERE m.account_id = ? ORDER BY m.occurred_on, m.id`).all(idOf(key));

describe("exchange.account_history", () => {
  it("creates the wallet and a coin's account from nothing and writes each event once, with its kind", () => {
    emptyInstall(() => {
      const d = apply();
      expect(d.accounts_created.sort()).toEqual(["Bitcoin", "Buda CLP", "Ether"]);
      expect(d.written).toEqual({
        "Buda CLP": { abono: 1, buy: 2, sell: 1, retiro: 1 },
        Bitcoin: { buy: 1, swap_out: 1 },
        Ether: { buy: 1, sell: 1, swap_in: 1, coin_out: 1, coin_in: 1 },
      });
      const wallet = db.prepare(`SELECT k.kind, m.amount_minor AS pesos FROM movements m JOIN buda_wallet_movement_kinds k ON k.movement_id = m.id WHERE m.account_id = ? ORDER BY m.occurred_on, m.id`).all(idOf("import:buda|key=buda_clp"));
      expect(wallet).toEqual([
        { kind: "abono", pesos: 456_789 },
        { kind: "buy", pesos: -100_800 },
        { kind: "buy", pesos: -300_000 },
        { kind: "sell", pesos: 59_520 },
        { kind: "retiro", pesos: -50_000 },
      ]);
      // The coin's own close and dollar of the day: 0,1 and 0,2 × 1.000 × 500. What was received states no pesos.
      expect(coinRows(ETH)).toEqual([
        { day: D(4), kind: "buy", pesos: 300_000, units: 0.496 },
        { day: D(5), kind: "sell", pesos: -59_520, units: -0.1 },
        { day: D(8), kind: "swap_in", pesos: 50_000, units: 0.0992 },
        { day: D(9), kind: "coin_out", pesos: -100_000, units: -0.2 },
        { day: D(12), kind: "coin_in", pesos: 0, units: 0.19 },
      ]);
      expect(coinRows("import:excel|key=bitcoin")).toEqual([
        { day: D(3), kind: "buy", pesos: 100_800, units: 0.02 },
        { day: D(8), kind: "swap_out", pesos: -50_000, units: -0.01 },
      ]);
      expect(db.prepare(`SELECT units, price, price_currency, fee_amount, fee_currency, created_at FROM crypto_trade_details WHERE exchange_trade_id = 'vt-swap'`).get()).toEqual({
        units: 0.1, price: 0.1, price_currency: "btc", fee_amount: 0.0008, fee_currency: "eth", created_at: `${D(8)}T10:20:30`,
      });
      expect(d.gaps).toEqual({ sends_without_fee: [{ day: D(9), coin: "eth", units: "0.2" }], receives_without_cost: [{ day: D(12), coin: "eth", units: "0.19" }], unclear: [], fees_unsettled: [] });
    });
  });

  it("writes nothing the second time, and only what a longer history adds", () => {
    emptyInstall(() => {
      const first = apply(HISTORY.slice(0, 4));
      const rest = apply();
      const again = apply();
      expect(rest.on_file).toBe(4);
      expect(again).toMatchObject({ accounts_created: [], written: {}, on_file: HISTORY.length, differing: [] });
      const count = (d: typeof first) => Object.values(d.written).flatMap((k) => Object.values(k)).reduce((a, b) => a + b, 0);
      expect([count(first), count(rest)]).toEqual([7, 5]);
    });
  });

  it("writes two equal deposits of one day as two", () => {
    emptyInstall(() => {
      const twice: ExchangeEvent[] = Array.from({ length: 2 }, () => ({ type: "cash_deposit", day: D(2), amount: 1_000, currency: "clp" }));
      expect(apply(twice).written).toEqual({ "Buda CLP": { abono: 2 } });
      expect(apply(twice)).toMatchObject({ written: {}, on_file: 2 });
    });
  });

  it("opens only the accounts its events need", () => {
    emptyInstall(() => expect(apply([buyBtc]).accounts_created).toEqual(["Buda CLP", "Bitcoin"]));
  });

  /** A coin or wallet row as a person types it. */
  const byHand = (key: string, day: string, units: number, kind: "coin_out" | "send_fee" | "round_trip_return") =>
    recordCryptoMovementKind(insertMovement({ accountId: idOf(key), amount: 0, currency: "clp", occurredOn: day, note: "vitest", unitsDelta: units, evidence: APP_EVIDENCE }), kind);
  const send = (day: number, units: string, network_fee: string | null = null): ExchangeEvent => ({ type: "coin_send", day: D(day), coin: "eth", units, network_fee });
  const receive = (day: number, units: string): ExchangeEvent => ({ type: "coin_receive", day: D(day), coin: "eth", units });
  const DEPOSIT: ExchangeEvent = { type: "cash_deposit", day: D(9), amount: 7_000, currency: "clp" };

  it("leaves a person's rows as they are: a send with its fee inside, and one whose coins came back", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      byHand(ETH, D(9), -0.101, "coin_out");
      byHand(ETH, D(10), -0.002, "send_fee");
      byHand(ETH, D(12), 0.05, "round_trip_return");
      const d = apply([buy("vt-buy", 4, { fee: "0.005", received: { asset: "eth", amount: "0.495" } }), send(9, "0.1"), send(10, "0.2"), receive(12, "0.25")]);
      expect(d).toMatchObject({ written: {}, on_file: 4, gaps: { sends_without_fee: [], receives_without_cost: [], unclear: [] } });
      // A trade on file is reported, never restated.
      expect(d.differing).toEqual([{ trade_id: "vt-buy", day: D(4), coin: "eth", on_file: "0.496 eth for 300000 pesos", stated: "0.495 eth for 300000 pesos" }]);
    });
  });

  it("writes nothing for a send whose only row is a fee no return proves, and names it", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      byHand(ETH, D(10), -0.002, "send_fee");
      expect(apply([buy("vt-buy", 4), send(10, "0.2")])).toMatchObject({ written: {}, on_file: 1, gaps: { unclear: [{ day: D(10), type: "coin_send", asset: "eth", amount: "0.2" }] } });
    });
  });

  it("knows the pesos a person entered in the wallet, by a row or a transfer, and gives them their kind", () => {
    emptyInstall(() => {
      apply([buyBtc]);
      const wallet = idOf("import:buda|key=buda_clp");
      const base = { currency: "clp", note: "vitest", evidence: APP_EVIDENCE } as const;
      const typed = insertMovement({ ...base, accountId: wallet, amount: 7_000, occurredOn: D(9), flowKind: "deposit" });
      insertMovement({ ...base, fromAccountId: wallet, toAccountId: checkingAccountId(), amount: 3_000, occurredOn: D(10) });
      const events: ExchangeEvent[] = [buyBtc, DEPOSIT, { type: "cash_withdrawal", day: D(10), amount: 3_000, currency: "clp" }];
      expect(apply(events)).toMatchObject({ written: {}, on_file: 3 });
      expect(db.prepare(`SELECT kind FROM buda_wallet_movement_kinds WHERE movement_id = ?`).pluck().get(typed)).toBe("abono");
      // Its twin of the same day is another deposit.
      expect(apply([...events, DEPOSIT]).written).toEqual({ "Buda CLP": { abono: 1 } });
      expect(apply([...events, DEPOSIT]).written).toEqual({});
    });
  });

  it("leaves a deposit a person dated another day to them", () => {
    emptyInstall(() => {
      apply([buyBtc]);
      insertMovement({ accountId: idOf("import:buda|key=buda_clp"), amount: 7_000, currency: "clp", occurredOn: D(8), note: "vitest", flowKind: "deposit", evidence: APP_EVIDENCE });
      expect(apply([buyBtc, DEPOSIT])).toMatchObject({ written: {}, gaps: { unclear: [{ day: D(9), type: "cash_deposit", asset: "clp", amount: "7000" }] } });
    });
  });

  it("waits for the dollar of a send's day, and writes the same value once it is in", () => {
    const sent = () => apply([buy("vt-buy", 4), send(9, "0.2")]);
    const whole = emptyInstall(() => (sent(), coinRows(ETH)));
    emptyInstall(() => {
      const events = payload([buy("vt-buy", 4), send(9, "0.2")]);
      const rates = db.prepare(`SELECT date, clp_per_usd FROM fx_daily`).all();
      expect(rates.length).toBeGreaterThan(0);
      db.prepare(`DELETE FROM fx_daily`).run();
      expect(() => applyExchangeAccountHistory(events, PREPARED)).toThrow(SeriesSourceDownError);
      db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 400)`).run(D(7));
      expect(() => applyExchangeAccountHistory(events, PREPARED)).toThrow(/dollar of 2012-03-09/);
      sent();
      expect(coinRows(ETH)).toEqual(whole);
    });
  });

  it("writes a network fee that is stated, and asks for one entered beside the send no more", () => {
    emptyInstall(() => {
      const events = [buy("vt-buy", 4), send(9, "0.1", "0.002")];
      const d = apply(events);
      expect(d.written.Ether).toEqual({ buy: 1, coin_out: 1, send_fee: 1 });
      expect(d.gaps.sends_without_fee).toEqual([]);
      expect(coinRows(ETH)).toContainEqual({ day: D(9), kind: "send_fee", pesos: 0, units: -0.002 });
      expect(apply(events).written).toEqual({});
      expect(apply([buy("vt-buy", 4), send(9, "0.1")])).toMatchObject({ written: {}, gaps: { sends_without_fee: [] } });
    });
  });

  /** The history as the other route states it: other ids, a peso more or less, and each send's network fee. */
  const asOtherRoute = (events: ExchangeEvent[]): ExchangeEvent[] =>
    events.map((e) =>
      e.type === "trade"
        ? { ...e, trade_id: `order-${e.trade_id}`, paid: e.paid.asset === "clp" ? { ...e.paid, amount: String(Number(e.paid.amount) + 1) } : e.paid }
        : e.type === "coin_send" ? { ...e, network_fee: "0.002" } : e
    );

  it("writes a history once, whichever of its two routes comes first and however often", () => {
    const rows = () => [coinRows(ETH), coinRows("import:excel|key=bitcoin")].map((r) => (r as { day: string; kind: string; units: number }[]).map((x) => `${x.day} ${x.kind} ${x.units}`));
    // The API's is sent as a kept reading is, by a replay: not as the schedule's, which would wait after the files.
    const byFile = () => apply(HISTORY);
    const byApi = () => applyApi(asOtherRoute(HISTORY));
    const runs = (order: (() => ReturnType<typeof apply>)[]) =>
      emptyInstall(() => {
        const [first, ...later] = order.map((send) => send());
        if (!first) throw new Error("nothing sent");
        expect(first.on_file).toBe(0);
        for (const d of later) expect(d).toMatchObject({ on_file: HISTORY.length, differing: [], gaps: { unclear: [], sends_without_fee: [], fees_unsettled: [] } });
        return { rows: rows(), written: later.map((d) => d.written) };
      });
    const fileFirst = runs([byFile, byApi, byFile, byApi]);
    const apiFirst = runs([byApi, byFile, byApi, byFile]);
    // Only the fee that the first route could not state.
    expect(fileFirst.written).toEqual([{ Ether: { send_fee: 1 } }, {}, {}]);
    expect(apiFirst.written).toEqual([{}, {}, {}]);
    expect(fileFirst.rows.map((r) => [...r].sort())).toEqual(apiFirst.rows.map((r) => [...r].sort()));
  });

  it("adds no fee beside a send a person entered, and names it until they enter one", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      byHand(ETH, D(9), -0.1, "coin_out");
      const events = [buy("vt-buy", 4), send(9, "0.1", "0.002")];
      expect(apply(events)).toMatchObject({ written: {}, on_file: 2, gaps: { sends_without_fee: [], unclear: [], fees_unsettled: [{ day: D(9), coin: "eth", units: "0.1", fee: "0.002" }] } });
      byHand(ETH, D(9), -0.002, "send_fee");
      expect(apply(events)).toMatchObject({ written: {}, gaps: { fees_unsettled: [] } });
    });
  });

  it("adds no fee beside a send of its own while a fee a person entered for several is unexplained", () => {
    emptyInstall(() => {
      apply(HISTORY);
      byHand(ETH, D(27), -0.01, "send_fee");
      expect(apply(asOtherRoute(HISTORY))).toMatchObject({ written: {}, gaps: { fees_unsettled: [{ day: D(9) }] } });
    });
  });

  it("finds the coins on file where no peso wallet is", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      const wallet = idOf("import:buda|key=buda_clp");
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(wallet);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(wallet);
      expect(apply([buy("vt-buy", 4)])).toMatchObject({ accounts_created: ["Buda CLP"], written: {}, on_file: 1 });
    });
  });

  it("refuses a history while a coin's movement on file has no kind, which it could not see", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      insertMovement({ accountId: idOf(ETH), amount: 0, currency: "clp", occurredOn: D(9), note: "vitest", unitsDelta: -0.2, evidence: APP_EVIDENCE });
      expect(() => apply([buy("vt-buy", 4), send(9, "0.2")])).toThrow(/without its kind/);
    });
  });

  it("names each event it writes", () => {
    emptyInstall(() => {
      apply([buyBtc]);
      expect(apply([buyBtc, DEPOSIT, send(9, "0.1", "0.002"), swap]).new_events).toEqual([
        { day: D(9), type: "cash_deposit", asset: "clp", amount: "7000" },
        { day: D(9), type: "coin_send", asset: "eth", amount: "0.1" },
        { day: D(8), type: "trade", asset: "eth", amount: "0.0992" },
      ]);
    });
  });

  describe("an event the feeder could not state whole", () => {
    const withHeld = (events: ExchangeEvent[], held: ExchangeEvent[]) => {
      storeRates();
      return applyExchangeAccountHistory({ ...payload(events), held: payload(held).events }, PREPARED, "api");
    };
    const movements = () => db.prepare(`SELECT COUNT(*) FROM movements`).pluck().get();

    it("is found by what is on file, and never written", () => {
      emptyInstall(() => {
        apply([...HISTORY, DEPOSIT]);
        const before = movements();
        const d = withHeld([DEPOSIT, buyBtc], [HISTORY[0]!, buy("order-9", 4), { ...DEPOSIT, day: D(20) }]);
        expect(d.held_on_file).toEqual([0, 1]);
        expect(d.new_events).toEqual([]);
        expect(movements()).toBe(before);
      });
    });

    it("changes nothing of what is said and written of the stated ones, though it reads another coin's rows", () => {
      const result = (held: ExchangeEvent[] | null) =>
        emptyInstall(() => {
          apply();
          storeRates();
          const { held_on_file: _, ...rest } = applyExchangeAccountHistory({ ...payload([DEPOSIT]), ...(held ? { held } : {}) }, PREPARED, "api");
          return { rest, eth: coinRows(ETH), rows: movements() };
        });
      expect(result([buy("order-9", 4)])).toEqual(result(null));
    });

    it("takes no row of an event that is stated, nor opens an account", () => {
      emptyInstall(() => {
        apply([DEPOSIT]);
        const d = withHeld([DEPOSIT], [DEPOSIT, buyBtc]);
        expect(d).toMatchObject({ on_file: 1, written: {}, held_on_file: [], accounts_created: [] });
      });
    });

    it("is not on file by a row that may be an unclear stated event's", () => {
      emptyInstall(() => {
        apply([buy("vt-buy", 4)]);
        // Two stated trades with one row, and two stated sends whose one fee row is of either.
        const trades = withHeld([buy("order-1", 4), buy("order-2", 4)], [buy("order-3", 4)]);
        expect(trades).toMatchObject({ written: {}, held_on_file: [], gaps: { unclear: [{ day: D(4) }, { day: D(4) }] } });
        for (const units of [-0.1, -0.1]) byHand(ETH, D(9), units, "coin_out");
        byHand(ETH, D(9), -0.002, "send_fee");
        const sends = withHeld([buy("vt-buy", 4), send(9, "0.1", "0.003"), send(9, "0.1", "0.003")], [send(9, "0.1")]);
        expect(sends).toMatchObject({ written: {}, held_on_file: [], gaps: { unclear: [{ day: D(9) }, { day: D(9) }] } });
      });
    });

    it("is not on file by a larger send of its day, and two equal ones are two rows", () => {
      emptyInstall(() => {
        apply([buy("vt-buy", 4), DEPOSIT]);
        byHand(ETH, D(9), -0.3, "coin_out");
        const events = [buy("vt-buy", 4)];
        expect(withHeld(events, [send(9, "0.05"), DEPOSIT, DEPOSIT]).held_on_file).toEqual([1]);
        byHand(ETH, D(9), -0.05, "coin_out");
        expect(withHeld(events, [send(9, "0.05")]).held_on_file).toEqual([0]);
      });
    });
  });

  describe("the first write of the API's route", () => {
    const movements = () => db.prepare(`SELECT COUNT(*) FROM movements`).pluck().get() as number;
    const scheduled = (events: ExchangeEvent[]) => applyApi(events, { unattended: true });

    it("waits for a person where the accounts hold movements it did not write, whoever did", () => {
      emptyInstall(() => {
        apply([buyBtc]);
        const before = movements();
        expect(scheduled([buyBtc, DEPOSIT])).toMatchObject({ waiting_for_first_apply: true, accounts_created: [], written: {}, on_file: 0 });
        expect(movements()).toBe(before);
        // A report, rolled back, is no answer.
        rolledBack(() => applyApi([buyBtc, DEPOSIT]));
        expect(scheduled([buyBtc, DEPOSIT]).waiting_for_first_apply).toBe(true);
        // Nor is another send of the files.
        apply([buyBtc]);
        expect(scheduled([buyBtc, DEPOSIT]).waiting_for_first_apply).toBe(true);
        // One that adds nothing is.
        expect(applyApi([buyBtc])).toMatchObject({ written: {}, on_file: 1 });
        expect(scheduled([buyBtc, DEPOSIT])).toMatchObject({ written: { "Buda CLP": { abono: 1 } } });
        expect(scheduled([buyBtc, DEPOSIT]).waiting_for_first_apply).toBeUndefined();
      });
    });

    it("leaves every table as it was in a dry run through the receiver", () => {
      emptyInstall(() => {
        storeRates();
        apply([buy("vt-buy", 4)]);
        const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[];
        const state = () => tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).raw().all())]);
        const receive = (dry_run: boolean) => {
          const envelope = ingestEnvelopeSchema.parse({ schema_version: 1, feeder_id: "vitest", source: { channel: "api", ref: "buda-api|vitest" }, payload: payload(HISTORY), dry_run }) as IngestEnvelope<ExchangeAccountHistoryPayload>;
          const handler = INGEST_HANDLERS["exchange.account_history"];
          if (!handler) throw new Error("no handler");
          return receiveIngestDocument(exchangeAccountHistoryKind, envelope, (ctx) => handler.apply({ ...ctx, prepared: PREPARED }));
        };
        const before = state();
        expect(receive(true).details).toMatchObject({ on_file: 1, written: { Bitcoin: { buy: 1, swap_out: 1 } } });
        expect(state()).toEqual(before);
        receive(false);
        expect(state()).not.toEqual(before);
        // The route is the envelope's: the person's send above lets the scheduled one through.
        expect(applyApi([buyBtc], { unattended: true }).waiting_for_first_apply).toBeUndefined();
      });
    });

    it("runs by itself where nothing is on file, and goes on after", () => {
      emptyInstall(() => {
        expect(scheduled([buyBtc])).toMatchObject({ written: { Bitcoin: { buy: 1 } } });
        apply([buyBtc, DEPOSIT]);
        expect(scheduled([buyBtc, DEPOSIT, swap])).toMatchObject({ written: { Ether: { swap_in: 1 } }, on_file: 2 });
      });
    });
  });

  it("gives a fee stated later the arrival of its send, and new to nothing else on file", () => {
    emptyInstall(() => {
      apply();
      const before = maxFirstSeenSeq();
      const idsOf = (kind: string) => db.prepare(`SELECT m.id FROM movements m JOIN crypto_movement_kinds k ON k.movement_id = m.id WHERE m.account_id = ? AND k.kind = ?`).pluck().all(idOf(ETH), kind) as number[];
      expect(apply(asOtherRoute(HISTORY)).fees_added).toEqual([{ day: D(9), coin: "eth", units: "0.2", fee: "0.002" }]);
      expect(maxFirstSeenSeq()).toBe(before);
      expect(idsOf("send_fee").map((id) => movementArrival(id))).toEqual(idsOf("coin_out").map((id) => movementArrival(id)));
    });
  });

  it("leaves a fee a person entered as it is, and says the history states another", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      byHand(ETH, D(9), -0.101, "coin_out");
      const d = apply([buy("vt-buy", 4), send(9, "0.1", "0.002")]);
      expect(d).toMatchObject({ written: {}, on_file: 2 });
      expect(d.differing).toEqual([{ trade_id: null, day: D(9), coin: "eth", on_file: "0.1 eth sent with a network fee of 0.001", stated: "0.1 eth sent with a network fee of 0.002" }]);
    });
  });

  it("writes no trade that may be one on file, and names it", () => {
    emptyInstall(() => {
      apply([buy("vt-buy", 4)]);
      const near = buy("order-1", 4, { at: `${D(4)} 10:20:40`, received: { asset: "eth", amount: "0.4965" }, fee: "0.0035" });
      expect(apply([near])).toMatchObject({ written: {}, on_file: 0, gaps: { unclear: [{ day: D(4), type: "trade", asset: "eth", amount: "0.4965" }] } });
    });
  });

  it("states no result on received coins: the account is left incomplete and a sale of them is refused", () => {
    emptyInstall(() => {
      apply([{ type: "coin_receive", day: D(4), coin: "eth", units: "0.3" }, sell("vt-sell", 5)]);
      expect(valuationIncompleteOf(idOf(ETH))).toMatchObject({ reason: "coin_cost_unknown", from_day: D(4) });
      expect(() => cryptoDisposalFacts(wholeYearWindow(2012), { method: "fifo", feePolicy: "included" })).toThrow(CoinCostUnknownError);
    });
  });

  it("keeps the month's result of bought coins sold before others of unknown cost came in", () => {
    emptyInstall(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${D(20)}T15:00:00Z`) });
      try {
        // Bought for 300.000 pesos and sold whole for 297.600.
        const all = sell("vt-all", 5);
        apply([buy("vt-buy", 4), { ...all, units: "0.496", fee: "0", paid: { asset: "eth", amount: "0.496" }, received: { asset: "clp", amount: "297600" } }, { type: "coin_receive", day: D(12), coin: "eth", units: "0.3" }]);
        expect(monthlyPerfForAccountId(idOf(ETH), "clp")?.monthly.map((m) => m.nominal_pl)).toEqual([-2_400]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("pairs a deposit with the bank's transfer, whichever came first", () => {
    const bankLine = () => {
      insertMovement({ accountId: checkingAccountId(), amount: -456_789, currency: "clp", occurredOn: D(2), note: `import:cartola-partial|${D(2)}|-456789|0123456785 Transf a Buda`, evidence: APP_EVIDENCE });
      stateListingFactsOfFixtures();
    };
    const paired = (steps: (() => unknown)[]) =>
      emptyInstall(() => {
        for (const step of steps) step();
        return [...planDepositDebits().byDebit.values()].filter((p) => p.account_id === idOf("import:buda|key=buda_clp")).map((p) => p.occurred_on);
      });
    expect(paired([bankLine, apply])).toEqual([D(2)]);
    expect(paired([apply, bankLine])).toEqual([D(2)]);
  });

  it("throws when a past day has no close to value a send with", () => {
    emptyInstall(() => {
      expect(() => applyExchangeAccountHistory(payload([{ type: "coin_send", day: D(9), coin: "eth", units: "0.1", network_fee: null }]), [])).toThrow(/no close of 2012-03-09/);
    });
  });
});

describe("prepareExchangeCoins", () => {
  const events = payload([buy("vt-buy", 4)]);
  it("reads them again for a day that values a send and has none, though older ones are on file", async () => {
    const asked: string[] = [];
    // What each call finds on file is read before it first waits, so inside the install that is rolled back.
    const calls = emptyInstall(() => {
      for (const n of [3, 4]) db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES ('ETH-USD', ?, 1000, 'usd')`).run(D(n));
      const prepare = (as: string, history: ExchangeEvent[]) =>
        prepareExchangeCoins(payload(history), (ticker) => {
          asked.push(`${as} ${ticker}`);
          return Promise.resolve({ dates: [], closes: [] });
        });
      return [prepare("bought", [buy("vt-buy", 4)]), prepare("sent", [buy("vt-buy", 4), { type: "coin_send", day: D(9), coin: "eth", units: "0.1", network_fee: null }])];
    });
    await Promise.all(calls);
    expect(asked).toEqual(["sent ETH-USD"]);
  });

  it("knows the closes on file of a coin nobody registered", () => {
    expect(marketSymbol("VTCOIN-USD")).toBeNull();
    rolledBack(() => {
      for (const n of [4, 9]) db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES ('VTCOIN-USD', ?, 1000, 'usd')`).run(D(n));
      expect(lacksCloses("VTCOIN-USD", D(4), [D(9)])).toBe(false);
      expect(lacksCloses("VTCOIN-USD", D(4), [D(8)])).toBe(true);
      expect(lacksCloses("VTCOIN-USD", D(3), [])).toBe(true);
    });
  });

  it("reads the closes since the first event of a coin that has none so old, and waits when their source is down", async () => {
    const day = db.prepare(`SELECT MIN(trade_date) FROM equity_daily WHERE ticker = 'ETH-USD'`).pluck().get() as string | null;
    expect(day == null || day > D(4)).toBe(true);
    const asked: string[] = [];
    const now = new Date("2012-03-20T15:00:00Z");
    const [eth] = await prepareExchangeCoins(events, async (ticker, market, days) => {
      asked.push(`${ticker} ${market} ${days}`);
      return { dates: [D(4), D(19), D(20)], closes: [1, 2, 3] };
    }, now);
    expect(asked).toEqual(["ETH-USD crypto24 24"]);
    // The day still open in UTC has no close yet.
    expect(eth?.closes?.dates).toEqual([D(4), D(19)]);
    expect(eth?.facts == null).toBe(marketSymbol("ETH-USD") != null);
    await expect(prepareExchangeCoins(events, async () => Promise.reject(new Error("offline")), now)).rejects.toThrow(SeriesSourceDownError);
  });
});
