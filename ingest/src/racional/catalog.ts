import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BROKER_CATALOG_ASSET_TYPES, BROKER_CATALOG_MARKETS, brokerCatalogKind, type BrokerCatalogPayload } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveCfraserDir, resolveMovementsDir } from "../paths.js";
import { decodeSeroval } from "./appData.js";

/**
 * Racional's whole catalog, read from its own search (`broker.catalog` broker `racional`).
 *
 * The app's search box asks a server function (`_serverFn/<hash>`, a GET whose seroval `payload`
 * names `{q, type, offset, limit}` and carries the session's Firebase ID token in its context) for
 * at most 50 matches of a query, paged by `offset`. An empty or one-letter query lists nothing, so
 * the read walks every two-character prefix of `[a-z0-9]`, each paged until a short page: on
 * 2026-12-21 1 939 calls listed 11 321 assets (6 054 EQUITY, 4 875 ETF, 373 ADR, 19 ETN; 11 261 on
 * a US market, 60 on the Bolsa de Santiago); probes not made by the walk found none it missed.
 *
 * The call is built in the page from the app's own first search (its URL and headers), so the
 * token never leaves the page: the walk hands the page a query and an offset and gets back the
 * answer's text (`steps.ts`, `openCatalog`). Read about monthly, inside the nightly crawl
 * (`fetch:racional`), staged as `catalog-<stamp>.json` and sent by `import:racional-movements`.
 */

/** The search's page size: a larger `limit` is refused. */
export const RACIONAL_SEARCH_PAGE = 50;
/** Days between reads. */
export const RACIONAL_CATALOG_READ_EVERY_DAYS = 28;
/** The search's `type` for every kind of asset (the value the 2026-12-21 walk used). */
export const RACIONAL_SEARCH_TYPE_ALL = 1;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Every two-character query the walk sends, in order. */
export function racionalCatalogQueries(): string[] {
  const out: string[] = [];
  for (const a of ALPHABET) for (const b of ALPHABET) out.push(a + b);
  return out;
}

const searchItemSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    type: z.enum(BROKER_CATALOG_ASSET_TYPES),
    market: z.enum(BROKER_CATALOG_MARKETS),
  })
  .loose();

export type RacionalSearchItem = z.infer<typeof searchItemSchema>;

/** Whether a decoded node is one search match: an object whose keys start with `id` and name a market. */
function looksLikeItem(v: unknown): v is Record<string, unknown> {
  if (v == null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys[0] === "id" && keys.includes("market") && keys.includes("name");
}

/**
 * The matches of one search answer (its text as received). The answer is `{result, error,
 * context}`; an error, or a body that is not one, throws — never an empty page, which would end a
 * prefix early. A match of an unknown type or market throws too.
 */
export function racionalSearchItems(text: string): RacionalSearchItem[] {
  let body: unknown;
  try {
    // json-ok: a seroval answer is decoded node by node below (`decodeSeroval` throws on an unknown node)
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error("racional catalog: a search answer is not JSON");
  }
  const decoded = decodeSeroval(body) as Record<string, unknown> | null;
  if (decoded == null || typeof decoded !== "object" || !("result" in decoded)) {
    throw new Error("racional catalog: a search answer is not a server-function answer");
  }
  if (decoded.error != null) throw new Error("racional catalog: the search answered with an error");
  const out: RacionalSearchItem[] = [];
  const walk = (v: unknown): void => {
    if (looksLikeItem(v)) {
      const parsed = searchItemSchema.safeParse(v);
      if (!parsed.success) {
        throw new Error(`racional catalog: a match the catalog cannot read (${JSON.stringify({ id: v.id, type: v.type, market: v.market })})`);
      }
      out.push(parsed.data);
      return;
    }
    if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v != null && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  walk(decoded.result);
  return out;
}

/** One search call: the answer's text for a query and an offset (the page builds and sends it). */
export type RacionalSearch = (q: string, offset: number) => Promise<string>;

export type RacionalCatalogWalk = { items: RacionalSearchItem[]; calls: number };

/**
 * Walks every query, each paged until a page shorter than {@link RACIONAL_SEARCH_PAGE}, with
 * `concurrency` queries in flight. An asset listed under several queries is kept once; the same id
 * under another name, type or market throws (the search would be contradicting itself).
 */
export async function walkRacionalCatalog(
  search: RacionalSearch,
  opts: { queries?: readonly string[]; concurrency?: number; maxPagesPerQuery?: number } = {}
): Promise<RacionalCatalogWalk> {
  const queries = opts.queries ?? racionalCatalogQueries();
  const maxPages = opts.maxPagesPerQuery ?? 200;
  const byId = new Map<string, RacionalSearchItem>();
  let calls = 0;
  let next = 0;
  const keep = (item: RacionalSearchItem): void => {
    const seen = byId.get(item.id);
    if (seen == null) {
      byId.set(item.id, item);
      return;
    }
    if (seen.name !== item.name || seen.type !== item.type || seen.market !== item.market) {
      throw new Error(`racional catalog: ${item.id} is listed as two different assets`);
    }
  };
  // One failure stops every worker before its next search, and the walk returns only once all
  // have settled: a search still in flight after the walk would land after the caller unmutes.
  let failure: unknown = null;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure != null) return;
      const i = next++;
      const q = queries[i];
      if (q === undefined) return;
      for (let page = 0; ; page++) {
        if (failure != null) return;
        if (page >= maxPages) throw new Error(`racional catalog: «${q}» still listed full pages after ${maxPages}`);
        const items = racionalSearchItems(await search(q, page * RACIONAL_SEARCH_PAGE));
        calls += 1;
        for (const item of items) keep(item);
        if (items.length < RACIONAL_SEARCH_PAGE) break;
      }
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: Math.max(1, opts.concurrency ?? 1) }, () =>
      worker().catch((err: unknown) => {
        failure ??= err;
        throw err;
      })
    )
  );
  if (failure != null) throw failure;
  for (const r of settled) if (r.status === "rejected") throw r.reason;
  return { items: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), calls };
}

/** The `broker.catalog` assets of a walk: Racional's id is the symbol, and it lists only what it sells. */
export function racionalCatalogAssets(items: readonly RacionalSearchItem[]): BrokerCatalogPayload["assets"] {
  return items.map((i) => ({
    broker_id: i.id,
    symbol: i.id.toUpperCase(),
    name: i.name,
    buyable: true,
    asset_type: i.type,
    market: i.market,
  }));
}

/* ----------------------------- staged reads and state ----------------------------- */

const RE_CATALOG_FILE = /^catalog-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.json$/;

export type StagedRacionalCatalog = { stamp: string; read_at: string; file: string };

/** The staged catalog reads (`catalog-<stamp>.json`), oldest first. */
export function listStagedRacionalCatalogs(dir = resolveMovementsDir("racional")): StagedRacionalCatalog[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const m = RE_CATALOG_FILE.exec(name);
      return m ? [{ stamp: `${m[1]}T${m[2]}-${m[3]}-${m[4]}`, read_at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.000Z`, file: path.join(dir, name) }] : [];
    });
}

const stagedCatalogSchema = brokerCatalogKind.payload;

/** A staged catalog read, checked as the payload it is sent as; throws on a file that is not one. */
export function decodeStagedRacionalCatalog(read: StagedRacionalCatalog): BrokerCatalogPayload {
  return parseJsonWith(stagedCatalogSchema, fs.readFileSync(read.file, "utf8"), path.basename(read.file));
}

/** Moves a catalog file to `imported/` (it may already be there, moved with its crawl's movements). */
export function archiveRacionalCatalog(read: StagedRacionalCatalog, dir = resolveMovementsDir("racional")): void {
  if (!fs.existsSync(read.file)) return;
  const out = path.join(dir, "imported");
  fs.mkdirSync(out, { recursive: true });
  fs.renameSync(read.file, path.join(out, path.basename(read.file)));
}

type CatalogState = { last_read_at: string | null };
const stateSchema = z.object({ last_read_at: z.iso.datetime({ offset: true }).nullable() }).strict();
const stateFile = (): string => path.join(resolveCfraserDir(), ".racional-catalog-state.json");

export function readRacionalCatalogState(): CatalogState {
  if (!fs.existsSync(stateFile())) return { last_read_at: null };
  return parseJsonWith(stateSchema, fs.readFileSync(stateFile(), "utf8"), path.basename(stateFile()));
}

/** Records a read the server applied (the next read is due {@link RACIONAL_CATALOG_READ_EVERY_DAYS} later). */
export function writeRacionalCatalogState(readAt: string): void {
  fs.writeFileSync(stateFile(), `${JSON.stringify({ last_read_at: readAt } satisfies CatalogState, null, 2)}\n`);
}

/**
 * Whether the crawl reads the catalog tonight: never while a read waits to be sent, else when the
 * last applied read is {@link RACIONAL_CATALOG_READ_EVERY_DAYS} days old (or there is none).
 */
export function racionalCatalogDue(now: Date, state: CatalogState, stagedCount: number): boolean {
  if (stagedCount > 0) return false;
  if (state.last_read_at == null) return true;
  return now.getTime() - new Date(state.last_read_at).getTime() >= RACIONAL_CATALOG_READ_EVERY_DAYS * 86_400_000;
}
