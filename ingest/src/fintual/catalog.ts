/**
 * Every asset Fintual's stock market offers, read through the search its assets page sends
 * (`StocksSearchAssets` over `/gql/`, https://fintual.cl/f/stocks/assets-market/). The search has
 * no listing mode: an empty search answers nothing and one search answers at most 250 assets (the
 * page asks 200; above 250 the server refuses). So the catalog is enumerated by prefix: every one-
 * character search of [a-z0-9], and every search that came back full is expanded by one more
 * character, down to {@link MAX_PREFIX_LENGTH}. The match is fuzzy («corpa» finds «Corp …»), so a
 * few long prefixes stay full; on 2026-12-21 the walk made 1 692 calls and found 15 181 assets, and
 * 250 searches it never made (punctuation, common words, random strings) found none it had missed.
 */
import { z } from "zod";
import { fintualGql } from "./gql.js";

export const FINTUAL_CATALOG_REFERER = "https://fintual.cl/f/stocks/assets-market/";

const SEARCH_QUERY = `query StocksSearchAssets($search: String!, $limit: Int) {
  tailormadeSearchAssets(search: $search, limit: $limit) {
    assets { id name symbol recentlyAdded subscribable buyable __typename }
    __typename
  }
}`;

/** The most one search answers (the server refuses a larger `limit`). */
export const SEARCH_LIMIT = 250;
export const MAX_PREFIX_LENGTH = 5;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export type CatalogAsset = { broker_id: string; symbol: string; name: string; buyable: boolean };

const searchAnswerSchema = z.object({
  tailormadeSearchAssets: z.object({
    assets: z.array(
      z.object({
        id: z.string().regex(/^\d+$/),
        name: z.string(),
        symbol: z.string().min(1),
        buyable: z.boolean(),
      })
    ),
  }),
});

/** The assets of one search answer; any other shape throws. */
export function decodeSearchAnswer(data: unknown, search: string): CatalogAsset[] {
  const parsed = searchAnswerSchema.safeParse(data);
  if (!parsed.success) throw new Error(`Fintual StocksSearchAssets «${search}»: unexpected answer shape: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data.tailormadeSearchAssets.assets.map((a) => ({ broker_id: a.id, symbol: a.symbol.trim(), name: a.name.trim(), buyable: a.buyable }));
}

export type CatalogSearch = (search: string) => Promise<CatalogAsset[]>;

/** One search against Fintual, with the session cookie. */
export function fintualCatalogSearch(cookie?: string): CatalogSearch {
  return async (search) =>
    decodeSearchAnswer(
      await fintualGql("StocksSearchAssets", SEARCH_QUERY, { search, limit: SEARCH_LIMIT }, { referer: FINTUAL_CATALOG_REFERER, ...(cookie ? { cookie } : {}) }),
      search
    );
}

export type CatalogCrawl = { assets: CatalogAsset[]; calls: number; capped: string[] };

/**
 * Walks the prefixes, `concurrency` searches at a time, waiting `pauseMs` after each. An asset
 * listed twice under one id must read the same; two ids under one symbol throw (the server keys
 * the catalog by symbol).
 */
export async function crawlCatalog(
  search: CatalogSearch,
  opts: { concurrency: number; pauseMs: number; alphabet?: string; maxPrefixLength?: number }
): Promise<CatalogCrawl> {
  const alphabet = opts.alphabet ?? ALPHABET;
  const maxLen = opts.maxPrefixLength ?? MAX_PREFIX_LENGTH;
  const byId = new Map<string, CatalogAsset>();
  const capped: string[] = [];
  const queue = [...alphabet];
  let calls = 0;
  const worker = async (): Promise<void> => {
    for (let prefix = queue.shift(); prefix !== undefined; prefix = queue.shift()) {
      const found = await search(prefix);
      calls += 1;
      for (const a of found) {
        const seen = byId.get(a.broker_id);
        if (seen && (seen.symbol !== a.symbol || seen.name !== a.name || seen.buyable !== a.buyable)) {
          throw new Error(`Fintual catalog: asset ${a.broker_id} read as ${seen.symbol} «${seen.name}» and as ${a.symbol} «${a.name}» in one walk`);
        }
        byId.set(a.broker_id, a);
      }
      if (found.length >= SEARCH_LIMIT) {
        if (prefix.length < maxLen) queue.push(...[...alphabet].map((c) => prefix + c));
        else capped.push(prefix);
      }
      if (opts.pauseMs > 0) await new Promise((r) => setTimeout(r, opts.pauseMs));
    }
  };
  // Workers that find the queue empty stop; a full answer refills it while another still runs,
  // so the walk loops until a round leaves nothing queued.
  while (queue.length > 0) await Promise.all(Array.from({ length: opts.concurrency }, worker));
  const bySymbol = new Map<string, CatalogAsset>();
  for (const a of byId.values()) {
    const other = bySymbol.get(a.symbol);
    if (other) throw new Error(`Fintual catalog: symbol ${a.symbol} names assets ${other.broker_id} and ${a.broker_id}`);
    bySymbol.set(a.symbol, a);
  }
  return { assets: [...bySymbol.values()].sort((x, y) => (x.symbol < y.symbol ? -1 : x.symbol > y.symbol ? 1 : 0)), calls, capped: capped.sort() };
}
