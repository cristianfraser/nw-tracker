import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionMarket } from "nw-tracker-contracts";

export type { SessionMarket };

/**
 * Which live inputs a cached aggregate read, so a live-quote tick drops only the aggregates that
 * read a price it moved (`invalidateMarketDataAggregations` in `cacheRegistry.ts`).
 *
 * A live tick writes `live_market_quotes` only. Every reader of that table, and every gate that
 * decides whether to read it, reports here: an equity / crypto ticker
 * (`shouldUseLiveEquityQuote`, `equityHeldSessionQuote`, `getLatestLiveEquityQuoteRow`) or a
 * live exchange rate, named by its pair key (`USD_CLP` — `shouldUseLivePairQuote`,
 * `getLatestLiveFxQuoteRow`, the observado window average —, `EUR_USD`, …: `fxLive.ts`).
 * A gate reports even when it decides against the live row: an aggregate built before the open
 * read the stored close, and must go when the first tick of the session moves the price. The
 * same holds for every switch decided by the clock or the sync state (a session, a publish
 * hour, a holiday hold, a settled cuota): it reports what it would read whatever it decides —
 * the Risky Norris proxy gate did not, and the APV accounts read the pre-open cuota all session
 * (2026-11-02).
 *
 * The dashboard's sync dimming (`stale_dimming`) is an input of its own: it turns at a publish
 * hour without any price moving, so its readers report `noteSyncDimmingRead` and a change of the
 * dimmed set drops them (`syncDimmingWatch.ts`).
 *
 * Each cache entry (and each live-tier memo) builds inside its own node; a lookup links the
 * entry's node into the node of whatever is being built around it, hit or miss, so an aggregate
 * depends on everything its cached parts read. Nodes are linked, not copied: a part still being
 * built (a promise in flight) adds its reads later and the parent sees them.
 *
 * The off-hours setting (docs/off-hours-prices-plan.md) is an input too: a NYSE stock's today
 * price reads it (`noteOffHoursModeRead`, the `$mode` token), and while it would pick the
 * off-hours price (the regular session closed) the cache keys carry a variant suffix
 * (`cacheKeyVariantSuffix`), so the two modes are two entries and a switch drops nothing.
 *
 * A market's live day anchor (docs/history/live-day-anchor-plan.md) is an input too: the start of an
 * account's live day rolls at its market's regular open, so a reader of the anchor reports
 * `noteDayAnchorRead(market)` (the `$anchor:<market>` token) and the open's move drops it.
 *
 * A leaf module: the quote readers import it without pulling the cache in.
 */
export type CacheDepNode = {
  tickers: Set<string>;
  /** Pair keys of the live rates read (`USD_CLP`, `EUR_USD`). */
  fx: Set<string>;
  syncDimming: boolean;
  /** Read the off-hours setting (a NYSE stock's today price). */
  mode: boolean;
  /** Markets whose live day anchor was read. */
  anchors: Set<SessionMarket>;
  children: Set<CacheDepNode>;
};

/** What a live-quote poll moved: tickers as stored (upper case) and the pair keys of the rates that moved. */
export type LiveQuoteMoves = {
  tickers: ReadonlySet<string>;
  fx: ReadonlySet<string>;
  syncDimming?: boolean;
  /** The off-hours setting switched. */
  mode?: boolean;
  /** Markets whose live day anchor rolled (their regular open). */
  anchors?: ReadonlySet<SessionMarket>;
};

const storage = new AsyncLocalStorage<CacheDepNode>();

export function newCacheDepNode(): CacheDepNode {
  return { tickers: new Set(), fx: new Set(), syncDimming: false, mode: false, anchors: new Set(), children: new Set() };
}

/** Run `fn` with `node` collecting the live inputs it reads (async continuations included). */
export function runInCacheDepNode<T>(node: CacheDepNode, fn: () => T): T {
  return storage.run(node, fn);
}

/** The entry being built around this call reads `child`'s inputs too. */
export function linkCacheDepNode(child: CacheDepNode): void {
  const parent = storage.getStore();
  if (parent && parent !== child) parent.children.add(child);
}

export function noteLiveTickerRead(ticker: string): void {
  storage.getStore()?.tickers.add(ticker.toUpperCase());
}

/** The build read (or decided whether to read) the live rate of `pairKey` (`USD_CLP`, `EUR_USD`). */
export function noteLiveFxRead(pairKey: string): void {
  storage.getStore()?.fx.add(pairKey);
}

/** The build read which accounts the dashboard dims (`syncStatusPayload().stale_dimming`). */
export function noteSyncDimmingRead(): void {
  const node = storage.getStore();
  if (node) node.syncDimming = true;
}

/** The build read the off-hours setting (`offHoursPricesEnabled`, through a NYSE stock's today price). */
export function noteOffHoursModeRead(): void {
  const node = storage.getStore();
  if (node) node.mode = true;
}

/** The build read the live day anchor of `market` (`liveDayAnchor.ts`), which rolls at the market's regular open. */
export function noteDayAnchorRead(market: SessionMarket): void {
  storage.getStore()?.anchors.add(market);
}

let keyVariantProvider: () => string = () => "";

/**
 * Who decides the cache key variant (`offHoursPrices.ts` registers itself at load): a suffix
 * appended to the key of every entry a live tick can reach, empty when every mode reads the same
 * figures. A setting switch then reads other keys instead of dropping entries.
 */
export function setCacheKeyVariantProvider(provider: () => string): void {
  keyVariantProvider = provider;
}

let keyVariantPinner: <T>(suffix: string, fn: () => T) => T = (_suffix, fn) => fn();

/**
 * Who pins a build to the variant its key was looked up under (`offHoursPrices.ts` registers
 * itself at load), so a build that crosses a session edge or a setting switch reads the mode its
 * key names, never the one in force when a price is read.
 */
export function setCacheKeyVariantPinner(pinner: <T>(suffix: string, fn: () => T) => T): void {
  keyVariantPinner = pinner;
}

/** Run `fn` (a cache build) pinned to the variant `suffix` names. */
export function runInCacheKeyVariant<T>(suffix: string, fn: () => T): T {
  return keyVariantPinner(suffix, fn);
}

/** The suffix for keys looked up now (`""`, or `|oh:1` while off-hours prices are selected and the NYSE session is closed). */
export function cacheKeyVariantSuffix(): string {
  return keyVariantProvider();
}

/** Whether `node` (or anything linked under it) read an input `moves` changed. */
export function cacheDepNodeAffected(
  node: CacheDepNode,
  moves: LiveQuoteMoves,
  memo: Map<CacheDepNode, boolean>
): boolean {
  const known = memo.get(node);
  if (known !== undefined) return known;
  // Iterative walk; a node is marked unaffected while on the stack, so a cycle cannot loop.
  const stack: { node: CacheDepNode; children: Iterator<CacheDepNode> }[] = [];
  const enter = (n: CacheDepNode): boolean => {
    if (directlyAffected(n, moves)) {
      memo.set(n, true);
      return true;
    }
    memo.set(n, false);
    stack.push({ node: n, children: n.children.values() });
    return false;
  };
  if (enter(node)) return true;
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const next = top.children.next();
    if (next.done) {
      stack.pop();
      continue;
    }
    const child = next.value;
    const childKnown = memo.get(child);
    const affected = childKnown !== undefined ? childKnown : enter(child);
    if (affected) {
      // Everything on the stack contains this child.
      for (const frame of stack) memo.set(frame.node, true);
      return true;
    }
  }
  return false;
}

function directlyAffected(node: CacheDepNode, moves: LiveQuoteMoves): boolean {
  for (const p of node.fx) if (moves.fx.has(p)) return true;
  if (moves.syncDimming && node.syncDimming) return true;
  if (moves.mode && node.mode) return true;
  if (moves.anchors) for (const m of node.anchors) if (moves.anchors.has(m)) return true;
  for (const t of node.tickers) if (moves.tickers.has(t)) return true;
  return false;
}

const EVERY_LIVE_INPUT: LiveQuoteMoves = {
  tickers: { has: () => true } as unknown as ReadonlySet<string>,
  fx: { has: () => true } as unknown as ReadonlySet<string>,
  syncDimming: true,
  mode: true,
  anchors: { has: () => true } as unknown as ReadonlySet<SessionMarket>,
};

/** Whether `node` (or anything linked under it) read any live input at all. */
export function cacheDepNodeReadsLiveInput(node: CacheDepNode): boolean {
  return cacheDepNodeAffected(node, EVERY_LIVE_INPUT, new Map());
}

export type CacheDepLiveInputs = {
  tickers: Set<string>;
  fx: Set<string>;
  syncDimming: boolean;
  mode: boolean;
  anchors: Set<SessionMarket>;
};

/**
 * Every live input `node` (or anything linked under it) read — what an HTTP response depended on
 * (`liveInputsHeader.ts`), so the client refetches it only when one of them moves.
 */
export function cacheDepNodeLiveInputs(node: CacheDepNode): CacheDepLiveInputs {
  const out: CacheDepLiveInputs = { tickers: new Set(), fx: new Set(), syncDimming: false, mode: false, anchors: new Set() };
  const seen = new Set<CacheDepNode>();
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const t of n.tickers) out.tickers.add(t);
    for (const p of n.fx) out.fx.add(p);
    if (n.syncDimming) out.syncDimming = true;
    if (n.mode) out.mode = true;
    for (const m of n.anchors) out.anchors.add(m);
    for (const c of n.children) if (!seen.has(c)) stack.push(c);
  }
  return out;
}
