/**
 * The dólar observado from the SII's table (`sii_observado`): the page's two renderings of a year,
 * blank days left unstored, the whole history into an empty table or nothing, a value that differs
 * from a stored one, a day entered by hand giving way to an official source, and which source owns
 * the series with and without Banco Central credentials. The network is stubbed; the tables are
 * emptied for the file and restored after it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { SPANISH_MONTH_NAMES } from "nw-tracker-contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enterManualObservado } from "./bcentralObservado.js";
import type { ChileWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { staleSyncSources } from "./globalSyncStale.js";
import { storedObservadoOn, writeOfficialObservadoRows } from "./sbifSyncDb.js";
import { isSiiObservadoStale, parseSiiObservadoPage, syncSiiObservado } from "./siiObservadoSync.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["fx_daily_bcentral", "rate_row_sources"]);
afterAll(() => restoreTables());

function clock(ymd: string): ChileWallClock {
  const [year, month, day] = ymd.split("-").map(Number) as [number, number, number];
  return { ymd, year, month, day, hour: 19, minute: 0, monthKey: ymd.slice(0, 7) };
}

/** A synthetic rate for a day: 500,00 on 2013-01-01 and 13 cents more each day. */
const rateOf = (ymd: string) => Math.round(50000 + 13 * ((Date.parse(ymd) - Date.parse("2013-01-01")) / 86_400_000)) / 100;
/** Published as the SII does: Monday to Friday, and never 31 December (a bank holiday). */
const published = (ymd: string) => ![0, 6].includes(new Date(ymd).getUTCDay()) && !ymd.endsWith("-12-31");
const dayOf = (year: number, m: number, day: number) => {
  const ymd = `${year}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return !Number.isNaN(Date.parse(ymd)) && new Date(ymd).getUTCDate() === day ? ymd : null;
};
const chilean = (n: number) => n.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type PageEdit = { block?: Record<string, string>; table?: Record<string, string> };

/**
 * `dolar<year>.htm` as the SII lays it out: a block per month (plain decimals, trailing zeros cut)
 * and the whole-year table (Chilean numbers), days after `through` blank.
 */
function dollarPage(year: number, through: string, edit: PageEdit = {}): string {
  const value = (ymd: string | null) => (ymd != null && ymd <= through && published(ymd) ? rateOf(ymd) : null);
  const blocks = SPANISH_MONTH_NAMES.map((name, m) => {
    const cells: string[] = [];
    for (let day = 1; day <= 31; day++) {
      const ymd = dayOf(year, m, day);
      const v = value(ymd);
      const text = (ymd != null ? edit.block?.[ymd] : undefined) ?? (v == null ? "" : String(v));
      cells.push(`<tr>\n<th width='40'><strong>${day}</strong></th>\n<td width='200'>${text}</td>\n</tr>`);
    }
    return `<div class='meses' id='mes_${name}'>\n<h3>${name}</h3><table><tbody>${cells.join("\n")}</tbody></table>\n</div>`;
  });
  const rows: string[] = [];
  for (let day = 1; day <= 31; day++) {
    const tds = SPANISH_MONTH_NAMES.map((_, m) => {
      const ymd = dayOf(year, m, day);
      const v = value(ymd);
      const text = (ymd != null ? edit.table?.[ymd] : undefined) ?? (v == null ? "&nbsp;" : chilean(v));
      return `   <td style='text-align:right;'>${text}</td>`;
    });
    rows.push(`<tr>\n<th id='f${day}' style='text-align:center;'>${day}</th>\n${tds.join("\n")}\n</tr>`);
  }
  return `${blocks.join("\n")}\n<div class='meses' id='mes_all'><table id="table_export"><thead><tr><th>D&iacute;a</th></tr></thead><tbody>${rows.join("\n")}<tr><th>Promedio</th><td>1,00</td></tr></tbody></table></div>`;
}

let requested: number[] = [];

/** Answers the SII's dollar pages from `pages` (a missing one is a 404); any other request fails the test. */
function serve(pages: Record<number, string>): void {
  vi.stubGlobal("fetch", (async (u: unknown) => {
    const m = /^https:\/\/www\.sii\.cl\/valores_y_fechas\/dolar\/dolar(\d{4})\.htm$/.exec(String(u));
    if (!m) throw new Error(`siiObservadoSync.test: unrouted request ${String(u)}`);
    requested.push(Number(m[1]));
    const html = pages[Number(m[1])];
    return html == null ? new Response("not found", { status: 404 }) : new Response(html, { status: 200 });
  }) as typeof fetch);
}

const rows = () => db.prepare(`SELECT date, clp_per_usd AS value FROM fx_daily_bcentral ORDER BY date`).all() as { date: string; value: number }[];
const sources = () =>
  Object.fromEntries(
    (
      db.prepare(`SELECT source, COUNT(*) AS n FROM rate_row_sources WHERE series = 'fx_daily_bcentral' GROUP BY source`).all() as {
        source: string;
        n: number;
      }[]
    ).map((r) => [r.source, r.n])
  );

beforeEach(() => {
  db.exec("DELETE FROM fx_daily_bcentral; DELETE FROM rate_row_sources");
  requested = [];
});
afterEach(() => vi.unstubAllGlobals());

// Friday 14 March 2014, the table printed through that day.
const NOW = clock("2014-03-14");
const PAGES = { 2013: dollarPage(2013, "2013-12-31"), 2014: dollarPage(2014, "2014-03-14") };
const publishedDays = (from: string, through: string) => {
  const out: string[] = [];
  for (let d = from; d <= through; d = addDaysIso(d, 1)) if (published(d)) out.push(d);
  return out;
};

describe("parseSiiObservadoPage", () => {
  it("reads the printed days and leaves weekends, holidays and 31 December out", () => {
    const days = parseSiiObservadoPage(2013, PAGES[2013]);
    expect(days.map((d) => d.date)).toEqual(publishedDays("2013-01-01", "2013-12-31"));
    expect(days[0]).toEqual({ date: "2013-01-01", clpPerUsd: 500 });
    expect(days.at(-1)).toEqual({ date: "2013-12-30", clpPerUsd: rateOf("2013-12-30") });
    expect(days.some((d) => d.date === "2013-12-31" || d.date === "2013-01-05")).toBe(false);
  });

  it("takes a month cell typed with a decimal comma, as two real pages have", () => {
    const page = dollarPage(2013, "2013-12-31", { block: { "2013-12-27": String(rateOf("2013-12-27")).replace(".", ",") } });
    expect(parseSiiObservadoPage(2013, page).find((d) => d.date === "2013-12-27")?.clpPerUsd).toBe(rateOf("2013-12-27"));
  });

  it("throws when the month block and the year table disagree, or one prints a day the other does not", () => {
    expect(() => parseSiiObservadoPage(2013, dollarPage(2013, "2013-12-31", { table: { "2013-06-04": "1,00" } }))).toThrow(
      /SII dólar 2013-06-04: the year table says 1, its month block/
    );
    expect(() => parseSiiObservadoPage(2013, dollarPage(2013, "2013-12-31", { table: { "2013-06-04": "&nbsp;" } }))).toThrow(
      /2013-06-04: in its month block and not in the year table/
    );
    expect(() => parseSiiObservadoPage(2013, dollarPage(2013, "2013-12-31", { block: { "2013-06-04": "" } }))).toThrow(/2013-06-04/);
  });

  it("throws on a cell that is not a rate and on a page without its tables", () => {
    expect(() => parseSiiObservadoPage(2013, dollarPage(2013, "2013-12-31", { block: { "2013-06-04": "s/i" } }))).toThrow(/unexpected cell «s\/i»/);
    expect(() => parseSiiObservadoPage(2013, "<html>mantenimiento</html>")).toThrow(/0 month blocks, expected 12/);
    expect(() => parseSiiObservadoPage(2013, PAGES[2013].split("<div class='meses' id='mes_all'>")[0]!)).toThrow(/no whole-year table/);
  });
});

describe("syncSiiObservado", () => {
  it("fills an empty table with the whole history, only the printed days, each marked as the SII's", async () => {
    serve(PAGES);
    const result = await syncSiiObservado(NOW, null, { dryRun: false });
    const stored = rows();
    expect(stored.map((r) => r.date)).toEqual(publishedDays("2013-01-01", "2014-03-14"));
    expect(storedObservadoOn("2013-12-31")).toBeNull();
    expect(result).toEqual({ added: stored.length, newest: { date: "2014-03-14", clpPerUsd: rateOf("2014-03-14") }, replacedManual: [] });
    expect(sources()).toEqual({ sii: stored.length });
    expect(requested).toEqual([2013, 2014]);
  });

  it("a dry run counts the days and stores none", async () => {
    serve(PAGES);
    expect((await syncSiiObservado(NOW, null, { dryRun: true })).added).toBe(publishedDays("2013-01-01", "2014-03-14").length);
    expect(rows()).toEqual([]);
  });

  it("a past year cut short, a year that does not answer or a bad page stores nothing", async () => {
    serve({ ...PAGES, 2013: dollarPage(2013, "2013-06-28") });
    await expect(syncSiiObservado(NOW, null, { dryRun: false })).rejects.toThrow(/SII dólar 2013: \d+ day\(s\) published, a whole year expected/);
    serve({ 2013: PAGES[2013] });
    await expect(syncSiiObservado(NOW, null, { dryRun: false })).rejects.toThrow(/SII dólar 2014: HTTP 404/);
    serve({ ...PAGES, 2014: dollarPage(2014, "2014-03-14", { block: { "2014-02-04": "s/i" } }) });
    await expect(syncSiiObservado(NOW, null, { dryRun: false })).rejects.toThrow(/unexpected cell/);
    expect(rows()).toEqual([]);
  });

  it("a loaded table asks only for its newest year and adds the days after it", async () => {
    serve({ 2013: PAGES[2013], 2014: dollarPage(2014, "2014-03-07") });
    await syncSiiObservado(clock("2014-03-07"), null, { dryRun: false });
    requested = [];
    serve(PAGES);
    expect((await syncSiiObservado(NOW, "2014-03-07", { dryRun: false })).added).toBe(5);
    expect(requested).toEqual([2014]);
  });

  it("a stored day the SII states with another value throws and adds nothing", async () => {
    writeOfficialObservadoRows([{ date: "2014-03-12", clpPerUsd: 1 }], "bcentral", false);
    serve(PAGES);
    await expect(syncSiiObservado(NOW, "2014-03-12", { dryRun: false })).rejects.toThrow(
      /Dólar observado 2014-03-12: sii says .* but bcentral stored 1; nothing stored/
    );
    expect(rows()).toEqual([{ date: "2014-03-12", value: 1 }]);
  });

  it("in January a current year with no page yet is an empty year", async () => {
    serve({ 2013: PAGES[2013] });
    const result = await syncSiiObservado(clock("2014-01-01"), null, { dryRun: false });
    expect(result.newest?.date).toBe("2013-12-30");
  });
});

describe("a day entered by hand", () => {
  beforeEach(async () => {
    serve(PAGES);
    await syncSiiObservado(NOW, null, { dryRun: false });
  });

  it("is stored as manual, only on a day with no row and never after today", () => {
    enterManualObservado("2013-12-31", 530.5, NOW.ymd);
    expect(storedObservadoOn("2013-12-31")).toEqual({ clpPerUsd: 530.5, source: "manual" });
    expect(() => enterManualObservado("2013-12-31", 531, NOW.ymd)).toThrow(/already stored \(530.5\)/);
    expect(() => enterManualObservado("2013-12-30", 531, NOW.ymd)).toThrow(/already stored/);
    expect(() => enterManualObservado("2014-03-15", 531, NOW.ymd)).toThrow(/after today/);
    expect(() => enterManualObservado("2013-02-30", 531, NOW.ymd)).toThrow(/not a calendar day/);
  });

  it("gives way to Banco Central's value for the day, and the write says which day it replaced", () => {
    enterManualObservado("2013-12-31", 530.5, NOW.ymd);
    const result = writeOfficialObservadoRows([{ date: "2013-12-31", clpPerUsd: 529.9 }], "bcentral", false);
    expect(result).toEqual({ written: 1, replacedManual: [{ date: "2013-12-31", manualClp: 530.5, officialClp: 529.9 }] });
    expect(storedObservadoOn("2013-12-31")).toEqual({ clpPerUsd: 529.9, source: "bcentral" });
  });

  it("that the official source confirms becomes the official source's, with nothing to report", () => {
    enterManualObservado("2013-12-31", 530.5, NOW.ymd);
    expect(writeOfficialObservadoRows([{ date: "2013-12-31", clpPerUsd: 530.5 }], "bcentral", false).replacedManual).toEqual([]);
    expect(storedObservadoOn("2013-12-31")?.source).toBe("bcentral");
  });
});

describe("Banco Central's writer over the SII's rows", () => {
  it("keeps a day both agree on as the SII's, and throws on one it states differently", async () => {
    serve(PAGES);
    await syncSiiObservado(NOW, null, { dryRun: false });
    const before = rows();
    expect(writeOfficialObservadoRows([{ date: "2014-03-14", clpPerUsd: rateOf("2014-03-14") }], "bcentral", false).written).toBe(1);
    expect(storedObservadoOn("2014-03-14")?.source).toBe("sii");
    expect(() =>
      writeOfficialObservadoRows(
        [
          { date: "2013-12-31", clpPerUsd: 530 },
          { date: "2014-03-13", clpPerUsd: 1 },
        ],
        "bcentral",
        false
      )
    ).toThrow(/Dólar observado 2014-03-13: bcentral says 1 but sii stored/);
    expect(rows()).toEqual(before);
  });
});

describe("one source for the series", () => {
  const stale = (over: Partial<Parameters<typeof isSiiObservadoStale>[0]>) =>
    isSiiObservadoStale({
      maxOnOrBeforeToday: "2014-03-13",
      expectedYmd: "2014-03-14",
      dueHourReached: true,
      lastCheckedAt: undefined,
      nowMs: Date.parse("2014-03-14T22:00:00Z"),
      ...over,
    });

  it("is stale while empty; then, once the day is due, until it is stored, asking again only after six hours", () => {
    expect(stale({ maxOnOrBeforeToday: null, dueHourReached: false })).toBe(true);
    expect(stale({})).toBe(true);
    expect(stale({ dueHourReached: false })).toBe(false);
    expect(stale({ maxOnOrBeforeToday: "2014-03-14" })).toBe(false);
    expect(stale({ lastCheckedAt: "2014-03-14T20:00:00Z" })).toBe(false);
    expect(stale({ lastCheckedAt: "2014-03-14T16:00:00Z" })).toBe(true);
  });

  it("runs only without Banco Central credentials, where Banco Central's dollar source does not", () => {
    const without = staleSyncSources(NOW, {}, { bcentralConfigured: false });
    expect(without).toContain("sii_observado");
    expect(without).not.toContain("sbif_usd");
    expect(staleSyncSources(NOW, {}, { bcentralConfigured: true })).not.toContain("sii_observado");
  });
});
