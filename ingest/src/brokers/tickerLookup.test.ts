import { describe, expect, it } from "vitest";
import { brokerFundNameLookupSchema, FUND_NAME_LISTINGS_MAX, type BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { fundNamesToLookUp, listingsFromSearch, lookUpFundName, tradedOnDays } from "./tickerLookup.js";

const NAME = "Vitest Harbor PBC";
const quote = (symbol: string, exchange: string, longname?: string, quoteType = "EQUITY") => ({ symbol, exchange, quoteType, longname, shortname: longname });
const SEARCH = { quotes: [quote("VHBR", "NMS", "Vitest Harbor, PBC"), quote("VHBR.SW", "EBS", "Vitest Harbor, PBC"), quote("VHBR=F", "CME", "Vitest Harbor", "FUTURE"), quote("VHBH", "PNK", "Vitest Harbor Holdings")] };

const at = (iso: string) => Date.parse(iso) / 1000;
/** Two sessions of 09:30 New York, then a 3:1 split: Yahoo's prices are already divided by it. */
const CHART = {
  chart: {
    result: [
      {
        meta: { currency: "USD", exchangeTimezoneName: "America/New_York" },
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

  it("says when the answer came full: it may have left a listing out", () => {
    expect(listingsFromSearch({ quotes: Array.from({ length: FUND_NAME_LISTINGS_MAX }, () => quote("X", "EBS")) }).complete).toBe(false);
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
  const reading = (search: unknown) => {
    const asked: string[] = [];
    return { asked, read: async (url: string) => (asked.push(url), url.includes("/search?") ? search : CHART) };
  };

  it("reads the prices of the one listing of that name", async () => {
    const { asked, read } = reading(SEARCH);
    const lookup = brokerFundNameLookupSchema.parse(await lookUpFundName(NAME, ["2026-02-24"], read));
    expect(lookup.result).toMatchObject({ status: "answered", traded: { symbol: "VHBR", days: [{ day: "2026-02-24" }] } });
    expect(asked[1]).toContain(`/chart/VHBR?period1=${at("2026-02-24T00:00:00Z")}&`);
  });

  it("asks for no prices when no listing, or more than one, has the name", async () => {
    const two = reading({ quotes: [...SEARCH.quotes, quote("VHBB", "NYQ", "Vitest Harbor PBC")] });
    expect((await lookUpFundName(NAME, ["2026-02-24"], two.read)).result).toMatchObject({ traded: null });
    const none = reading(SEARCH);
    expect((await lookUpFundName("Vitest Harbor Group", ["2026-02-24"], none.read)).result).toMatchObject({ traded: null });
    expect([two.asked.length, none.asked.length]).toEqual([1, 1]);
  });

  it("is a failed lookup when an answer is not one the kind takes", async () => {
    const { read } = reading({ quotes: [quote("VHBR*", "NMS", NAME)] });
    expect((await lookUpFundName("Vitest Other", ["2026-02-24"], read)).result.status).toBe("failed");
  });

  it("reports a failed read instead of throwing", async () => {
    const lookup = await lookUpFundName(NAME, ["2026-02-24"], async () => Promise.reject(new Error("Yahoo answered HTTP 500")));
    expect(brokerFundNameLookupSchema.parse(lookup).result).toEqual({ status: "failed", error: "Yahoo answered HTTP 500" });
  });
});

it("fundNamesToLookUp takes each name once with its trades' days, and leaves out one already asked", () => {
  const row = (name: string, occurred_on: string, lookup_due: boolean) => ({ occurred_on, unknown_fund: { name, price: 1, lookup_due } }) as BrokerNotificationPlanRow;
  const names = fundNamesToLookUp([row("A", "2026-02-20", true), row("A", "2026-02-24", true), row("A", "2026-02-24", true), row("B", "2026-02-24", false)]);
  expect([...names]).toEqual([["A", ["2026-02-20", "2026-02-24"]]]);
});
