/**
 * Which ticker a trade mail's company name is (`brokerFundNames.ts`): settled from one certain listing,
 * asked otherwise, answered once, never changed by a read. Rolled back; invented companies on days of 2097.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrokerFundNameLookup, BrokerNotification } from "nw-tracker-contracts";
import { appMessagesAttention, hasOpenAppMessage } from "./appMessages.js";
import { registerNotifiedFundSymbols } from "./brokerCatalog.js";
import { applyBrokerPositions } from "./brokerInstruments.js";
import {
  brokerFundNameConditionKey,
  brokerFundNameContradictedConditionKey,
  confirmBrokerFundName,
  listBrokerFundNames,
  withFundNameQuestions,
} from "./brokerFundNames.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { db } from "./db.js";
import { receiveIngest, receiveIngestPrepared } from "./ingestHandlers.js";
import { registerInstrument } from "./marketSymbols.js";
import { requireAt } from "./requireAt.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const NAME = "Vitest Harbor PBC";
const DAY = "2097-03-13";
const FACTS = { quote_currency: "usd", market_kind: "nyse", exchange: "NasdaqGS", name: NAME, instrument_type: "EQUITY", display_symbol: "VHBR" };

type Answered = Extract<BrokerFundNameLookup["result"], { status: "answered" }>;
const listing = (symbol: string, name = "Vitest Harbor, PBC", venue: "us_exchange" | "us_otc" = "us_exchange") => ({ symbol, names: [name], exchange: "NMS", venue });
const lookup = (o: Partial<Answered> = {}): BrokerFundNameLookup => ({
  name: NAME,
  looked_up_at: "2097-03-20T15:00:00.000Z",
  result: {
    status: "answered",
    complete: true,
    listings: [listing("VHBR"), listing("VHBX", "Vitest Harbor Holdings")],
    traded: { symbol: "VHBR", currency: "usd", days: [{ day: DAY, low: 98, high: 101 }] },
    ...o,
  },
});

const buy = brokerNotification({ kind: "buy", subject: `Invertiste en ${NAME}`, occurred_at: `${DAY}T16:00:00Z`, fund_name: NAME, amount: 50, units: "0.5", price: 100, currency: "usd" });
const sale = brokerNotification({ kind: "sell", subject: `Vendiste ${NAME}`, occurred_at: `${DAY}T18:00:00Z`, fund_name: NAME, amount: 25.2, units: "0.25", price: 100.8, currency: "usd" });
const send = (lookups?: BrokerFundNameLookup[], notifications = [buy, sale]) =>
  applyBrokerNotifications({ broker: "fintual", notifications, ...(lookups ? { fund_name_lookups: lookups } : {}) });
const states = (d: ReturnType<typeof send>) => d.planned.map((r) => r.code ?? r.state);
const asks = () => hasOpenAppMessage(brokerFundNameConditionKey("fintual", NAME));
const contradicted = () => hasOpenAppMessage(brokerFundNameContradictedConditionKey("fintual", NAME));
const question = () =>
  withFundNameQuestions(appMessagesAttention()).open.flatMap((c) => (c.fund_name_question?.name === NAME ? [c.fund_name_question] : []))[0];
const catalog = (symbol: string, name = NAME) =>
  receiveIngest(
    "broker.catalog",
    { broker: "fintual", read_at: "2097-04-01T12:00:00.000Z", assets: [{ broker_id: `9${symbol.length}${symbol}`, symbol, name, buyable: true }] },
    { source: { channel: "web_session", ref: `vitest-fund-name-${symbol}` } }
  );
const noDescribe = async (): Promise<never> => Promise.reject(new Error("the provider was asked"));

// An open transaction, not `rolledBack`: the answer is asynchronous.
beforeEach(() => {
  db.exec("SAVEPOINT vitest_fund_names");
  registerInstrument("VHBR", FACTS, "declared");
  registerInstrument("VHBB", { ...FACTS, display_symbol: "VHBB" }, "declared");
});
afterEach(() => {
  db.exec("ROLLBACK TO vitest_fund_names; RELEASE vitest_fund_names");
});

describe("a trade mail that prints only the company's name", () => {
  it("books on the one listing of that name that traded at its price, and says what proved it", () => {
    const first = send();
    expect(first.planned.map((r) => r.unknown_fund?.lookup_due)).toEqual([true, true]);
    expect(asks()).toBe(false);

    const booked = send([lookup()]);
    expect(states(booked)).toEqual(["creates_account", "creates_account"]);
    expect(booked.fund_names_resolved).toEqual([{ name: NAME, symbol: "VHBR" }]);
    expect(listBrokerFundNames().names.filter((n) => n.name === NAME)).toMatchObject([
      { symbol: "VHBR", origin: "public_lookup", evidence: { listing_name: "Vitest Harbor, PBC", day: DAY, price: 100.8, low: 98, high: 101 } },
    ]);
    expect(appMessagesAttention().unread.map((m) => m.title)).toContain(`Fintual's «${NAME}» is VHBR`);
    expect(states(send())).toEqual(["duplicate", "duplicate"]);
  });

  const range = (low: number, high: number) => ({ symbol: "VHBR", currency: "usd", days: [{ day: DAY, low, high }] });
  it.each<[string, Partial<Answered>]>([
    ["several_listings", { listings: [listing("VHBR"), listing("VHBB")], traded: null }],
    ["several_listings", { listings: [listing("VHBR"), listing("VHBRF", NAME, "us_otc")], traded: null }],
    ["no_listing", { listings: [listing("VHBX", "Vitest Harbor Holdings")], traded: null }],
    ["over_the_counter", { listings: [listing("VHBR", NAME, "us_otc")], traded: null }],
    ["incomplete_answer", { complete: false }],
    // Another share class, and the same company under another legal form.
    ["several_listings", { listings: [listing("VHBR"), listing("VHBB", "Vitest Harbor PBC Class B")], traded: null }],
    ["no_listing", { listings: [listing("VHBR", "Vitest Harbor AG")], traded: null }],
    // The buy's price is inside, the sale's is not.
    ["price_out_of_range", { traded: range(98, 100.79) }],
    ["no_price_that_day", { traded: { symbol: "VHBR", currency: "usd", days: [{ day: "2097-03-14", low: 98, high: 101 }] } }],
    ["other_currency", { traded: { ...range(98, 101), currency: "cad" } }],
  ])("asks, and books nothing: %s", (reason, o) => {
    const held = send([lookup(o)]);
    expect(states(held)).toEqual(["fund_name_unanswered", "fund_name_unanswered"]);
    expect(held.written).toBe(0);
    expect(held.planned[0]?.unknown_fund?.lookup_due).toBe(false);
    expect(asks()).toBe(true);
    expect(question()).toMatchObject({ reason, currency: "usd", trades: [{ kind: "sell", price: 100.8 }, { kind: "buy", price: 100 }] });
  });

  it("takes a price its own rounding to the cent puts outside the range, and no further", () => {
    expect(states(send([lookup({ traded: range(98, 100.796) })]))).toEqual(["creates_account", "creates_account"]);
  });

  it("asks when no mail states a price, and when the broker prints the name beside several tickers", () => {
    send([lookup()], [{ ...buy, price: null }]);
    expect(question()?.reason).toBe("no_fill_price");
    catalog("VHBR");
    catalog("VHBB");
    send([lookup()]);
    expect(question()).toMatchObject({ reason: "broker_lists_other", candidates: [{ symbol: "VHBB" }, { symbol: "VHBR", name: "Vitest Harbor, PBC" }] });
  });

  const failed = (at: Date): BrokerFundNameLookup => ({ ...lookup(), looked_up_at: at.toISOString(), result: { status: "failed", error: "HTTP 500" } });
  const due = (d: ReturnType<typeof send>) => d.planned[0]?.unknown_fund?.lookup_due;

  it("repeats a lookup that failed after an hour, asks after the third, and then makes no more", () => {
    const old = new Date(Date.now() - 2 * 3_600_000);
    expect(due(send([failed(new Date())]))).toBe(false);
    expect(asks()).toBe(false);
    expect(due(send([failed(old)]))).toBe(true);
    expect(due(send([failed(old)]))).toBe(false);
    expect(question()?.reason).toBe("lookup_failed");
    // A new trade of the name is listed in the question, and still looks nothing up.
    const more = send(undefined, [buy, sale, { ...buy, message_id: "<vitest-fund-name-later@test>" }]);
    expect(due(more)).toBe(false);
    expect(question()?.trades).toHaveLength(3);
  });

  it("books when a later lookup settles what a failed one left", () => {
    send([failed(new Date())]);
    expect(states(send([lookup()]))).toEqual(["creates_account", "creates_account"]);
    expect(asks()).toBe(false);
  });

  it("does not ask on the trade's own day, whose range is not finished", () => {
    const early = { ...lookup({ traded: range(98, 99) }), looked_up_at: `${DAY}T19:00:00.000Z` };
    send([early]);
    expect(asks()).toBe(false);
    send([{ ...early, looked_up_at: "2097-03-14T19:00:00.000Z" }]);
    expect(question()?.reason).toBe("price_out_of_range");
  });

  it("holds no trade to the range of a day New York had not opened when its mail was sent", () => {
    // 01:30 in Chile on the 13th: a trade of the 12th.
    send([lookup()], [{ ...buy, occurred_at: `${DAY}T04:30:00Z` }]);
    expect(question()?.reason).toBe("no_price_that_day");
  });

  it("plans each trade on the day its price is held to: the one the feeder reads prices for", () => {
    // Past midnight in UTC, still the evening of the 13th in Chile.
    const late = { ...sale, occurred_at: "2097-03-14T01:00:00Z" };
    const { planned } = send(undefined, [buy, late]);
    expect(planned.map((r) => r.occurred_on)).toEqual([DAY, DAY]);
    const days = [{ day: requireAt(planned, 1, "the late sale").occurred_on, low: 98, high: 101 }];
    expect(states(send([lookup({ traded: { symbol: "VHBR", currency: "usd", days } })], [buy, late]))).toEqual(["creates_account", "creates_account"]);
  });

  it("a dry run of a settling lookup reports, though its ticker is registered only by an applying one", async () => {
    db.prepare(`DELETE FROM market_symbols WHERE ticker = 'VHBR'`).run();
    const { details } = (await receiveIngestPrepared(
      "broker.notifications",
      { broker: "fintual", notifications: [buy], fund_name_lookups: [lookup()] },
      { source: { channel: "email", ref: "vitest-fund-name-dry" }, dryRun: true }
    )) as unknown as { details: ReturnType<typeof send> };
    expect(details.fund_names_resolved).toEqual([{ name: NAME, symbol: "VHBR" }]);
    expect(listBrokerFundNames().names.some((n) => n.name === NAME)).toBe(false);
  });

  it("registers the ticker a lookup settles before the plan, and none it does not", async () => {
    db.prepare(`DELETE FROM market_symbols WHERE ticker = 'VHBR'`).run();
    const prepared = (l: BrokerFundNameLookup) => registerNotifiedFundSymbols({ broker: "fintual", notifications: [buy], fund_name_lookups: [l] }, { dryRun: false, describe: async () => FACTS });
    expect((await prepared(lookup({ complete: false }))).registered).toEqual([]);
    expect((await prepared(lookup())).registered).toEqual(["VHBR"]);
  });
});

describe("the person's answer", () => {
  it("books the waiting mails on the next send, and stands", async () => {
    send([lookup({ listings: [listing("VHBR"), listing("VHBB")], traded: null })]);
    expect(await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe)).toMatchObject({ symbol: "VHBB", origin: "person", evidence: null });
    expect(asks()).toBe(false);
    const booked = send();
    expect(booked.written).toBe(2);
    expect(booked.planned[0]?.detail).toContain("creates the VHBB position");
  });

  it("refuses a name nobody asked about, a ticker the provider does not know and one in another currency", async () => {
    await expect(confirmBrokerFundName({ broker: "fintual", name: "Vitest Nobody", symbol: "VHBR" }, noDescribe)).rejects.toMatchObject({ status: 404 });
    send([lookup({ traded: null })]);
    await expect(confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHNO" }, noDescribe)).rejects.toMatchObject({ status: 400 });
    await expect(confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBR.TO" }, async () => ({ ...FACTS, quote_currency: "clp" }))).rejects.toThrow(/quoted in CLP/);
    expect(asks()).toBe(true);
  });

  it("does not change a ticker under the trades booked on it", async () => {
    const { planned } = send([lookup()]);
    expect(planned).toHaveLength(2);
    await expect(confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe)).rejects.toMatchObject({ status: 409 });
    db.prepare(`DELETE FROM movements WHERE id IN (SELECT movement_id FROM broker_fund_name_trades)`).run();
    expect(await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe)).toMatchObject({ symbol: "VHBB", origin: "person" });
    expect(send().planned[0]?.detail).toContain("creates the VHBB position");
  });
});

describe("a mail whose trade is on file", () => {
  const forget = () => db.prepare(`DELETE FROM broker_fund_names WHERE broker = 'fintual' AND name = ?`).run(NAME);
  const unknownMails = () => db.prepare(`DELETE FROM movement_event_times WHERE message_id IN (?, ?)`).run(buy.message_id, sale.message_id);
  const movements = () => (db.prepare(`SELECT COUNT(*) AS n FROM movements`).get() as { n: number }).n;
  const stored = () => listBrokerFundNames().names.find((n) => n.name === NAME);

  it("carries its name's ticker over from the row it was booked as: no lookup, no question, a new trade books", async () => {
    send([lookup()]);
    forget();
    const booked = movements();
    const later = { ...buy, message_id: "<vitest-fund-name-next@test>", occurred_at: "2097-06-13T16:00:00Z" };
    expect(states(send(undefined, [buy, sale, later]))).toEqual(["duplicate", "duplicate", "new"]);
    expect(movements()).toBe(booked + 1);
    expect(stored()).toMatchObject({ symbol: "VHBR", origin: "booked_trades", evidence: null });
    expect(asks()).toBe(false);
    await expect(confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe)).rejects.toMatchObject({ status: 409 });
  });

  it("carries it over from a row no mail is known for, by its exact dollars, shares and day", () => {
    send([lookup()]);
    forget();
    unknownMails();
    expect(states(send())).toEqual(["duplicate", "duplicate"]);
    expect(stored()).toMatchObject({ symbol: "VHBR", origin: "booked_trades" });
  });

  it("is never booked again when the name comes to mean another ticker, and says so", async () => {
    send([lookup()]);
    db.prepare(`UPDATE broker_fund_names SET symbol = 'VHBB' WHERE name = ?`).run(NAME);
    const booked = movements();
    const later = { ...buy, message_id: "<vitest-fund-name-next@test>", occurred_at: "2097-06-13T16:00:00Z" };
    const again = send(undefined, [buy, sale, later]);
    expect(states(again)).toEqual(["duplicate", "duplicate", "fund_name_contradicted"]);
    expect([again.written, movements()]).toEqual([0, booked]);
    expect(contradicted()).toBe(true);
    expect(question()).toMatchObject({ reason: "booked_on_other", candidates: [{ symbol: "VHBB" }, { symbol: "VHBR" }] });
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBR" }, noDescribe);
    expect(contradicted()).toBe(false);
    expect(states(send(undefined, [buy, sale, later]))).toEqual(["duplicate", "duplicate", "new"]);
    expect(contradicted()).toBe(false);
  });

  it("is never booked again after a person edits its row", () => {
    send([lookup()]);
    db.prepare(`UPDATE movements SET occurred_on = '2097-01-02' WHERE id IN (SELECT movement_id FROM movement_event_times WHERE message_id = ?)`).run(buy.message_id);
    expect(states(send())).toEqual(["duplicate", "duplicate"]);
  });

  it("waits for a person beside a row of its figures on another ticker that no mail is known for", () => {
    send([lookup()]);
    unknownMails();
    db.prepare(`UPDATE broker_fund_names SET symbol = 'VHBB' WHERE name = ?`).run(NAME);
    const held = send();
    expect(states(held)).toEqual(["manual", "manual"]);
    expect(held.written).toBe(0);
    expect(held.planned[0]?.detail).toMatch(/same dollars and shares on another ticker/);
  });

  it("tells its name from a reinvestment booked by its dividend, whether the two come in one send or in two", () => {
    const dividend = brokerNotification({ kind: "dividend", subject: "Recibiste un dividendo de VHBR", occurred_at: `${DAY}T14:00:00Z`, ticker: "VHBR", amount: 50, currency: "usd" });
    const learned = (sends: BrokerNotification[][]) => {
      db.exec("SAVEPOINT vitest_reinvestment");
      const planned = sends.map((batch) => states(send(undefined, batch))).at(-1);
      const name = db.prepare(`SELECT symbol, origin, (SELECT COUNT(*) FROM broker_fund_name_trades t WHERE t.fund_name_id = n.id) AS trades FROM broker_fund_names n WHERE name = ?`).get(NAME);
      db.exec("ROLLBACK TO vitest_reinvestment; RELEASE vitest_reinvestment");
      return { planned, name };
    };
    const together = learned([[dividend, buy]]);
    expect(together.name).toEqual({ symbol: "VHBR", origin: "booked_trades", trades: 1 });
    // The staged set is sent whole each time: the trade that waited comes again with its dividend.
    expect(learned([[buy], [dividend, buy]]).name).toEqual(together.name);
    expect(learned([[dividend, buy], [buy]]).name).toEqual(together.name);
  });

  it("keeps no ticker from trades on two, and asks whatever a lookup finds", async () => {
    send([lookup()], [buy]);
    forget();
    send([lookup({ listings: [listing("VHBR"), listing("VHBB")], traded: null })], [sale]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe);
    send(undefined, [sale]);
    forget();
    const later = { ...buy, message_id: "<vitest-fund-name-next@test>", occurred_at: `${DAY}T17:00:00Z`, amount: 25, units: "0.25" };
    expect(states(send([lookup()], [buy, sale, later]))).toEqual(["duplicate", "fund_name_unanswered", "duplicate"]);
    expect(stored()).toBeUndefined();
    expect(question()?.reason).toBe("booked_on_other");
  });
});

describe("a broker's read that prints the name beside another ticker", () => {
  it("raises a condition, changes nothing, and holds new trades until the person answers", async () => {
    send([lookup()], [buy]);
    catalog("VHBR");
    expect(contradicted()).toBe(false);
    db.prepare(`DELETE FROM broker_catalog_assets WHERE symbol = 'VHBR'`).run();
    catalog("VHBB");
    expect(contradicted()).toBe(true);
    expect(question()).toMatchObject({ reason: "broker_contradicts", candidates: [{ symbol: "VHBR" }, { symbol: "VHBB" }] });
    expect(states(send())).toEqual(["duplicate", "fund_name_contradicted"]);

    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBR" }, noDescribe);
    expect(contradicted()).toBe(false);
    // The same read again is what the person already answered.
    catalog("VHBB");
    expect(contradicted()).toBe(false);
    expect(states(send())).toEqual(["duplicate", "new"]);
  });

  it("ends by itself when a later read prints the ticker on file", () => {
    send([lookup()]);
    catalog("VHBB");
    expect(contradicted()).toBe(true);
    catalog("VHBR");
    expect(contradicted()).toBe(false);
  });
});

describe("a dividend mail that prints the name beside its ticker", () => {
  const paid = (ticker: string, at = "2097-03-01", o: Partial<BrokerNotification> = {}) =>
    brokerNotification({ kind: "dividend", subject: `Recibiste un dividendo de ${ticker}`, occurred_at: `${at}T14:00:00Z`, ticker, fund_name: NAME, amount: 3.4, currency: "usd", ...o });
  const dividend = paid("VHBR");
  const other = paid("VHBB", "2097-03-02");
  const positions = (symbol: string) =>
    applyBrokerPositions({ broker: "fintual", read_at: "2097-04-01T12:00:00.000Z", positions: [{ symbol, name: NAME, shares: "1" }] }, { registered: [], unregistered: [] });
  /** What the sends leave: the trades by ticker, the name's row and what is asked. */
  const endOf = (sends: BrokerNotification[][]) => {
    db.exec("SAVEPOINT vitest_dividend_names");
    for (const batch of sends) send(undefined, batch);
    const trades = db
      .prepare(
        `SELECT e.message_id, a.equity_ticker AS symbol, m.units_delta FROM movement_event_times e JOIN movements m ON m.id = e.movement_id
         JOIN accounts a ON a.id IN (m.from_account_id, m.to_account_id) WHERE a.equity_ticker LIKE 'VHB%' ORDER BY e.message_id`
      )
      .all();
    const names = db.prepare(`SELECT name_key, symbol, origin FROM broker_fund_names WHERE name = ?`).all(NAME);
    const printed = db.prepare(`SELECT name_key, symbol FROM broker_dividend_names WHERE symbol LIKE 'VHB%' ORDER BY symbol`).all();
    const end = { trades, names, printed, asks: asks(), contradicted: contradicted() };
    db.exec("ROLLBACK TO vitest_dividend_names; RELEASE vitest_dividend_names");
    return end;
  };

  it("books the trades of that name with no lookup, whichever mail comes first, and once", () => {
    const together = endOf([[dividend, buy, sale]]);
    expect(together.trades).toHaveLength(3);
    expect(together).toMatchObject({ names: [{ symbol: "VHBR", origin: "booked_trades" }], printed: [{ symbol: "VHBR" }], asks: false, contradicted: false });
    expect(endOf([[dividend], [buy, sale]])).toEqual(together);
    expect(endOf([[buy, sale], [dividend, buy, sale]])).toEqual(together);
    expect(endOf([[sale], [sale, dividend], [buy, sale, dividend], [buy, sale, dividend]])).toEqual(together);
    send(undefined, [dividend, buy, sale]);
    expect(send(undefined, [dividend, buy, sale]).written).toBe(0);
  });

  it("ends the question a waiting trade had raised", () => {
    send([lookup({ listings: [], traded: null })]);
    expect(asks()).toBe(true);
    expect(states(send(undefined, [buy, sale, dividend]))).toEqual(["creates_account", "creates_account", "creates_account"]);
    expect(asks()).toBe(false);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM broker_fund_name_questions WHERE name = ?`).get(NAME)).toEqual({ n: 0 });
  });

  it("matches the exact name only, and learns nothing from a mail that prints none", () => {
    const waits = ["fund_name_unanswered"];
    expect(states(send(undefined, [paid("VHBR", "2097-03-01", { fund_name: "Vitest Harbor" }), buy])).slice(1)).toEqual(waits);
    expect(states(send(undefined, [paid("VHBR", "2097-03-01", { fund_name: null }), buy])).slice(1)).toEqual(waits);
    // Case and spacing aside, as every name on file is compared.
    expect(states(send(undefined, [paid("VHBR", "2097-03-01", { fund_name: "VITEST  harbor pbc" }), buy])).slice(1)).toEqual(["new"]);
  });

  it("resolves nothing from two tickers, in any order, and asks with both", () => {
    const ends = [[[dividend, other, buy]], [[other], [dividend], [buy]], [[buy], [buy, dividend, other]]].map(endOf);
    for (const end of ends) expect(end).toMatchObject({ names: [], printed: [{ symbol: "VHBB" }, { symbol: "VHBR" }], contradicted: false });
    expect(states(send([lookup()], [dividend, other, buy])).slice(2)).toEqual(["fund_name_unanswered"]);
    expect(asks()).toBe(true);
    expect(question()).toMatchObject({ reason: "broker_lists_other", candidates: [{ symbol: "VHBB" }, { symbol: "VHBR" }] });
  });

  it("holds the next trade when a second ticker comes after one was booked", () => {
    send(undefined, [dividend, buy]);
    expect(states(send(undefined, [dividend, other, buy, sale]))).toEqual(["duplicate", "creates_account", "duplicate", "fund_name_contradicted"]);
    expect(contradicted()).toBe(true);
  });

  it("never changes a person's answer: says so once, outlives a broker's read, and ends with the answer", async () => {
    send([lookup({ listings: [listing("VHBR"), listing("VHBB")], traded: null })], [buy]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe);
    expect(states(send(undefined, [dividend, buy]))).toEqual(["creates_account", "fund_name_contradicted"]);
    expect(contradicted()).toBe(true);
    catalog("VHBX", "Vitest Harbor Holdings");
    expect(contradicted()).toBe(true);
    expect(question()).toMatchObject({ reason: "broker_contradicts", candidates: [{ symbol: "VHBB" }, { symbol: "VHBR" }] });
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe);
    expect(contradicted()).toBe(false);
    expect(states(send(undefined, [dividend, buy]))).toEqual(["duplicate", "creates_account"]);
    expect(contradicted()).toBe(false);
  });

  it.each([["positions", positions], ["catalog", catalog]] as const)("asks when the broker's %s print the name beside another ticker", (_name, read) => {
    read("VHBB");
    expect(states(send([lookup()], [dividend, buy]))).toEqual(["creates_account", "fund_name_unanswered"]);
    expect(question()?.candidates.map((c) => c.symbol)).toEqual(["VHBB", "VHBR"]);
    expect(asks()).toBe(true);
  });

  it("holds the next trade and asks when a later read prints the name beside the dividend's ticker and another: as when the read came first", () => {
    send(undefined, [dividend, buy]);
    catalog("VHBR");
    expect(contradicted()).toBe(false);
    catalog("VHBB");
    expect(contradicted()).toBe(true);
    expect(question()).toMatchObject({ reason: "broker_contradicts", candidates: [{ symbol: "VHBR" }, { symbol: "VHBB" }] });
    expect(states(send(undefined, [dividend, buy, sale]))).toEqual(["duplicate", "duplicate", "fund_name_contradicted"]);
  });

  it("lets the person say it is the dividend's ticker after such a read, once", async () => {
    send(undefined, [dividend, buy]);
    catalog("VHBR");
    catalog("VHBB");
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBR" }, noDescribe);
    expect(states(send(undefined, [dividend, buy, sale]))).toEqual(["duplicate", "duplicate", "new"]);
    catalog("VHBB");
    expect(contradicted()).toBe(false);
  });

  it("asks nothing of a name something else had settled before the dividend mail", () => {
    send([lookup()], [buy]);
    catalog("VHBR");
    catalog("VHBB");
    expect(states(send(undefined, [dividend, buy, sale]))).toEqual(["new", "duplicate", "new"]);
    expect(contradicted()).toBe(false);
  });

  it("books a trade once on the ticker the person gives, when its first row was a second ticker's", async () => {
    send(undefined, [dividend, buy]);
    send(undefined, [dividend, other, buy]);
    const answer = () => confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBB" }, noDescribe);
    await expect(answer()).rejects.toThrow(/1 trade\(s\) .* are booked on VHBR: delete them/);
    const row = db.prepare(`SELECT movement_id AS id FROM movement_event_times WHERE message_id = ?`).get(buy.message_id) as { id: number };
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(row.id);
    expect(states(send(undefined, [dividend, other, buy]))[2]).toBe("fund_name_contradicted");
    await answer();
    expect(contradicted()).toBe(false);
    const again = send(undefined, [dividend, other, buy]);
    expect(states(again)[2]).toBe("new");
    expect(db.prepare(`SELECT a.equity_ticker AS symbol FROM movement_event_times e JOIN movements m ON m.id = e.movement_id JOIN accounts a ON a.id = m.to_account_id WHERE e.message_id = ?`).all(buy.message_id)).toEqual([{ symbol: "VHBB" }]);
    expect(send(undefined, [dividend, other, buy]).written).toBe(0);
    expect(contradicted()).toBe(false);
  });

  it("refuses a purchase of a dividend's amount whose name the broker's read puts elsewhere", () => {
    positions("VHBB");
    const same = paid("VHBR", DAY, { amount: 50 });
    const held = send(undefined, [same, buy]);
    expect(states(held)).toEqual(["creates_account", "manual"]);
    expect(held.planned[1]?.detail).toMatch(/names VHBB but pairs by amount with a VHBR dividend/);
  });

  it("books the dividend itself the same with the name as without", () => {
    const planned = (n: BrokerNotification) => {
      db.exec("SAVEPOINT vitest_dividend_names");
      const row = send(undefined, [n]).planned[0];
      db.exec("ROLLBACK TO vitest_dividend_names; RELEASE vitest_dividend_names");
      return row;
    };
    expect(planned(dividend)).toEqual(planned({ ...dividend, fund_name: null }));
  });

  it("registers the ticker of a trade its own send teaches, also from a dividend with no amount", async () => {
    db.prepare(`DELETE FROM market_symbols WHERE ticker = 'VHBR'`).run();
    const nudge = paid("VHBR", "2097-03-01", { amount: null });
    const { registered } = await registerNotifiedFundSymbols({ broker: "fintual", notifications: [buy, nudge] }, { dryRun: false, describe: async () => FACTS });
    expect(registered).toEqual(["VHBR"]);
    expect(states(send(undefined, [buy, nudge]))).toEqual(["creates_account"]);
  });
});
