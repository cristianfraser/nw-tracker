/**
 * The year-end dólar observado when the series holds no 31 December row (an install that reads the
 * SII's table): the last published value stands in, and the F22, the DJ 1929 and the wealth
 * percentile each carry what stood in for what, until the day's own row exists. With the row
 * (Banco Central's series) nothing is flagged. The dollar table is edited for the file and restored.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dollarObservadoAtYearEnd, enterManualObservado } from "./bcentralObservado.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { buildDj1929 } from "./dj1929/build.js";
import { buildF22Draft } from "./f22/draft.js";
import { availableF22TaxYears, buildF22Payload } from "./f22/payload.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { buildWealthPercentilePayload } from "./wealthPercentile.js";

const restoreTables = snapshotTables(["fx_daily_bcentral", "rate_row_sources"]);
const TODAY = chileCalendarTodayYmd();
/** The newest año tributario whose income year has closed. */
const TAX_YEAR = availableF22TaxYears(TODAY).find((y) => `${y - 1}-12-31` < TODAY)!;
const YEAR_END = `${TAX_YEAR - 1}-12-31`;
const lastBefore = () =>
  (db.prepare(`SELECT date, clp_per_usd AS clp FROM fx_daily_bcentral WHERE date < ? ORDER BY date DESC LIMIT 1`).get(YEAR_END) as {
    date: string;
    clp: number;
  });
const dj1929 = () => buildDj1929(buildF22Draft(TAX_YEAR, TODAY), TODAY);
const wealthRow = () => buildWealthPercentilePayload("clp").rows.find((r) => r.as_of_date === YEAR_END)!;

afterAll(() => {
  restoreTables();
  clearAggregationCache();
});

describe("with the 31 December row, as Banco Central's series has it", () => {
  it("nothing is flagged on any page", () => {
    expect(dollarObservadoAtYearEnd(YEAR_END).substitution).toBeNull();
    expect(buildF22Payload(TAX_YEAR).year_end_observado_substitution).toBeNull();
    expect(dj1929().year_end_observado_substitution).toBeNull();
    expect(buildWealthPercentilePayload("clp").rows.every((r) => r.fx_substitution == null)).toBe(true);
  });
});

describe("without the 31 December row, as the SII's table leaves it", () => {
  let flag: { asked_date: string; used_date: string; reason: "day_not_published" };

  beforeAll(() => {
    db.prepare(`DELETE FROM fx_daily_bcentral WHERE date = ?`).run(YEAR_END);
    clearAggregationCache();
    flag = { asked_date: YEAR_END, used_date: lastBefore().date, reason: "day_not_published" };
  });

  it("the reader uses the last published value and says which day stood in", () => {
    expect(dollarObservadoAtYearEnd(YEAR_END)).toEqual({ clp: lastBefore().clp, substitution: flag });
  });

  it("the F22, the DJ 1929 and the wealth percentile carry the flag and convert at that value", () => {
    const f22 = buildF22Payload(TAX_YEAR);
    expect(f22.year_end_observado).toBe(lastBefore().clp);
    expect(f22.year_end_observado_substitution).toEqual(flag);
    const dj = dj1929();
    expect(dj.year_end_observado).toBe(lastBefore().clp);
    expect(dj.year_end_observado_substitution).toEqual(flag);
    const row = wealthRow();
    expect(row.fx_clp_per_usd).toBe(lastBefore().clp);
    expect(row.fx_substitution).toEqual(flag);
  });

  it("the open year, which reads the latest published rate, is not flagged", () => {
    const current = buildWealthPercentilePayload("clp").rows.find((r) => r.as_of_date === TODAY);
    expect(current?.fx_substitution).toBeNull();
  });

  it("the day entered by hand ends the flag everywhere, and its value is the one used", () => {
    enterManualObservado(YEAR_END, 777.77, TODAY);
    clearAggregationCache();
    expect(dollarObservadoAtYearEnd(YEAR_END)).toEqual({ clp: 777.77, substitution: null });
    const f22 = buildF22Payload(TAX_YEAR);
    expect(f22.year_end_observado).toBe(777.77);
    expect(f22.year_end_observado_substitution).toBeNull();
    expect(dj1929().year_end_observado_substitution).toBeNull();
    expect(wealthRow().fx_substitution).toBeNull();
  });
});
