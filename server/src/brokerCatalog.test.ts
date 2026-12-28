import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { registerNotifiedFundSymbols } from "./brokerCatalog.js";
import type { ImportLookup } from "./priceProviders/importLookups.js";
import { applyBrokerPositions, brokerSymbolForFundName } from "./brokerInstruments.js";
import { tickerFromFundName } from "./fintualEmailImport.js";
import { receiveIngest } from "./ingestHandlers.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const READ_AT = "2097-11-19T17:49:08.000Z";
const LATER = "2097-12-19T17:49:08.000Z";
const SOURCE = { channel: "web_session" as const, ref: "vitest-catalog" };

function sendCatalog(readAt: string, assets: { broker_id: string; symbol: string; name: string; buyable?: boolean }[]) {
  return receiveIngest(
    "broker.catalog",
    { broker: "fintual", read_at: readAt, assets: assets.map((a) => ({ buyable: true, ...a })) },
    { source: SOURCE }
  );
}

describe("broker catalog", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM broker_catalog_assets WHERE symbol LIKE 'VCAT%'`).run();
    db.prepare(`DELETE FROM broker_instruments WHERE symbol LIKE 'VCAT%'`).run();
  });

  it("resolves a name the account does not hold to the one symbol the catalog lists under it", () => {
    const result = sendCatalog(READ_AT, [
      { broker_id: "900001", symbol: "VCATA", name: "Vitest Catalog Holdings Inc." },
      { broker_id: "900002", symbol: "VCATB", name: "Vitest Twin Corp" },
      { broker_id: "900003", symbol: "VCATBW", name: "Vitest Twin Corp" },
    ]);
    expect(result.status).toBe("applied");
    expect(result.details).toMatchObject({ assets: 3, new_symbols: 3, renamed: 0 });
    expect(brokerSymbolForFundName("fintual", "vitest  catalog holdings inc.")).toBe("VCATA");
    expect(tickerFromFundName("Vitest Catalog Holdings Inc.")).toBe("VCATA");
    // A unit and its warrant share the name: a person decides.
    expect(brokerSymbolForFundName("fintual", "Vitest Twin Corp")).toBeNull();
    // The catalog is Fintual's: it says nothing about another broker's names.
    expect(brokerSymbolForFundName("racional", "Vitest Catalog Holdings Inc.")).toBeNull();
  });

  it("puts the positions read's own names first", () => {
    sendCatalog(READ_AT, [{ broker_id: "900011", symbol: "VCATC", name: "Vitest Held Fund" }]);
    applyBrokerPositions(
      { broker: "fintual", read_at: READ_AT, positions: [{ symbol: "VCATD", name: "Vitest Held Fund", shares: "1" }] },
      { registered: [], unregistered: [] }
    );
    expect(brokerSymbolForFundName("fintual", "Vitest Held Fund")).toBe("VCATD");
  });

  it("follows the latest name and keeps a symbol a later read no longer lists", () => {
    sendCatalog(READ_AT, [
      { broker_id: "900021", symbol: "VCATE", name: "Vitest Old Name Inc." },
      { broker_id: "900022", symbol: "VCATF", name: "Vitest Delisted Inc." },
    ]);
    const again = sendCatalog(LATER, [{ broker_id: "900021", symbol: "VCATE", name: "Vitest New Name Inc.", buyable: false }]);
    expect(again.details).toMatchObject({ assets: 1, new_symbols: 0, renamed: 1 });
    expect((again.details as { not_listed: number }).not_listed).toBeGreaterThanOrEqual(1);
    expect(brokerSymbolForFundName("fintual", "Vitest New Name Inc.")).toBe("VCATE");
    expect(brokerSymbolForFundName("fintual", "Vitest Old Name Inc.")).toBeNull();
    expect(brokerSymbolForFundName("fintual", "Vitest Delisted Inc.")).toBe("VCATF");
    const row = db.prepare(`SELECT buyable, first_seen_at, last_seen_at FROM broker_catalog_assets WHERE symbol = 'VCATE'`).get() as {
      buyable: number;
      first_seen_at: string;
      last_seen_at: string;
    };
    expect(row).toEqual({ buyable: 0, first_seen_at: READ_AT, last_seen_at: LATER });
  });

  it("writes nothing on a dry run", () => {
    receiveIngest(
      "broker.catalog",
      { broker: "fintual", read_at: READ_AT, assets: [{ broker_id: "900031", symbol: "VCATG", name: "Vitest Dry Inc.", buyable: true }] },
      { source: SOURCE, dryRun: true }
    );
    expect(brokerSymbolForFundName("fintual", "Vitest Dry Inc.")).toBeNull();
  });

  it("names, before a notifications apply, the unregistered symbol a buy's fund name resolves to", async () => {
    sendCatalog(READ_AT, [{ broker_id: "900041", symbol: "VCATH", name: "Vitest Unlisted Buy Inc." }]);
    const buy = (fund: string, ticker: string | null = null) =>
      brokerNotification({ kind: "buy", subject: `Compraste ${fund}`, occurred_at: "2097-11-20T15:00:00Z", fund_name: fund, ticker, amount: 50, units: "2", currency: "usd" });
    const plan = await registerNotifiedFundSymbols(
      {
        broker: "fintual",
        notifications: [buy("Vitest Unlisted Buy Inc."), buy("Vitest Unlisted Buy Inc."), buy("Nobody Knows This Fund"), buy("Vitest Unlisted Buy Inc.", "VCATH")],
      },
      { dryRun: true }
    );
    expect(plan).toEqual({ registered: ["VCATH"], unregistered: [] });
    // Another broker's mails are not Fintual's names.
    expect(await registerNotifiedFundSymbols({ broker: "racional", notifications: [buy("Vitest Unlisted Buy Inc.")] }, { dryRun: true })).toEqual({
      registered: [],
      unregistered: [],
    });
  });

  it("registers a stated symbol only from a buy that can be booked and a listing in the currency it paid in", async () => {
    const buy = (ticker: string, stated: { amount: number; units: string } | null) =>
      brokerNotification({ kind: "buy", subject: `Invertiste en Vitest (${ticker})`, occurred_at: "2097-11-20T15:00:00Z", ticker, currency: "usd", ...stated });
    const asked: string[] = [];
    const describe = async (symbol: string) => {
      asked.push(symbol);
      return { quote_currency: symbol === "VCATCLP" ? "clp" : "usd", market_kind: "nyse" as const, exchange: null, name: null, instrument_type: null, display_symbol: symbol };
    };
    const full = { amount: 50, units: "2" };
    try {
      const out = await registerNotifiedFundSymbols(
        { broker: "racional", notifications: [buy("VCATUSD", full), buy("VCATCLP", full), buy("VCATNONE", null)] },
        { dryRun: false, describe }
      );
      expect(asked).toEqual(["VCATUSD", "VCATCLP"]);
      expect(out).toEqual({ registered: ["VCATUSD"], unregistered: [{ symbol: "VCATCLP", error: expect.stringMatching(/quoted in clp and the mail paid in usd/) }] });
      expect(db.prepare(`SELECT ticker FROM market_symbols WHERE ticker LIKE 'VCAT%'`).all()).toEqual([{ ticker: "VCATUSD" }]);
    } finally {
      db.prepare(`DELETE FROM market_symbols WHERE ticker LIKE 'VCAT%'`).run();
    }
  });

  it("registers, from the same mail sent again, the symbol whose first lookup nobody answered", async () => {
    const buy = brokerNotification({ kind: "buy", subject: "Invertiste en Vitest (VCATLATE)", occurred_at: "2097-11-20T15:00:00Z", ticker: "VCATLATE", currency: "usd", amount: 50, units: "2" });
    const send = (describe: ImportLookup) => registerNotifiedFundSymbols({ broker: "racional", notifications: [buy] }, { dryRun: false, describe });
    try {
      expect(await send(async () => Promise.reject(new Error("could not ask")))).toMatchObject({ registered: [], unregistered: [{ symbol: "VCATLATE" }] });
      expect(db.prepare(`SELECT 1 FROM market_symbols WHERE ticker = 'VCATLATE'`).get()).toBeUndefined();
      const facts = { quote_currency: "usd", market_kind: "nyse" as const, exchange: null, name: null, instrument_type: null, display_symbol: "VCATLATE" };
      expect(await send(async () => facts)).toEqual({ registered: ["VCATLATE"], unregistered: [] });
    } finally {
      db.prepare(`DELETE FROM market_symbols WHERE ticker = 'VCATLATE'`).run();
    }
  });
});
