import { describe, expect, it } from "vitest";
import { type CatalogAsset, crawlCatalog, decodeSearchAnswer, SEARCH_LIMIT } from "./catalog.js";

/** A fake Fintual search over `assets`: substring match on name or symbol, at most SEARCH_LIMIT. */
function fakeSearch(assets: CatalogAsset[], asked: string[] = []) {
  return async (q: string): Promise<CatalogAsset[]> => {
    asked.push(q);
    return assets.filter((a) => a.name.toLowerCase().includes(q) || a.symbol.toLowerCase().includes(q)).slice(0, SEARCH_LIMIT);
  };
}

const asset = (i: number, name: string): CatalogAsset => ({ broker_id: String(i), symbol: `S${i}`, name, buyable: true });

describe("Fintual catalog crawl", () => {
  it("expands every full answer by one character until each prefix fits", async () => {
    // 300 «ab…» names fill the «a» and «ab» searches; each «abN» is small.
    const many = Array.from({ length: 300 }, (_, i) => asset(i + 1, `ab${i % 10} company ${i}`));
    const few = [asset(1001, "zeta"), asset(1002, "beta")];
    const asked: string[] = [];
    const crawl = await crawlCatalog(fakeSearch([...many, ...few], asked), { concurrency: 2, pauseMs: 0, alphabet: "abz0123456789", maxPrefixLength: 3 });
    expect(crawl.assets).toHaveLength(302);
    expect(asked).toContain("ab");
    expect(asked).toContain("ab7");
    expect(asked).not.toContain("z0");
    expect(crawl.calls).toBe(asked.length);
    expect(crawl.capped).toEqual([]);
    expect(crawl.assets.map((a) => a.symbol)).toEqual([...crawl.assets.map((a) => a.symbol)].sort());
  });

  it("lists the prefixes still full at the longest length", async () => {
    const many = Array.from({ length: 300 }, (_, i) => asset(i + 1, `aaa ${i}`));
    const crawl = await crawlCatalog(fakeSearch(many), { concurrency: 1, pauseMs: 0, alphabet: "a", maxPrefixLength: 2 });
    expect(crawl.capped).toEqual(["aa"]);
    expect(crawl.assets).toHaveLength(SEARCH_LIMIT);
  });

  it("throws when two assets share a symbol", async () => {
    const twins = [asset(1, "alpha"), { ...asset(2, "alpha two"), symbol: "S1" }];
    await expect(crawlCatalog(fakeSearch(twins), { concurrency: 1, pauseMs: 0, alphabet: "a" })).rejects.toThrow(/symbol S1 names assets/);
  });

  it("decodes the search answer and refuses another shape", () => {
    const data = { tailormadeSearchAssets: { assets: [{ id: "42", name: " Example Corp ", symbol: "EXMP", recentlyAdded: false, subscribable: false, buyable: true, __typename: "ProviderAsset" }] } };
    expect(decodeSearchAnswer(data, "e")).toEqual([{ broker_id: "42", symbol: "EXMP", name: "Example Corp", buyable: true }]);
    expect(() => decodeSearchAnswer({ tailormadeSearchAssets: null }, "e")).toThrow(/unexpected answer shape/);
  });
});
