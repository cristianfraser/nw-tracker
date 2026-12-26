/**
 * Which ticker a trade mail's company name is (`brokerFundNames.ts`): settled from one certain listing,
 * asked otherwise, answered once, never changed by a read. Rolled back; invented companies on days of 2097.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrokerFundNameLookup } from "nw-tracker-contracts";
import { appMessagesAttention, hasOpenAppMessage } from "./appMessages.js";
import { registerNotifiedFundSymbols } from "./brokerCatalog.js";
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
const listing = (symbol: string, name = "Vitest Harbor, Inc.", venue: "us_exchange" | "us_otc" = "us_exchange") => ({ symbol, names: [name], exchange: "NMS", venue });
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
      { symbol: "VHBR", origin: "public_lookup", evidence: { listing_name: "Vitest Harbor, Inc.", day: DAY, price: 100.8, low: 98, high: 101 } },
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
    expect(question()).toMatchObject({ reason: "broker_lists_other", candidates: [{ symbol: "VHBB" }, { symbol: "VHBR", name: "Vitest Harbor, Inc." }] });
  });

  it("asks when the lookup fails, tries again, and ends the question once a later lookup settles it", () => {
    const failedAt = (at: Date) => send([{ ...lookup(), looked_up_at: at.toISOString(), result: { status: "failed", error: "HTTP 500" } }]).planned[0]?.unknown_fund?.lookup_due;
    expect(failedAt(new Date())).toBe(false);
    expect(failedAt(new Date(Date.now() - 2 * 3_600_000))).toBe(true);
    expect(asks()).toBe(true);
    expect(states(send([lookup()]))).toEqual(["creates_account", "creates_account"]);
    expect(asks()).toBe(false);
  });

  it("plans each trade on the day its price is held to: the one the feeder reads prices for", () => {
    // Past midnight in UTC, still the evening of the 13th in Chile.
    const late = { ...sale, occurred_at: "2097-03-14T01:00:00Z" };
    const { planned } = send(undefined, [buy, late]);
    expect(planned.map((r) => r.occurred_on)).toEqual([DAY, DAY]);
    const days = [{ day: requireAt(planned, 1, "the late sale").occurred_on, low: 98, high: 101 }];
    expect(states(send([lookup({ traded: { symbol: "VHBR", currency: "usd", days } })], [buy, late]))).toEqual(["creates_account", "creates_account"]);
  });

  it("asks again for a trade on file whose name is no longer known, and never books it twice", async () => {
    send([lookup()]);
    db.prepare(`DELETE FROM broker_fund_names WHERE broker = 'fintual' AND name = ?`).run(NAME);
    const unknown = send([lookup({ traded: null })]);
    expect(states(unknown)).toEqual(["fund_name_unanswered", "fund_name_unanswered"]);
    await confirmBrokerFundName({ broker: "fintual", name: NAME, symbol: "VHBR" }, noDescribe);
    expect(states(send())).toEqual(["duplicate", "duplicate"]);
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
