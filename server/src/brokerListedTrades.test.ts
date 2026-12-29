/**
 * The broker's own list of trades as evidence of what a mail's company name is (`brokerListedTrades.ts`).
 * Rolled back; invented companies on days of 2097.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrokerFundNameLookup, BrokerListedTradesPayload, BrokerNotification } from "nw-tracker-contracts";
import { appMessagesAttention, hasOpenAppMessage } from "./appMessages.js";
import { fintualUsdAccountId } from "./brokerAdapter.js";
import { registerNotifiedFundSymbols } from "./brokerCatalog.js";
import { brokerFundNameConditionKey, brokerFundNameContradictedConditionKey, confirmBrokerFundName, withFundNameQuestions } from "./brokerFundNames.js";
import { sharesAsPrinted } from "./brokerListedTrades.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { receiveIngest } from "./ingestHandlers.js";
import { registerInstrument } from "./marketSymbols.js";
import { insertMovement } from "./movementWrites.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const NAME = "Vitest Ledgerless Corp";
const DAY = "2097-03-13";
const FACTS = { quote_currency: "usd", market_kind: "nyse", exchange: "NasdaqGS", name: NAME, instrument_type: "EQUITY", display_symbol: "VLTA" };
const LATE_READ = "2097-06-01T12:00:00.000Z";

const buy = brokerNotification({ kind: "buy", subject: `Invertiste en ${NAME}`, occurred_at: `${DAY}T16:00:00Z`, fund_name: NAME, amount: 50, units: "0.5123", price: 97.6, currency: "usd" });
const sale = brokerNotification({ kind: "sell", subject: `Vendiste ${NAME}`, occurred_at: "2097-04-02T18:00:00Z", fund_name: NAME, amount: 25.2, units: "0.256149999", price: 98.4, currency: "usd" });

type Listed = BrokerListedTradesPayload["trades"][number];
const listed = (n: BrokerNotification, ticker: string, o: Partial<Listed> = {}): Listed => ({
  list_id: `vitest-${n.message_id}`,
  kind: n.kind === "sell" ? "sell" : "buy",
  ticker,
  occurred_on: n.occurred_at.slice(0, 10),
  amount: n.amount!,
  currency: "usd",
  units: n.units!,
  ...o,
});
/** The fill's shares are whole; the older mail rounds them to four decimals. */
const buyTrade = (ticker = "VLTA", o: Partial<Listed> = {}) => listed(buy, ticker, { units: "0.512295082", ...o });
const saleTrade = (ticker = "VLTA", o: Partial<Listed> = {}) => listed(sale, ticker, o);

const read = (trades: Listed[], read_at = LATE_READ) =>
  receiveIngest("broker.listed_trades", { broker: "fintual", read_at, trades }, { source: { channel: "web_session", ref: `vitest-listed-${read_at}-${JSON.stringify(trades).length}-${Math.random()}` } });
const send = (notifications: BrokerNotification[] = [buy, sale], lookups?: BrokerFundNameLookup[]) => applyBrokerNotifications({ broker: "fintual", notifications, ...(lookups ? { fund_name_lookups: lookups } : {}) });
const states = (d: ReturnType<typeof send>) => d.planned.map((r) => r.code ?? r.state);
const WAITS = "fund_name_unanswered";
const catalog = (...symbols: string[]) =>
  receiveIngest(
    "broker.catalog",
    { broker: "fintual", read_at: "2097-04-01T12:00:00.000Z", assets: symbols.map((symbol) => ({ broker_id: `9${symbol}`, symbol, name: NAME, buyable: true })) },
    { source: { channel: "web_session", ref: `vitest-listed-${symbols.join("-")}` } }
  );
const dividend = (ticker: string) => brokerNotification({ kind: "dividend", subject: `Recibiste un dividendo de ${ticker}`, occurred_at: "2097-03-20T14:00:00Z", ticker, fund_name: NAME, amount: 3.4, currency: "usd" });
const nothingFound: BrokerFundNameLookup = { name: NAME, looked_up_at: "2097-06-02T15:00:00.000Z", result: { status: "answered", complete: true, listings: [], traded: null } };
const asks = () => hasOpenAppMessage(brokerFundNameConditionKey("fintual", NAME));
const contradicted = () => hasOpenAppMessage(brokerFundNameContradictedConditionKey("fintual", NAME));
const candidates = () => withFundNameQuestions(appMessagesAttention()).open.flatMap((c) => (c.fund_name_question?.name === NAME ? c.fund_name_question.candidates.map((x) => x.symbol) : []));
const booked = () =>
  db
    .prepare(
      `SELECT e.message_id, a.equity_ticker AS symbol, ABS(m.units_delta) AS units FROM movement_event_times e JOIN movements m ON m.id = e.movement_id
       JOIN accounts a ON a.id IN (m.from_account_id, m.to_account_id) WHERE e.message_id IN (?, ?) AND a.equity_ticker IS NOT NULL ORDER BY e.message_id`
    )
    .all(buy.message_id, sale.message_id) as { message_id: string; symbol: string; units: number }[];
const names = () => db.prepare(`SELECT symbol, origin FROM broker_fund_names WHERE name = ?`).all(NAME);
const noDescribe = async (): Promise<never> => Promise.reject(new Error("the provider was asked"));

beforeEach(() => {
  db.exec("SAVEPOINT vitest_listed_trades");
  for (const s of ["VLTA", "VLTB", "VLTC"]) registerInstrument(s, { ...FACTS, display_symbol: s }, "declared");
});
afterEach(() => {
  db.exec("ROLLBACK TO vitest_listed_trades; RELEASE vitest_listed_trades");
});

/** Runs steps and rolls them back. */
function endOf<T>(steps: (() => unknown)[], end: () => T): T {
  db.exec("SAVEPOINT vitest_listed_order");
  try {
    for (const step of steps) step();
    return end();
  } finally {
    db.exec("ROLLBACK TO vitest_listed_order; RELEASE vitest_listed_order");
  }
}
function orders<T>(items: readonly T[]): T[][] {
  return items.length <= 1 ? [[...items]] : items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe("sharesAsPrinted", () => {
  it.each([
    ["0.5123", "0.512295082", true],
    ["0.5122", "0.512295082", false],
    // A printed count drops its last zeros: it is never less than four decimals.
    ["1.5", "1.5432", false],
    ["1.5", "1.500049", true],
    ["3", "3", true],
    ["0.256149999", "0.256149998", false],
    ["0.99999", "0.999994", true],
    ["1", "0.99996", true],
  ])("%s prints %s: %s", (mail, list, same) => {
    expect(sharesAsPrinted(mail, list)).toBe(same);
  });
});

describe("a trade mail whose trade the broker's list states", () => {
  it("books on the list's ticker with no lookup, creating the account, and a repeat changes nothing", () => {
    expect(states(send())).toEqual([WAITS, WAITS]);
    read([buyTrade(), saleTrade()]);
    const done = send();
    expect(states(done)).toEqual(["creates_account", "creates_account"]);
    expect(booked()).toMatchObject([{ symbol: "VLTA" }, { symbol: "VLTA" }]);
    expect(names()).toEqual([{ symbol: "VLTA", origin: "booked_trades" }]);
    read([buyTrade(), saleTrade()], "2097-06-02T12:00:00.000Z");
    expect(send().written).toBe(0);
    expect([asks(), contradicted()]).toEqual([false, false]);
  });

  it("ends the question a lookup had left", () => {
    send(undefined, [nothingFound]);
    expect(asks()).toBe(true);
    read([buyTrade(), saleTrade()]);
    expect(send().written).toBe(2);
    expect(asks()).toBe(false);
  });

  it.each<[string, Listed[]]>([
    ["another kind", [buyTrade("VLTA", { kind: "sell" }), saleTrade()]],
    ["another day", [buyTrade("VLTA", { occurred_on: "2097-03-14" }), saleTrade()]],
    ["other cents", [buyTrade("VLTA", { amount: 50.01 }), saleTrade()]],
    ["other shares", [buyTrade("VLTA", { units: "0.5125" }), saleTrade()]],
    ["two listed trades alike", [buyTrade(), buyTrade("VLTA", { list_id: "vitest-twin" }), saleTrade()]],
    ["one of its trades missing from the list", [saleTrade()]],
  ])("learns nothing from %s", (_what, trades) => {
    read(trades);
    expect(states(send())).toEqual([WAITS, WAITS]);
  });

  it.each<[string, Partial<BrokerNotification>]>([
    ["two mails may be", {}],
    ["a mail that prints its ticker may be too", { ticker: "VLTB", fund_name: null }],
  ])("learns nothing from one listed trade %s", (_what, over) => {
    read([buyTrade()]);
    expect(states(send([buy, { ...buy, message_id: "<vitest-listed-twin@test>", ...over }]))).toContain(WAITS);
  });

  it("learns nothing from a listed trade another mail's row already is", () => {
    read([buyTrade()]);
    send([buy]);
    // The first mail is no longer kept, and another one states the same figures.
    db.prepare(`DELETE FROM broker_fund_names WHERE name = ?`).run(NAME);
    const other = { ...buy, message_id: "<vitest-listed-other@test>" };
    expect(states(send([other]))).toEqual([WAITS]);
  });

  it("asks, with both tickers, when the trades of one name are of two", () => {
    read([buyTrade("VLTA"), saleTrade("VLTB")]);
    expect(states(send(undefined, [nothingFound]))).toEqual([WAITS, WAITS]);
    expect(asks()).toBe(true);
    expect(candidates().sort()).toEqual(["VLTA", "VLTB"]);
  });

  it("is a duplicate of the row the list booked first, with the fill's shares", () => {
    // Its first send states the dollar wallet, and waits.
    send([buy]);
    const stock = createPanelAccount({ account: { account_type: "equity", name: "VLTA", bucket_slug: "brokerage_acciones", ticker: "VLTA", exclude_from_group_totals: false } }).account_id;
    insertMovement({ fromAccountId: fintualUsdAccountId(), toAccountId: stock, amount: 50, currency: "usd", occurredOn: DAY, note: "Compra VLTA", evidence: APP_EVIDENCE, unitsDelta: "0.512295082", flowKind: "stock_buy" });
    read([buyTrade()]);
    expect(states(send([buy]))).toEqual(["duplicate"]);
    expect(booked()).toEqual([{ message_id: buy.message_id, symbol: "VLTA", units: 0.512295082 }]);
  });

  it("registers its ticker before the plan, and none of a name that stays open", async () => {
    db.prepare(`DELETE FROM market_symbols WHERE ticker = 'VLTA'`).run();
    const prepared = async () => (await registerNotifiedFundSymbols({ broker: "fintual", notifications: [buy, sale] }, { dryRun: false, describe: async () => FACTS })).registered;
    read([buyTrade()]);
    expect(await prepared()).toEqual([]);
    read([buyTrade(), saleTrade()], "2097-06-02T12:00:00.000Z");
    expect(await prepared()).toEqual(["VLTA"]);
    expect(send().written).toBe(2);
  });
});

describe("the list beside what else says a name's ticker", () => {
  const LIST = () => read([buyTrade(), saleTrade()]);
  const end = () => ({ booked: booked(), names: names(), contradicted: contradicted(), asks: asks() });
  /** Every order of the reads and the mails, then the whole staged set once more, as each poll sends it. */
  const ends = (sources: (() => unknown)[], paid: BrokerNotification[] = []) => {
    const all = [...paid, buy, sale];
    return orders([...sources, () => send([buy]), () => send([...paid, sale])]).map((steps) => endOf([...steps, () => send(all), () => send(all)], end));
  };

  it("ends the same in any order, with nothing else, and with a catalog or a dividend that agrees", () => {
    const [first, ...rest] = [...ends([LIST]), ...ends([LIST, () => catalog("VLTA")]), ...ends([LIST], [dividend("VLTA")])];
    expect(first).toMatchObject({ booked: [{ symbol: "VLTA" }, { symbol: "VLTA" }], names: [{ symbol: "VLTA" }], contradicted: false, asks: false });
    for (const e of rest) expect(e).toEqual(first);
  });

  it("tells apart two tickers the catalog prints beside one name, says so, and ends the same in any order", () => {
    const [first, ...rest] = [...ends([LIST, () => catalog("VLTA", "VLTB")]), ...ends([LIST, () => catalog("VLTA", "VLTB")], [dividend("VLTA")])];
    expect(first).toMatchObject({ booked: [{ symbol: "VLTA" }, { symbol: "VLTA" }], names: [{ symbol: "VLTA" }], contradicted: true });
    for (const e of rest) expect(e).toEqual(first);
  });

  it("books none of a name so told apart that the list does not state, until the person answers", async () => {
    catalog("VLTA", "VLTB");
    LIST();
    send();
    const later = { ...buy, message_id: "<vitest-listed-later@test>", occurred_at: "2097-07-02T16:00:00Z", amount: 60 };
    expect(states(send([buy, sale, later]))).toEqual(["duplicate", "duplicate", "fund_name_contradicted"]);
    read([buyTrade(), saleTrade(), listed(later, "VLTA")], "2097-07-03T12:00:00.000Z");
    expect(states(send([buy, sale, later]))).toEqual(["duplicate", "duplicate", "new"]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VLTA" }, noDescribe);
    expect(contradicted()).toBe(false);
  });

  it("never swallows another ticker, in any order, and changes nothing booked", () => {
    for (const e of [...ends([LIST, () => catalog("VLTB")]), ...ends([LIST], [dividend("VLTB")])]) {
      expect(new Set(e.booked.map((b) => b.symbol)).size).toBeLessThanOrEqual(1);
      expect(e.booked.length < 2 || e.contradicted).toBe(true);
    }
    catalog("VLTB");
    LIST();
    expect(states(send(undefined, [nothingFound]))).toEqual([WAITS, WAITS]);
    expect(candidates().sort()).toEqual(["VLTA", "VLTB"]);
  });

  it("contradicts a ticker already booked by another way, and changes nothing", () => {
    catalog("VLTB");
    send();
    expect(contradicted()).toBe(false);
    LIST();
    expect(send().written).toBe(0);
    expect(contradicted()).toBe(true);
    expect(booked()).toMatchObject([{ symbol: "VLTB" }, { symbol: "VLTB" }]);
  });

  it("ranks the person's answer first: says once that the list differs, and ends with the answer", async () => {
    send(undefined, [nothingFound]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VLTC" }, noDescribe);
    LIST();
    expect(states(send())).toEqual(["fund_name_contradicted", "fund_name_contradicted"]);
    expect(candidates()).toEqual(["VLTC", "VLTA"]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VLTC" }, noDescribe);
    expect(send().written).toBe(2);
    expect(contradicted()).toBe(false);
  });

  it("holds a purchase of a dividend's dollars that the list says is another stock's", () => {
    const paid = { ...dividend("VLTB"), occurred_at: `${DAY}T12:00:00.000Z`, amount: 50, fund_name: null };
    read([buyTrade()]);
    expect(states(send([paid, buy]))).toEqual(["creates_account", "creates_account"]);
    expect(booked()).toMatchObject([{ symbol: "VLTA" }]);
  });
});

describe("when the feeder is asked for the list", () => {
  const wanted = (batch?: BrokerNotification[]) => send(batch).listed_trades_wanted === true;

  it("wants it while a name waits, until a read later than its trades has answered or not", () => {
    expect(wanted()).toBe(true);
    // Read minutes after the sale's mail: the list may not have it yet.
    read([buyTrade()], "2097-04-02T18:05:00.000Z");
    expect(wanted()).toBe(true);
    read([buyTrade()], "2097-04-02T19:05:00.000Z");
    expect(wanted()).toBe(false);
    // An older read that comes later does not ask again, and a new trade does.
    read([], "2097-03-01T12:00:00.000Z");
    expect(wanted()).toBe(false);
    expect(wanted([buy, sale, { ...buy, message_id: "<vitest-listed-new@test>", occurred_at: "2097-08-02T16:00:00Z" }])).toBe(true);
  });

  it("does not want it when nothing waits for a name", () => {
    catalog("VLTA");
    expect(wanted()).toBe(false);
  });
});
