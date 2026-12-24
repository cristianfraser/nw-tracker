/**
 * UF, UTM and the official IPC from the SII's tables (`sii_uf`, `sii_utm`, `sii_ipc`): the pages' format, the whole history into
 * an empty table or nothing, the rule against a value another source stored, and which source owns
 * the series with and without Banco Central credentials. The network is stubbed; the rate tables
 * are emptied for the file and restored after it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { SPANISH_MONTH_NAMES } from "nw-tracker-contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChileWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { assertOnlyMarketTablesChanged, countAllTables } from "./demoData/demoMarketArtifact.js";
import { staleSyncSources } from "./globalSyncStale.js";
import { upsertUfRows, upsertUtmRows } from "./sbifSyncDb.js";
import { ufImpliedIpcVariationPct } from "./siiOfficialIpc.js";
import {
  isSiiOfficialIpcStale,
  isSiiUfStale,
  isSiiUtmStale,
  parseSiiUtmPage,
  syncSiiOfficialIpc,
  syncSiiUf,
  syncSiiUtm,
} from "./siiUfUtmSync.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["uf_daily", "utm_daily", "rate_row_sources", "ipc_official_monthly"]);
afterAll(() => restoreTables());

function clock(ymd: string): ChileWallClock {
  const [year, month, day] = ymd.split("-").map(Number) as [number, number, number];
  return { ymd, year, month, day, hour: 12, minute: 0, monthKey: ymd.slice(0, 7) };
}

const chilean = (n: number, decimals: number) =>
  n.toLocaleString("de-DE", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

/** A synthetic UF for a day: 20.000,00 on 2013-01-01 and one peso more each day. */
const ufOf = (ymd: string) => 20000 + Math.round((Date.parse(ymd) - Date.parse("2013-01-01")) / 86_400_000);

/** `uf<year>.htm` as the SII lays it out: one block per month, one cell per day, blank once unpublished. */
function ufPage(year: number, through: string, skip: readonly string[] = []): string {
  return SPANISH_MONTH_NAMES.map((name, m) => {
    const cells: string[] = [];
    for (let day = 1; day <= 31; day++) {
      const ymd = `${year}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const real = !Number.isNaN(Date.parse(ymd)) && new Date(ymd).getUTCDate() === day;
      const value = real && ymd <= through && !skip.includes(ymd) ? chilean(ufOf(ymd), 2) : "";
      cells.push(`<tr><th><strong>${day}</strong></th><td>${value}</td></tr>`);
    }
    return `<div class='meses' id='mes_${name.toLowerCase()}'>\n<table>${cells.join("")}</table>\n</div>`;
  }).join("\n");
}

const MONTHS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
const utmOf = (year: number, month: number) => 36000 + (year - 2013) * 1200 + month * 100;

/** `utm<year>.htm`: Mes | UTM | UTA | IPC puntos | variación mensual | acumulada | 12 meses. */
function utmPage(year: number, published: number, edit: (cells: string[], month: number) => string[] = (c) => c): string {
  const rows = MONTHS.map((name, i) => {
    const utm = i < published ? utmOf(year, i + 1) : null;
    const cells = edit([name, utm == null ? "" : chilean(utm, 0), utm == null ? "" : chilean(utm * 12, 0), "", "", "", ""], i + 1);
    return `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
  });
  return `<table><tr><th>${year}</th><th>UTM (1)</th></tr>${rows.join("")}</table>`;
}

let requested: string[] = [];

/** Answers the SII's year pages from `pages` (a missing one is a 404); any other request fails the test. */
function serve(pages: { uf?: Record<number, string>; utm?: Record<number, string> }): void {
  vi.stubGlobal("fetch", (async (u: unknown) => {
    const url = String(u);
    const m = /^https:\/\/www\.sii\.cl\/valores_y_fechas\/(uf|utm)\/(?:uf|utm)(\d{4})\.htm$/.exec(url);
    if (!m) throw new Error(`siiUfUtmSync.test: unrouted request ${url}`);
    requested.push(`${m[1]}${m[2]}`);
    const html = pages[m[1] as "uf" | "utm"]?.[Number(m[2])];
    return html == null ? new Response("not found", { status: 404 }) : new Response(html, { status: 200 });
  }) as typeof fetch);
}

const ufRows = () => db.prepare(`SELECT date, clp_per_uf AS value FROM uf_daily ORDER BY date`).all() as { date: string; value: number }[];
const utmRows = () => db.prepare(`SELECT date, utm_clp AS value FROM utm_daily ORDER BY date`).all() as { date: string; value: number }[];
const sourcesOf = (series: string) =>
  Object.fromEntries(
    (db.prepare(`SELECT source, COUNT(*) AS n FROM rate_row_sources WHERE series = ? GROUP BY source`).all(series) as { source: string; n: number }[]).map(
      (r) => [r.source, r.n]
    )
  );

beforeEach(() => {
  db.exec("DELETE FROM uf_daily; DELETE FROM utm_daily; DELETE FROM rate_row_sources; DELETE FROM ipc_official_monthly");
  requested = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// 15 March 2014: the UF is out through 9 April, the UTM through April.
const NOW = clock("2014-03-15");
const UF_PAGES = { 2013: ufPage(2013, "2013-12-31"), 2014: ufPage(2014, "2014-04-09") };
const UTM_PAGES = { 2013: utmPage(2013, 12), 2014: utmPage(2014, 4) };

describe("syncSiiUf", () => {
  it("fills an empty table with the whole history, each day marked as the SII's", async () => {
    serve({ uf: UF_PAGES });
    const result = await syncSiiUf(NOW, { dryRun: false });
    const rows = ufRows();
    expect(rows[0]).toEqual({ date: "2013-01-01", value: 20000 });
    expect(rows.at(-1)).toEqual({ date: "2014-04-09", value: ufOf("2014-04-09") });
    expect(rows).toHaveLength(365 + 31 + 28 + 31 + 9);
    expect(result).toEqual({ added: rows.length, newest: rows.at(-1) });
    expect(sourcesOf("uf_daily")).toEqual({ sii: rows.length });
    expect(requested).toEqual(["uf2013", "uf2014"]);
  });

  it("a dry run counts the days and stores none", async () => {
    serve({ uf: UF_PAGES });
    expect((await syncSiiUf(NOW, { dryRun: true })).added).toBe(464);
    expect(ufRows()).toEqual([]);
  });

  it("a page with a day missing stores nothing, so the next sync asks for the history again", async () => {
    serve({ uf: { ...UF_PAGES, 2013: ufPage(2013, "2013-12-31", ["2013-07-14"]) } });
    await expect(syncSiiUf(NOW, { dryRun: false })).rejects.toThrow(/2013-07-14 is missing \(the next day listed is 2013-07-15\)/);
    expect(ufRows()).toEqual([]);
    expect(isSiiUfStale(NOW, null)).toBe(true);
  });

  it("a year that does not answer, or pages that end before today, store nothing", async () => {
    serve({ uf: { 2013: UF_PAGES[2013] } });
    await expect(syncSiiUf(NOW, { dryRun: false })).rejects.toThrow(/SII UF 2014: HTTP 404/);
    serve({ uf: { ...UF_PAGES, 2014: ufPage(2014, "2014-03-09") } });
    await expect(syncSiiUf(NOW, { dryRun: false })).rejects.toThrow(/end at 2014-03-09, before today 2014-03-15/);
    serve({ uf: { 2013: "<html>mantenimiento</html>", 2014: UF_PAGES[2014] } });
    await expect(syncSiiUf(NOW, { dryRun: false })).rejects.toThrow(/2013-01-01 is missing/);
    expect(ufRows()).toEqual([]);
  });

  it("reads next year's missing page in December as nothing published yet", async () => {
    upsertUfRows([{ date: "2014-12-08", clpPerUf: ufOf("2014-12-08") }], false);
    serve({ uf: { 2014: ufPage(2014, "2014-12-09") } });
    expect((await syncSiiUf(clock("2014-12-08"), { dryRun: false })).newest.date).toBe("2014-12-09");
    expect(requested).toEqual(["uf2014", "uf2015"]);
  });

  it("after Banco Central: reads only the newest stored year, adds the days after it and keeps who stored the rest", async () => {
    const stored = [];
    for (let d = "2014-01-01"; d <= "2014-03-09"; d = addDaysIso(d, 1)) stored.push({ date: d, clpPerUf: ufOf(d) });
    upsertUfRows(stored, false);
    serve({ uf: UF_PAGES });
    const result = await syncSiiUf(NOW, { dryRun: false });
    expect(result.added).toBe(31);
    expect(requested).toEqual(["uf2014"]);
    expect(sourcesOf("uf_daily")).toEqual({ bcentral: stored.length, sii: 31 });
  });

  it("a stored day the SII states with another value throws and adds nothing", async () => {
    upsertUfRows([{ date: "2014-02-01", clpPerUf: 21000.5 }], false);
    serve({ uf: UF_PAGES });
    await expect(syncSiiUf(NOW, { dryRun: false })).rejects.toThrow(/UF 2014-02-01: the SII says 20396 but bcentral stored 21000.5; nothing stored/);
    expect(ufRows()).toEqual([{ date: "2014-02-01", value: 21000.5 }]);
  });
});

describe("the Banco Central steps' writer, over the SII's rows", () => {
  beforeEach(async () => {
    serve({ uf: UF_PAGES, utm: UTM_PAGES });
    await syncSiiUf(NOW, { dryRun: false });
    await syncSiiUtm(NOW, { dryRun: false });
  });

  it("throws on a value that differs from the SII's and writes none of its rows", () => {
    const rows = [
      { date: "2014-04-10", clpPerUf: 20500 },
      { date: "2014-04-09", clpPerUf: 1 },
    ];
    expect(() => upsertUfRows(rows, false)).toThrow(/UF 2014-04-09: bcentral says 1 but sii stored 20463/);
    expect(ufRows().at(-1)!.date).toBe("2014-04-09");
    expect(() => upsertUtmRows([{ date: "2014-04-01", utmClp: 1 }], false)).toThrow(/UTM 2014-04-01: bcentral says 1 but sii stored/);
  });

  it("leaves a day the SII stored with the same value as the SII's, and marks its own new days", () => {
    upsertUfRows(
      [
        { date: "2014-04-09", clpPerUf: ufOf("2014-04-09") },
        { date: "2014-04-10", clpPerUf: 20464 },
      ],
      false
    );
    expect(sourcesOf("uf_daily")).toEqual({ sii: 464, bcentral: 1 });
  });
});

describe("the demo market publish, which loads the UF and the UTM with these writers", () => {
  it("accepts the sources they record beside the rates", () => {
    const before = countAllTables(db);
    upsertUfRows([{ date: "2014-01-01", clpPerUf: 23000.5 }], false);
    upsertUtmRows([{ date: "2014-01-01", utmClp: 41000 }], false);
    expect(sourcesOf("uf_daily")).toEqual({ bcentral: 1 });
    expect(() => assertOnlyMarketTablesChanged(before, countAllTables(db), ["uf_daily", "utm_daily"])).not.toThrow();
  });
});

describe("parseSiiUtmPage", () => {
  it("reads the published months, dated the first of each, and stops at the first pending one", () => {
    // The SII's 2026 page: the UTM is out two months ahead of the IPC.
    const page = `<table><tr><th>2026</th><th>UTM (1)</th><th>UTA (2)</th></tr>
      <tr><td>Enero</td><td>69.751</td><td>837.012</td><td>110,42</td><td>0,4</td><td>0,4</td><td>2,9</td></tr>
      <tr><td>Febrero</td><td>69.611</td><td>835.332</td><td></td><td></td><td></td><td></td></tr>
      ${MONTHS.slice(2).map((m) => `<tr><td>${m}</td><td></td><td></td><td></td><td></td><td></td><td></td></tr>`).join("")}</table>`;
    expect(parseSiiUtmPage(2026, page)).toEqual([
      { date: "2026-01-01", value: 69751 },
      { date: "2026-02-01", value: 69611 },
    ]);
  });

  it("throws on a month after a pending one, a UTA that is not twelve UTM, a half row and a missing month", () => {
    expect(() => parseSiiUtmPage(2013, utmPage(2013, 3, (c, m) => (m === 6 ? [c[0]!, "36.600", "439.200", "", "", "", ""] : c)))).toThrow(
      /Junio is published after an unpublished month/
    );
    expect(() => parseSiiUtmPage(2013, utmPage(2013, 3, (c, m) => (m === 2 ? [c[0]!, c[1]!, "1", "", "", "", ""] : c)))).toThrow(
      /2013-02-01: UTM «36.200» and UTA «1»/
    );
    expect(() => parseSiiUtmPage(2013, utmPage(2013, 3, (c, m) => (m === 2 ? [c[0]!, c[1]!, "", "", "", "", ""] : c)))).toThrow(/UTA «»/);
    expect(() => parseSiiUtmPage(2013, "<html>mantenimiento</html>")).toThrow(/no row for Enero/);
  });
});

describe("syncSiiUtm", () => {
  it("fills an empty table with the whole history, each month marked as the SII's", async () => {
    serve({ utm: UTM_PAGES });
    const result = await syncSiiUtm(NOW, { dryRun: false });
    const rows = utmRows();
    expect(rows).toHaveLength(16);
    expect(rows[0]).toEqual({ date: "2013-01-01", value: utmOf(2013, 1) });
    expect(result).toEqual({ added: 16, newest: { date: "2014-04-01", value: utmOf(2014, 4) } });
    expect(sourcesOf("utm_daily")).toEqual({ sii: 16 });
  });

  it("a past year short of twelve months, or a current one without this month, stores nothing", async () => {
    serve({ utm: { ...UTM_PAGES, 2013: utmPage(2013, 11) } });
    await expect(syncSiiUtm(NOW, { dryRun: false })).rejects.toThrow(/SII UTM 2013: 11 month\(s\) published, 12 expected/);
    serve({ utm: { ...UTM_PAGES, 2014: utmPage(2014, 2) } });
    await expect(syncSiiUtm(NOW, { dryRun: false })).rejects.toThrow(/SII UTM 2014: 2 month\(s\) published, 3 expected/);
    expect(utmRows()).toEqual([]);
  });

  it("a stored month the SII states with another value throws and adds nothing", async () => {
    upsertUtmRows([{ date: "2014-01-01", utmClp: 37000 }], false);
    serve({ utm: UTM_PAGES });
    await expect(syncSiiUtm(NOW, { dryRun: false })).rejects.toThrow(/UTM 2014-01-01: the SII says 37300 but bcentral stored 37000/);
    expect(utmRows()).toHaveLength(1);
    expect(requested).toEqual(["utm2014"]);
  });
});

/** The variation the synthetic UF applies for a month, and a made-up index. */
const ipcOf = (year: number, month: number) => {
  const pct = ufImpliedIpcVariationPct(`${year}-${String(month).padStart(2, "0")}-01`, ufOf);
  if (pct == null) throw new Error("siiUfUtmSync.test: no synthetic UF window");
  return { variationPct: pct, indexPoints: 100 + (year - 2013) * 12 + month };
};

/** The UTM page with its IPC columns filled for the first `published` months. */
const ipcPage = (year: number, published: number, edit: (cells: string[], month: number) => string[] = (c) => c) =>
  utmPage(year, 12, (cells, month) => {
    if (month > published) return cells;
    const ipc = ipcOf(year, month);
    return edit([cells[0]!, cells[1]!, cells[2]!, chilean(ipc.indexPoints, 2), chilean(ipc.variationPct, 1), "", ""], month);
  });

const ipcRows = () =>
  db.prepare(`SELECT month, variation_pct AS variationPct, index_points AS indexPoints FROM ipc_official_monthly ORDER BY month`).all() as {
    month: string;
    variationPct: number;
    indexPoints: number;
  }[];

describe("syncSiiOfficialIpc", () => {
  // On 15 March the INE has published February.
  const IPC_PAGES = { 2013: ipcPage(2013, 12), 2014: ipcPage(2014, 2) };
  const loadUf = async () => {
    serve({ uf: UF_PAGES });
    await syncSiiUf(NOW, { dryRun: false });
    requested = [];
  };

  it("fills an empty table with the whole history, each month checked against the UF", async () => {
    await loadUf();
    serve({ utm: IPC_PAGES });
    const result = await syncSiiOfficialIpc(NOW, null, { dryRun: false });
    const rows = ipcRows();
    expect(rows).toHaveLength(14);
    expect(rows[0]).toEqual({ month: "2013-01-01", ...ipcOf(2013, 1) });
    expect(rows.at(-1)).toEqual({ month: "2014-02-01", ...ipcOf(2014, 2) });
    expect(result).toEqual({ added: 14, newest: rows.at(-1) });
    expect(requested).toEqual(["utm2013", "utm2014"]);
  });

  it("a loaded table asks only for its newest year and adds the months after it", async () => {
    await loadUf();
    serve({ utm: { 2013: IPC_PAGES[2013], 2014: ipcPage(2014, 1) } });
    await syncSiiOfficialIpc(clock("2014-02-15"), null, { dryRun: false });
    requested = [];
    serve({ utm: IPC_PAGES });
    expect((await syncSiiOfficialIpc(NOW, "2014-01-01", { dryRun: false })).added).toBe(1);
    expect(requested).toEqual(["utm2014"]);
    expect(ipcRows()).toHaveLength(14);
  });

  it("a variation the UF does not apply, or a past year cut short, stores nothing", async () => {
    await loadUf();
    serve({ utm: { ...IPC_PAGES, 2013: ipcPage(2013, 12, (c, m) => (m === 6 ? [c[0]!, c[1]!, c[2]!, c[3]!, "9,9", "", ""] : c)) } });
    await expect(syncSiiOfficialIpc(NOW, null, { dryRun: false })).rejects.toThrow(/SII IPC 2013-06-01: published variation 9.9% but the UF grew/);
    expect(ipcRows()).toEqual([]);
    // Seen from 2015, 2013 must be whole.
    serve({ utm: { 2013: ipcPage(2013, 8), 2014: ipcPage(2014, 12), 2015: ipcPage(2015, 0) } });
    await expect(syncSiiOfficialIpc(clock("2015-01-05"), null, { dryRun: false })).rejects.toThrow(/SII IPC 2013: 8 month\(s\) published/);
    expect(ipcRows()).toEqual([]);
  });

  it("without the UF nothing is stored: the UF source runs first", async () => {
    serve({ utm: IPC_PAGES });
    await expect(syncSiiOfficialIpc(NOW, null, { dryRun: false })).rejects.toThrow(/no UF to check/);
    expect(ipcRows()).toEqual([]);
  });

  it("a dry run counts the months and stores none", async () => {
    await loadUf();
    serve({ utm: IPC_PAGES });
    expect((await syncSiiOfficialIpc(NOW, null, { dryRun: true })).added).toBe(14);
    expect(ipcRows()).toEqual([]);
  });

  it("is stale while empty, then from the 9th until last month's variation is stored", () => {
    expect(isSiiOfficialIpcStale(clock("2014-03-03"), null)).toBe(true);
    expect(isSiiOfficialIpcStale(clock("2014-03-08"), "2014-01-01")).toBe(false);
    expect(isSiiOfficialIpcStale(clock("2014-03-09"), "2014-01-01")).toBe(true);
    expect(isSiiOfficialIpcStale(clock("2014-03-09"), "2014-02-01")).toBe(false);
    expect(isSiiOfficialIpcStale(clock("2014-01-09"), "2013-11-01")).toBe(true);
    expect(isSiiOfficialIpcStale(clock("2014-01-09"), "2013-12-01")).toBe(false);
  });
});

describe("one source per series", () => {
  it("an empty table is stale on any day; a loaded one follows the monthly rule", () => {
    expect(isSiiUfStale(clock("2014-03-03"), null)).toBe(true);
    expect(isSiiUtmStale(clock("2014-03-03"), null)).toBe(true);
    expect(isSiiUfStale(NOW, "2014-04-09")).toBe(false);
    expect(isSiiUfStale(NOW, "2014-03-09")).toBe(true);
    expect(isSiiUtmStale(NOW, { y: 2014, m: 3 })).toBe(false);
    expect(isSiiUtmStale(NOW, { y: 2014, m: 2 })).toBe(true);
  });

  it("without Banco Central credentials the SII's sources run and Banco Central's do not; with them, the reverse", () => {
    const without = staleSyncSources(clock("2014-03-03"), {}, { bcentralConfigured: false });
    expect(without).toEqual(expect.arrayContaining(["sii_uf", "sii_utm", "sii_ipc"]));
    expect(without.filter((s) => s.startsWith("sbif_"))).toEqual([]);
    const withCredentials = staleSyncSources(NOW, {}, { bcentralConfigured: true });
    expect(withCredentials).toEqual(expect.arrayContaining(["sbif_uf", "sbif_utm"]));
    expect(withCredentials.filter((s) => s.startsWith("sii_"))).toEqual([]);
  });
});
