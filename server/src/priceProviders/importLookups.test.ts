import { afterEach, describe, expect, it, vi } from "vitest";
import type { InstrumentFacts } from "../marketSymbols.js";
import { importLookupWith } from "./importLookups.js";
import { ProviderNotAskedError } from "./types.js";
import { describeYahooSymbol } from "./yahoo.js";

const MINUTE = 60_000;
const FACTS = { quote_currency: "usd" } as InstrumentFacts;

describe("describeYahooSymbol", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("tells a symbol Yahoo does not have from a request nobody answered", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    await expect(describeYahooSymbol("ZZQQ")).rejects.toThrow(/Yahoo does not know ZZQQ/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    await expect(describeYahooSymbol("ZZQQ")).rejects.toThrow(ProviderNotAskedError);
    const answers = (code: string) => vi.stubGlobal("fetch", vi.fn(async () => Response.json({ chart: { result: null, error: { code, description: "said so" } } })));
    answers("Not Found");
    await expect(describeYahooSymbol("ZZQQ")).rejects.toThrow(/Yahoo does not know ZZQQ/);
    answers("internal-error");
    await expect(describeYahooSymbol("ZZQQ")).rejects.toThrow(ProviderNotAskedError);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(describeYahooSymbol("ZZQQ")).rejects.toThrow(/could not ask Yahoo about ZZQQ/);
  });
});

describe("importLookupWith", () => {
  it("asks a failed symbol again after longer and longer waits, answering with the failure meanwhile", async () => {
    let now = 0;
    const ask = vi.fn(async (): Promise<InstrumentFacts> => Promise.reject(new Error("no answer")));
    const lookup = importLookupWith(ask, () => now);
    for (; now < 24 * 60 * MINUTE; now += 5 * MINUTE) await expect(lookup("ZZQQ")).rejects.toThrow("no answer");
    // 0, 15 min, then 30 min, 1, 2, 4 and 6 h apart.
    expect(ask).toHaveBeenCalledTimes(8);
    ask.mockResolvedValue(FACTS);
    now += 6 * 60 * MINUTE;
    expect(await lookup("ZZQQ")).toBe(FACTS);
  });

  it("holds back only the symbol that failed", async () => {
    const lookup = importLookupWith(async (s) => (s === "ZZQQ" ? Promise.reject(new Error("no")) : FACTS), () => 0);
    await expect(lookup("ZZQQ")).rejects.toThrow("no");
    expect(await lookup("ZZRR")).toBe(FACTS);
  });
});
