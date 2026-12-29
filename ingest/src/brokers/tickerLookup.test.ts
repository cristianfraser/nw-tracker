import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brokerFundNameLookupSchema, type BrokerFundNameLookup, type BrokerNotificationPlanRow, type BrokerNotificationsApplyDetails, type BrokerNotificationsPayload } from "nw-tracker-contracts";
import { AnswerNotKeptError } from "../paths.js";
import { listingsFromSearch, LOOKUPS_PER_IMPORT, lookUpFundName, sendAskingYahoo, tradedOnDays } from "./tickerLookup.js";

const NAME = "Vitest Harbor PBC";
const quote = (symbol: string, exchange: string, longname?: string, quoteType = "EQUITY") => ({ symbol, exchange, quoteType, longname, shortname: longname });
const SEARCH = { quotes: [quote("VHBR", "NMS", "Vitest Harbor, PBC"), quote("VHBR.SW", "EBS", "Vitest Harbor, PBC"), quote("VHBR=F", "CME", "Vitest Harbor", "FUTURE"), quote("VHBH", "PNK", "Vitest Harbor Holdings")] };

const at = (iso: string) => Date.parse(iso) / 1000;
/** Two sessions of 09:30 New York, then a 3:1 split: Yahoo's prices are already divided by it. */
const CHART = {
  chart: {
    result: [
      {
        meta: { symbol: "VHBR", currency: "USD", exchangeTimezoneName: "America/New_York" },
        timestamp: [at("2026-02-20T14:30:00Z"), at("2026-02-23T14:30:00Z"), at("2026-02-24T14:30:00Z")],
        indicators: { quote: [{ low: [58, null, 59], high: [60, 61, 62] }] },
        events: { splits: { "1": { date: at("2026-02-24T14:30:00Z"), numerator: 3, denominator: 1 } } },
      },
    ],
  },
};

describe("listingsFromSearch", () => {
  it("keeps the US shares and funds, over-the-counter ones marked", () => {
    expect(listingsFromSearch(SEARCH)).toEqual({
      complete: true,
      listings: [
        { symbol: "VHBR", names: ["Vitest Harbor, PBC"], exchange: "NMS", venue: "us_exchange" },
        { symbol: "VHBH", names: ["Vitest Harbor Holdings"], exchange: "PNK", venue: "us_otc" },
      ],
    });
  });

  it.each<[string, unknown[]]>([
    ["came full", Array.from({ length: 7 }, () => quote("VHBR.SW", "EBS", NAME))],
    ["lists a US symbol on a venue not known here", [quote("VHBR", "NMS", NAME), quote("VHBN", "XYZ", NAME)]],
    ["states no full name", [quote("VHBR", "NMS")]],
  ])("proves nothing alone when it %s", (_why, quotes) => {
    expect(listingsFromSearch({ quotes }).complete).toBe(false);
  });
});

describe("tradedOnDays", () => {
  it("states each day at its own prices, later splits undone, and leaves out a day with no range", () => {
    expect(tradedOnDays("VHBR", CHART, ["2026-02-20", "2026-02-21", "2026-02-23", "2026-02-24"])).toEqual({
      symbol: "VHBR",
      currency: "usd",
      days: [
        { day: "2026-02-20", low: 174, high: 180 },
        { day: "2026-02-24", low: 59, high: 62 },
      ],
    });
  });
});

describe("lookUpFundName", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fund-names-"));
    vi.stubEnv("CFRASER_CSV_DIR", root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const live = (read: (url: string) => Promise<unknown>) => ({ stored: false, read });
  const stored = live(() => Promise.reject(new Error("Yahoo was asked")));
  stored.stored = true;

  const reading = (search: unknown) => {
    const asked: string[] = [];
    return { asked, read: async (url: string) => (asked.push(url), url.includes("/search?") ? search : CHART) };
  };

  it("reads the prices of the one listing of that name", async () => {
    const { asked, read } = reading(SEARCH);
    const lookup = brokerFundNameLookupSchema.parse(await lookUpFundName(NAME, ["2026-02-24"], live(read)));
    expect(lookup.result).toMatchObject({ status: "answered", traded: { symbol: "VHBR", days: [{ day: "2026-02-24" }] } });
    expect(asked[1]).toContain(`/chart/VHBR?period1=${at("2026-02-24T00:00:00Z")}&`);
  });

  it("asks for no prices when no listing, or more than one, has the name", async () => {
    const two = reading({ quotes: [...SEARCH.quotes, quote("VHBB", "NYQ", "Vitest Harbor PBC Class B")] });
    expect((await lookUpFundName(NAME, ["2026-02-24"], live(two.read))).result).toMatchObject({ traded: null });
    const none = reading(SEARCH);
    expect((await lookUpFundName("Vitest Harbor Group", ["2026-02-24"], live(none.read))).result).toMatchObject({ traded: null });
    expect([two.asked.length, none.asked.length]).toEqual([1, 1]);
  });

  it.each<[string, unknown]>([
    ["is not one the kind takes", { quotes: [quote("VHBR*", "NMS", NAME)] }],
    ["names its parts otherwise", { quotes: [{ ticker: "VHBR", type: "EQUITY", market: "NMS", longname: NAME }] }],
    ["has no quotes", { finance: { error: "x" } }],
    ["is of another symbol's chart", { quotes: [quote("VHBQ", "NMS", NAME)] }],
  ])("is a failed lookup when an answer %s", async (_why, search) => {
    expect((await lookUpFundName(NAME, ["2026-02-24"], live(reading(search).read))).result.status).toBe("failed");
  });

  it("reports a failed read instead of throwing", async () => {
    const lookup = await lookUpFundName(NAME, ["2026-02-24"], live(async () => Promise.reject(new Error("Yahoo answered HTTP 500"))));
    expect(brokerFundNameLookupSchema.parse(lookup).result).toEqual({ status: "failed", error: "Yahoo answered HTTP 500" });
  });

  it("throws when the answer cannot be kept: that is no lookup Yahoo failed", async () => {
    fs.writeFileSync(path.join(root, "fund-name-readings"), "a file where the folder goes");
    await expect(lookUpFundName(NAME, ["2026-02-24"], live(reading(SEARCH).read))).rejects.toThrow(AnswerNotKeptError);
  });

  it("answers the same from the file the lookup left, at the time it was made", async () => {
    const lookup = await lookUpFundName(NAME, ["2026-02-20", "2026-02-24"], live(reading(SEARCH).read));
    expect(lookup.result.status).toBe("answered");
    expect(await lookUpFundName(NAME, ["2026-02-20", "2026-02-24"], stored)).toEqual(lookup);
    // A day the kept prices do not reach is missing, not made up.
    expect((await lookUpFundName(NAME, ["2026-03-10"], stored)).result).toMatchObject({ traded: { days: [] } });
  });

  it("fails for a name nobody looked up, or whose prices were never read", async () => {
    await lookUpFundName(NAME, ["2026-02-24"], live((url) => (url.includes("/search?") ? Promise.resolve(SEARCH) : Promise.reject(new Error("Yahoo answered HTTP 500")))));
    for (const name of [NAME, "Vitest Harbor-PBC"]) expect((await lookUpFundName(name, ["2026-02-24"], stored)).result).toMatchObject({ status: "failed", error: expect.stringContaining("no earlier lookup") });
  });
});

describe("sendAskingYahoo", () => {
  const row = (name: string, occurred_on: string, lookup_due: boolean) => ({ occurred_on, unknown_fund: { name, price: 1, lookup_due } }) as BrokerNotificationPlanRow;
  const answered = (name: string): BrokerFundNameLookup => ({ name, looked_up_at: "2026-02-25T12:00:00.000Z", result: { status: "answered", complete: true, listings: [], traded: null } });
  const run = async (planned: BrokerNotificationPlanRow[], lookUp = async (name: string) => answered(name), list?: { wanted: boolean; coming: boolean }) => {
    const mails: BrokerNotificationsPayload = { broker: "fintual", notifications: [], unclassified: [] };
    const sent: BrokerFundNameLookup[][] = [];
    const asked: [string, readonly string[]][] = [];
    const out = await sendAskingYahoo(
      mails,
      async ({ fund_name_lookups }) => {
        sent.push(fund_name_lookups ?? []);
        return { broker: "fintual", planned, written: sent.length, ...(list?.wanted ? { listed_trades_wanted: true } : {}) } as unknown as BrokerNotificationsApplyDetails;
      },
      async (name, days) => (asked.push([name, days]), lookUp(name)),
      () => list?.coming ?? false
    );
    return { sent, asked, out };
  };

  it("sends once when no name is to be looked up", async () => {
    const { sent, asked, out } = await run([row("B", "2026-02-24", false)]);
    expect([sent, asked, out.second]).toEqual([[[]], [], null]);
  });

  it("looks each name up once with its trades' days, and sends the mails again with the answers", async () => {
    const { sent, asked, out } = await run([row("A", "2026-02-20", true), row("A", "2026-02-24", true), row("A", "2026-02-24", true), row("B", "2026-02-24", false)]);
    expect(asked).toEqual([["A", ["2026-02-20", "2026-02-24"]]]);
    expect(sent).toEqual([[], [answered("A")]]);
    expect([out.first.written, out.second?.details.written]).toEqual([1, 2]);
  });

  it("looks nothing up while the broker's own list is wanted and on its way", async () => {
    const due = [row("A", "2026-02-20", true)];
    const held = await run(due, undefined, { wanted: true, coming: true });
    expect([held.asked, held.sent, held.out.second]).toEqual([[], [[]], null]);
    expect((await run(due, undefined, { wanted: true, coming: false })).asked).toHaveLength(1);
    expect((await run(due, undefined, { wanted: false, coming: true })).asked).toHaveLength(1);
  });

  it("stops at a lookup that failed, and at the most names of one import", async () => {
    const many = Array.from({ length: LOOKUPS_PER_IMPORT + 3 }, (_, i) => row(`N${i}`, "2026-02-24", true));
    expect((await run(many)).asked).toHaveLength(LOOKUPS_PER_IMPORT);
    const refused = await run(many, async (name) => ({ ...answered(name), result: { status: "failed", error: "Yahoo answered HTTP 429" } }));
    expect(refused.asked).toHaveLength(1);
    expect(refused.sent[1]).toHaveLength(1);
  });
});
