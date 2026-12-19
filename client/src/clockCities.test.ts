import { describe, expect, it } from "vitest";
import { CLOCK_CITIES, clocksPutBody, draftsFromClocks, moveClock, searchClockCities } from "./clockCities";
import type { DashboardClockDto } from "./types";

describe("clock settings list", () => {
  it("moves a row one place, and leaves the list alone at its ends", () => {
    expect(moveClock(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveClock(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveClock(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveClock(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("reads the stored clocks in position order and sends the list back in its order", () => {
    const stored = [
      { id: 7, position: 1, label: "Seoul", time_zone: "Asia/Seoul", market_id: "seoul", market_label: "KRX", shown: false, session: null },
      { id: 3, position: 0, label: "Santiago", time_zone: "America/Santiago", market_id: null, market_label: null, shown: true, session: null },
    ] as DashboardClockDto[];
    const drafts = draftsFromClocks(stored);
    expect(drafts.map((d) => d.id)).toEqual([3, 7]);
    const added = { key: "new:x", label: "Lima", time_zone: "America/Lima", market_id: null, shown: true };
    expect(clocksPutBody([...moveClock(drafts, 1, -1), added])).toEqual({
      clocks: [
        { id: 7, label: "Seoul", time_zone: "Asia/Seoul", market_id: "seoul", shown: false },
        { id: 3, label: "Santiago", time_zone: "America/Santiago", market_id: null, shown: true },
        { label: "Lima", time_zone: "America/Lima", market_id: null, shown: true },
      ],
    });
  });

  it("finds a city by its shown name, accents and case ignored", () => {
    const names: Record<string, string> = { sao_paulo: "São Paulo", seoul: "Seúl" };
    const nameOf = (c: { id: string }) => names[c.id] ?? c.id;
    expect(searchClockCities("sao", nameOf).map((c) => c.id)).toEqual(["sao_paulo"]);
    expect(searchClockCities("SEUL", nameOf).map((c) => c.id)).toEqual(["seoul"]);
    expect(searchClockCities("  ", nameOf)).toHaveLength(CLOCK_CITIES.length);
  });

  it("lists every city once, each in a zone this runtime knows", () => {
    expect(new Set(CLOCK_CITIES.map((c) => c.id)).size).toBe(CLOCK_CITIES.length);
    for (const c of CLOCK_CITIES) expect(() => new Intl.DateTimeFormat("en", { timeZone: c.timeZone })).not.toThrow();
  });
});
