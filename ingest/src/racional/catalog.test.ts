import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  archiveRacionalCatalog,
  decodeStagedRacionalCatalog,
  listStagedRacionalCatalogs,
  racionalCatalogAssets,
  racionalCatalogDue,
  racionalCatalogQueries,
  racionalSearchItems,
  RACIONAL_CATALOG_READ_EVERY_DAYS,
  walkRacionalCatalog,
} from "./catalog.js";
import { replaySearchInPage } from "./steps.js";

/** A seroval answer `{result: {data: [items…]}, error: null, context: {}}`, as the search sends it. */
function answer(items: ReadonlyArray<Record<string, string>>, opts: { error?: boolean } = {}): string {
  let i = 0;
  const str = (s: string) => ({ t: 1, s });
  const obj = (k: string[], v: unknown[]) => ({ t: 10, i: i++, p: { k, v } });
  const item = (x: Record<string, string>) =>
    obj([...Object.keys(x), "isNew"], [...Object.values(x).map(str), { t: 2, s: 3 }]);
  return JSON.stringify(
    obj(
      ["result", "error", "context"],
      [
        obj(["data"], [{ t: 9, i: i++, a: items.map(item) }]),
        opts.error ? obj(["message"], [str("boom")]) : { t: 2, s: 0 },
        obj([], []),
      ]
    )
  );
}

const A = (id: string, extra: Partial<Record<string, string>> = {}) => ({ id, name: `${id} Corp`, type: "EQUITY", market: "US", ...extra });

describe("racionalSearchItems", () => {
  it("reads every match of an answer, whatever wraps them", () => {
    const items = racionalSearchItems(answer([A("VXA"), A("VXB-A", { type: "ETF", market: "CL" })]));
    expect(items.map((x) => [x.id, x.type, x.market])).toEqual([
      ["VXA", "EQUITY", "US"],
      ["VXB-A", "ETF", "CL"],
    ]);
  });

  it("refuses an answer with an error, a match of an unknown type, and a body that is not an answer", () => {
    expect(() => racionalSearchItems(answer([A("VXA")], { error: true }))).toThrow(/answered with an error/);
    expect(() => racionalSearchItems(answer([A("VXA", { type: "BOND" })]))).toThrow(/cannot read/);
    expect(() => racionalSearchItems("<html>")).toThrow(/not JSON/);
    expect(() => racionalSearchItems(JSON.stringify({ t: 9, a: [] }))).toThrow(/not a server-function answer/);
  });
});

describe("walkRacionalCatalog", () => {
  /** A fake search over `all`: substring match on the id, paged by 50. */
  const fake = (all: ReadonlyArray<Record<string, string>>) => {
    const seen: string[] = [];
    const search = async (q: string, offset: number) => {
      seen.push(`${q}@${offset}`);
      const hits = all.filter((x) => (x.id ?? "").toLowerCase().includes(q));
      return answer(hits.slice(offset, offset + 50));
    };
    return { search, seen };
  };

  it("pages a query until a short page and keeps each asset once", async () => {
    const all = Array.from({ length: 120 }, (_, n) => A(`AB${String(n).padStart(3, "0")}`));
    const { search, seen } = fake(all);
    const walk = await walkRacionalCatalog(search, { queries: ["ab", "b0", "zz"], concurrency: 2 });
    expect(walk.items).toHaveLength(120);
    expect(seen.filter((s) => s.startsWith("ab@"))).toEqual(["ab@0", "ab@50", "ab@100"]);
    expect(seen).toContain("zz@0");
    expect(walk.calls).toBe(seen.length);
  });

  it("refuses one id listed as two assets, and a query that never ends", async () => {
    let n = 0;
    const flip = async () => answer([A("VXA", { name: n++ === 0 ? "One" : "Two" })]);
    await expect(walkRacionalCatalog(flip, { queries: ["vx", "xa"] })).rejects.toThrow(/two different assets/);
    const full = async () => answer(Array.from({ length: 50 }, (_, k) => A(`F${k}`)));
    await expect(walkRacionalCatalog(full, { queries: ["f"], maxPagesPerQuery: 3 })).rejects.toThrow(/still listed full pages/);
  });

  it("stops every search once one fails, and returns only after all have settled", async () => {
    let inFlight = 0;
    let started = 0;
    const search = async (q: string) => {
      started += 1;
      inFlight += 1;
      await new Promise((r) => setTimeout(r, q === "bb" ? 1 : 10));
      inFlight -= 1;
      if (q === "bb") throw new Error("racional catalog: the search answered 401");
      return answer([]);
    };
    await expect(walkRacionalCatalog(search, { queries: ["aa", "bb", "cc", "dd", "ee", "ff"], concurrency: 3 })).rejects.toThrow(/401/);
    expect(inFlight).toBe(0);
    expect(started).toBe(3);
  });

  it("walks every two-character prefix", () => {
    const qs = racionalCatalogQueries();
    expect(qs).toHaveLength(36 * 36);
    expect(new Set(qs).size).toBe(qs.length);
  });
});

describe("racionalCatalogAssets", () => {
  it("sends the id as the symbol, buyable, with its type and market", () => {
    expect(racionalCatalogAssets([{ id: "vxa.b", name: "VXA", type: "ADR", market: "US" }])).toEqual([
      { broker_id: "vxa.b", symbol: "VXA.B", name: "VXA", buyable: true, asset_type: "ADR", market: "US" },
    ]);
  });
});

describe("racionalCatalogDue", () => {
  const now = new Date("2099-03-01T00:00:00.000Z");
  it("reads with no read on file, after the interval, and never while a read waits to be sent", () => {
    expect(racionalCatalogDue(now, { last_read_at: null }, 0)).toBe(true);
    expect(racionalCatalogDue(now, { last_read_at: null }, 1)).toBe(false);
    const day = 86_400_000;
    const at = (days: number) => new Date(now.getTime() - days * day).toISOString();
    expect(racionalCatalogDue(now, { last_read_at: at(RACIONAL_CATALOG_READ_EVERY_DAYS - 1) }, 0)).toBe(false);
    expect(racionalCatalogDue(now, { last_read_at: at(RACIONAL_CATALOG_READ_EVERY_DAYS) }, 0)).toBe(true);
  });
});

function only<T>(xs: readonly T[]): T {
  const [x] = xs;
  if (xs.length !== 1 || x === undefined) throw new Error(`expected one staged file, found ${xs.length}`);
  return x;
}

describe("staged catalog files", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("lists, decodes as a broker.catalog payload, and archives", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "racional-catalog-"));
    dirs.push(dir);
    const payload = { broker: "racional", read_at: "2099-03-01T00:00:00.000Z", assets: racionalCatalogAssets([{ id: "VXA", name: "VXA Corp", type: "EQUITY", market: "US" }]) };
    fs.writeFileSync(path.join(dir, "catalog-2099-03-01T00-00-00.json"), JSON.stringify(payload));
    fs.writeFileSync(path.join(dir, "movements-2099-03-01T00-00-00.json"), "[]");
    const read = only(listStagedRacionalCatalogs(dir));
    expect(read.stamp).toBe("2099-03-01T00-00-00");
    expect(decodeStagedRacionalCatalog(read).assets[0]?.symbol).toBe("VXA");
    archiveRacionalCatalog(read, dir);
    expect(listStagedRacionalCatalogs(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "imported", "catalog-2099-03-01T00-00-00.json"))).toBe(true);
  });

  it("refuses a staged file that is not a catalog payload", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "racional-catalog-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "catalog-2099-03-01T00-00-00.json"), JSON.stringify({ broker: "racional", assets: [] }));
    const read = only(listStagedRacionalCatalogs(dir));
    expect(() => decodeStagedRacionalCatalog(read)).toThrow();
  });
});

describe("the search sent again from Racional's page", () => {
  const callWith = (keys: string[]) => {
    const node = { t: 10, p: { k: ["data"], v: [{ t: 10, p: { k: keys, v: keys.map(() => ({ t: 1, s: "app" })) } }] } };
    const url = new URL("https://racional.test/_serverFn/abc");
    url.searchParams.set("payload", JSON.stringify({ t: node }));
    return { url: url.href, headers: { "x-test": "1" } };
  };

  it("changes the query, the page and the type, and keeps the rest of the call", async () => {
    const sent: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal("window", { __nwCatalogCall: callWith(["q", "type", "token", "offset", "limit"]) });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, init });
      return new Response("answer", { status: 200 });
    });
    expect(await replaySearchInPage(["zz", 50, 50, 1])).toEqual({ status: 200, text: "answer" });
    const payload = new URL(only(sent).url).searchParams.get("payload") ?? "";
    for (const part of ['"s":"zz"', '"s":50', '"s":1', '"s":"app"']) expect(payload).toContain(part);
    expect(only(sent).init?.headers).toEqual({ "x-test": "1" });
  });

  it("sends nothing when the call lost a field", async () => {
    vi.stubGlobal("window", { __nwCatalogCall: callWith(["q", "type", "limit"]) });
    vi.stubGlobal("fetch", () => {
      throw new Error("must not be called");
    });
    expect((await replaySearchInPage(["zz", 0, 50, 1])).status).toBe(-1);
  });
});
