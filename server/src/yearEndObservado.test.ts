/**
 * The closing dólar observado on the pages that use it: the F22, the DJ 1929 and the wealth
 * percentile read one rate for a year, the first observado of the next January, whichever source
 * filled the series and whatever row an old fill left on 31 December. The dollar table is edited
 * for the file and restored.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { dollarObservadoAtYearEnd } from "./bcentralObservado.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { buildDj1929 } from "./dj1929/build.js";
import { buildF22Draft } from "./f22/draft.js";
import { availableF22TaxYears, buildF22Payload } from "./f22/payload.js";
import { ObservadoMissingError } from "./observadoRule.js";
import { writeOfficialObservadoRows } from "./sbifSyncDb.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { buildWealthPercentilePayload } from "./wealthPercentile.js";

const TABLES = ["fx_daily_bcentral", "rate_row_sources"];
const restoreTables = snapshotTables(TABLES);
const TODAY = chileCalendarTodayYmd();
const stored = db.prepare(`SELECT date, clp_per_usd AS clpPerUsd FROM fx_daily_bcentral ORDER BY date`).all() as { date: string; clpPerUsd: number }[];
/** The newest income year whose closing rate is out. */
const YEAR = availableF22TaxYears(TODAY)
  .map((y) => y - 1)
  .find((y) => stored.some((r) => r.date.startsWith(`${y + 1}-01`)))!;
const FIRST_JANUARY = stored.find((r) => r.date > `${YEAR}-12-31`)!;

const rates = () => ({
  f22: buildF22Payload(YEAR + 1).year_end_observado,
  dj1929: buildDj1929(buildF22Draft(YEAR + 1, TODAY), TODAY).year_end_observado,
  wealth: buildWealthPercentilePayload("clp").rows.find((r) => r.year === YEAR)!.fx_clp_per_usd,
});
const atRule = { f22: FIRST_JANUARY.clpPerUsd, dj1929: FIRST_JANUARY.clpPerUsd, wealth: FIRST_JANUARY.clpPerUsd };

afterEach(() => {
  restoreTables();
  clearAggregationCache();
});
afterAll(restoreTables);

describe("the closing dólar observado", () => {
  it("is the first January row on every page, also with a market close filled in on 31 December", () => {
    expect(rates()).toEqual(atRule);
    db.prepare(`INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, ?)`).run(`${YEAR}-12-31`, FIRST_JANUARY.clpPerUsd * 1.008);
    clearAggregationCache();
    expect(rates()).toEqual(atRule);
  });

  it.each(["sii", "bcentral"] as const)("is the same on an install only %s fills", (source) => {
    db.exec("DELETE FROM fx_daily_bcentral; DELETE FROM rate_row_sources");
    writeOfficialObservadoRows(stored, source, false);
    clearAggregationCache();
    expect(rates()).toEqual(atRule);
  });

  it("missing in a closed year throws instead of reading December's", () => {
    db.prepare(`DELETE FROM fx_daily_bcentral WHERE date = ?`).run(FIRST_JANUARY.date);
    clearAggregationCache();
    expect(() => dollarObservadoAtYearEnd(YEAR, TODAY)).toThrow(ObservadoMissingError);
    expect(() => buildF22Payload(YEAR + 1)).toThrow(ObservadoMissingError);
    expect(() => buildWealthPercentilePayload("clp")).toThrow(ObservadoMissingError);
  });

  it("not published yet in January's first days leaves the year provisional at December's last rate, valued at its end", () => {
    db.prepare(`DELETE FROM fx_daily_bcentral WHERE date > ?`).run(`${YEAR}-12-31`);
    clearAggregationCache();
    const today = `${YEAR + 1}-01-02`;
    const last = stored.filter((r) => r.date < `${YEAR}-12-31`).at(-1)!;
    const draft = buildF22Draft(YEAR + 1, today, { foreignFx: { load: () => ({ disposals: [], openLots: [] }) } });
    expect(draft).toMatchObject({ provisional: true, yearEndObservado: last.clpPerUsd });
    const dj = buildDj1929(draft, today);
    expect(dj.provisional).toBe(true);
    if (dj.valued_on != null) expect(dj.valued_on).toBe(`${YEAR}-12-31`);
  });

  it("every tax year of the synthetic person loads", () => {
    for (const taxYear of availableF22TaxYears(TODAY)) expect(buildF22Payload(taxYear).year_end_observado, String(taxYear)).toBeGreaterThan(0);
  });
});
