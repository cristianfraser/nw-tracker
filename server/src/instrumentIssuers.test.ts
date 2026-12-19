import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { instrumentIssuer, instrumentIssuers, setInstrumentIssuer } from "./instrumentIssuers.js";

const TICKER = "ZZDJTEST";

declareTestInstrument(TICKER);

afterAll(() => {
  db.prepare(`DELETE FROM instrument_issuers WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
});

describe("instrument issuers", () => {
  it("has none until set, then upserts a trimmed address", () => {
    expect(instrumentIssuer(TICKER)).toBeNull();
    const first = setInstrumentIssuer(TICKER.toLowerCase(), " 1 Main St ", " Springfield ");
    expect(first.before).toBeNull();
    expect(first.after).toEqual({ ticker: TICKER, domicile: "1 Main St", city: "Springfield" });
    const second = setInstrumentIssuer(TICKER, "2 Main St", "Shelbyville");
    expect(second.before).toEqual(first.after);
    expect(instrumentIssuer(TICKER)).toEqual({ ticker: TICKER, domicile: "2 Main St", city: "Shelbyville" });
    expect([...instrumentIssuers([TICKER, "ZZNOPE"]).keys()]).toEqual([TICKER]);
  });

  it("refuses an unregistered ticker and text the 1929 file cannot carry, naming the field", () => {
    expect(() => setInstrumentIssuer("ZZNOPE", "a", "b")).toThrow(/not registered/);
    expect(() => setInstrumentIssuer(TICKER, "  ", "b")).toThrow(/domicile is empty/);
    expect(() => setInstrumentIssuer(TICKER, "a", "Zürich")).toThrow(/city .*ASCII/);
    expect(() => setInstrumentIssuer(TICKER, "a;b", "c")).toThrow(/domicile .*«;»/);
  });
});
