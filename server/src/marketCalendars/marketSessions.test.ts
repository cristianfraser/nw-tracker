import { describe, expect, it } from "vitest";
import type { MarketCalendar, MarketSessionsPayload } from "nw-tracker-contracts";
import { db } from "../db.js";
import { IngestConflict, rolledBack } from "../ingestReceiver.js";
import { isMarketTradingDay, marketSessionTimes } from "../marketSession.js";
import { applyMarketSessions, marketSessionsCoverageConditionKey } from "./marketSessionsApply.js";
import { expandMarketCalendar, seedCalendar } from "./marketSessionsWrite.js";

const calendar = (over: Partial<MarketCalendar> = {}): MarketCalendar => ({
  calendar_code: "XTST",
  time_zone: "Asia/Tokyo",
  from: "2024-10-28",
  through: "2024-11-10",
  eras: [
    { from: "2024-10-28", open: "09:00", close: "15:00", break_start: "11:30", break_end: "12:30" },
    { from: "2024-11-05", open: "09:00", close: "15:30", break_start: "11:30", break_end: "12:30" },
  ],
  closed: ["2024-11-04"],
  special: { "2024-10-31": ["10:00", "15:00", null, null] },
  weekend: { "2024-11-09": ["09:00", "11:30", null, null] },
  ...over,
});

describe("expandMarketCalendar", () => {
  it("weekdays at their era's times, a special day at its own, closed days and weekends out, a weekend session in", () => {
    const s = expandMarketCalendar(calendar());
    expect(s.map((x) => x.date)).toEqual(["2024-10-28", "2024-10-29", "2024-10-30", "2024-10-31", "2024-11-01", "2024-11-05", "2024-11-06", "2024-11-07", "2024-11-08", "2024-11-09"]);
    expect(s.find((x) => x.date === "2024-11-01")).toMatchObject({ close: "15:00", break_start: "11:30" });
    expect(s.find((x) => x.date === "2024-11-05")).toMatchObject({ close: "15:30" });
    expect(s.find((x) => x.date === "2024-10-31")).toMatchObject({ open: "10:00", break_start: null });
  });

  it("refuses a listed day outside the window and a weekday before the first era", () => {
    expect(() => expandMarketCalendar(calendar({ closed: ["2024-12-02"] }))).toThrow(/outside/);
    expect(() => expandMarketCalendar(calendar({ from: "2024-10-25" }))).toThrow(/before the first era/);
  });
});

const payload = (calendars: MarketCalendar[]): MarketSessionsPayload => ({ read_at: "2026-12-16T12:00:00.000Z", library_version: "4.13.4", calendars });

describe("applyMarketSessions", () => {
  it("restates the NYSE's seeded sessions unchanged and lists a calendar no market uses", () => {
    const d = rolledBack(() => applyMarketSessions(payload([seedCalendar("XNYS"), calendar()])));
    expect(d.changes).toEqual([]);
    expect(d.unused_calendars).toEqual(["XTST"]);
  });

  it("moves a session and lists it as retimed", () => {
    rolledBack(() => {
      const nyse = seedCalendar("XNYS");
      const d = applyMarketSessions(payload([{ ...nyse, special: { ...nyse.special, "2026-12-24": ["09:30", "12:00", null, null] } }]));
      expect(d.changes).toEqual([{ market: "nyse", added: [], removed: [], retimed: ["2026-12-24"] }]);
      expect(marketSessionTimes("nyse", "2026-12-24")?.close).toBe(12 * 60);
    });
    expect(marketSessionTimes("nyse", "2026-12-24")?.close).toBe(13 * 60);
  });

  it("refuses an NYSE reading that disagrees with the NYSE holidays on file, writing nothing", () => {
    const nyse = seedCalendar("XNYS");
    const reading = { ...nyse, closed: nyse.closed.filter((d) => d !== "2026-11-26") };
    expect(() => rolledBack(() => applyMarketSessions(payload([reading])))).toThrow(IngestConflict);
    expect(isMarketTradingDay("nyse", "2026-11-26")).toBe(false);
  });

  it("raises a condition when a market's sessions end within a year of the read, and resolves it", () => {
    rolledBack(() => {
      const key = marketSessionsCoverageConditionKey("nyse");
      applyMarketSessions({ ...payload([seedCalendar("XNYS")]), read_at: "2030-06-01T12:00:00.000Z" });
      const open = () => (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { n: number }).n;
      expect(open()).toBe(1);
      applyMarketSessions(payload([seedCalendar("XNYS")]));
      expect(open()).toBe(0);
    });
  });
});
