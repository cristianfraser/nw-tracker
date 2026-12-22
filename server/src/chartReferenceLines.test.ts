import { afterAll, describe, expect, it } from "vitest";
import { HOME_NET_WORTH_SURFACE } from "nw-tracker-contracts/requests/referenceLines";
import { createChartReferenceLine, deleteChartReferenceLine, listChartReferenceLines } from "./chartReferenceLines.js";
import { db } from "./db.js";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import { getDashboardChartShape, getDashboardValuationTimeseries } from "./valuationTimeseries.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["chart_reference_lines"]);
afterAll(restoreTables);

const surface = HOME_NET_WORTH_SURFACE;
/** An amount no other fixture uses. */
const AMOUNT = 317_000;

const addedId = () => listChartReferenceLines(surface).custom.find((l) => l.amount === AMOUNT)!.id;

describe("added chart reference lines", () => {
  it("stores a level as coins of its currency and refuses a level already drawn", () => {
    createChartReferenceLine({ surface, amount: AMOUNT, currency: "usd" });
    expect(db.prepare(`SELECT amount_minor FROM chart_reference_lines WHERE id = ?`).pluck().get(addedId())).toBe(AMOUNT * 100);
    expect(() => createChartReferenceLine({ surface, amount: AMOUNT, currency: "usd" })).toThrow("already drawn");
    expect(() => createChartReferenceLine({ surface, amount: 250_000, currency: "usd" })).toThrow("already drawn");
    expect(() => createChartReferenceLine({ surface, amount: 5, currency: "zzz" })).toThrow("not a loaded currency");
  });

  it("puts the level on every chart payload, in the request unit", () => {
    const id = addedId();
    const key = `custom_ref_${id}`;
    const usd = getDashboardValuationTimeseries("usd").overview;
    expect(usd.lines.find((l) => l.dataKey === key)).toMatchObject({
      custom: true,
      reference_id: id,
      level_amount: AMOUNT,
      level_currency: "usd",
      valueSeriesType: "reference",
    });
    expect(usd.points.at(-1)![key]).toBe(AMOUNT);
    expect(getDashboardOverviewDaily("usd", 30).points.at(-1)![key as `custom_ref_${string}`]).toBe(AMOUNT);
    const clp = getDashboardOverviewDaily("clp", 30).points.at(-1)!;
    expect(clp[key as `custom_ref_${string}`]! / clp.usd_100k!).toBeCloseTo(AMOUNT / 100_000, 6);
    expect(getDashboardChartShape().overview_lines.map((l) => l.dataKey)).toContain(key);
  });

  it("leaves the payloads once deleted", () => {
    const id = addedId();
    expect(deleteChartReferenceLine(id)).toBe(true);
    expect(deleteChartReferenceLine(id)).toBe(false);
    const lines = getDashboardValuationTimeseries("usd").overview.lines;
    expect(lines.map((l) => l.dataKey)).not.toContain(`custom_ref_${id}`);
  });
});
