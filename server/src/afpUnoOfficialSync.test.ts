import { describe, expect, it } from "vitest";
import type { ChileWallClock } from "./chileDate.js";
import { isAfpUnoOfficialStale, upsertAfpDisplayRows } from "./afpUnoOfficialSync.js";
import { db } from "./db.js";
import { writeFundUnitSeriesRows } from "./fundUnitDaily.js";
import { rolledBack } from "./ingestReceiver.js";

function at(ymd: string, hour: number): ChileWallClock {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  return { ymd, year: y, month: m, day: d, hour, minute: 0 } as ChileWallClock;
}

// 2026-10-02 is a Friday; 10-03/04 the weekend; 10-05 → 10-09 Monday → Friday.
describe("afp_uno official schedule (value of D due at 18:00 on the next business day)", () => {
  it("is stale only once the due value is missing", () => {
    expect(isAfpUnoOfficialStale(at("2026-10-05", 17), "2026-10-01")).toBe(false);
    expect(isAfpUnoOfficialStale(at("2026-10-05", 18), "2026-10-01")).toBe(true);
    expect(isAfpUnoOfficialStale(at("2026-10-05", 18), "2026-10-04")).toBe(false);
    expect(isAfpUnoOfficialStale(at("2026-10-05", 18), null)).toBe(true);
  });
});

describe("upsertAfpDisplayRows", () => {
  const KEY = "afp_vitestcurrency_cuota_g1";
  const rows = ["2026-10-05", "2026-10-06"].map((day) => ({ day, unit_value: 100, official_day: day }));
  const stored = () => db.prepare(`SELECT day, unit_value, currency FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).all(KEY);

  it("writes a new series in pesos, and nothing to one in another currency", () => {
    rolledBack(() => {
      expect(upsertAfpDisplayRows(KEY, "vitestcurrency", rows, false)).toEqual({ written: 2, restated: [] });
      expect(stored()).toEqual(rows.map((r) => ({ day: r.day, unit_value: 100, currency: "clp" })));
    });
    rolledBack(() => {
      writeFundUnitSeriesRows({ seriesKey: KEY, currency: "usd", rows: [{ day: "2026-10-06", unit_value: 7 }] });
      for (const dryRun of [true, false]) expect(() => upsertAfpDisplayRows(KEY, "vitestcurrency", rows, dryRun)).toThrow(/quoted in USD/);
      expect(stored()).toEqual([{ day: "2026-10-06", unit_value: 7, currency: "usd" }]);
    });
  });
});
