import { describe, expect, it } from "vitest";
import {
  clockDimmed,
  clockFace,
  clockTooltipLines,
  clocksRefetchDelayMs,
  formatClockDuration,
  PAST_EDGE_RETRY_MS,
  shownClocks,
} from "./dashboardClocks";
import { formatUtcOffset, zonedWallClock } from "./formatDateLabel";
import type { DashboardClockDto } from "./types";

/** Echoes the key and its options, so a test reads which line was built, not its translation. */
const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key);

function clock(over: Partial<DashboardClockDto> = {}): DashboardClockDto {
  return {
    id: 1,
    position: 0,
    label: "New York",
    time_zone: "America/New_York",
    market_id: "nyse",
    market_label: "NYSE",
    shown: true,
    session: { state: "open", next_edge: "close", next_edge_at: "2026-12-21T21:00:00.000Z" },
    ...over,
  } as DashboardClockDto;
}

describe("zoned wall clock and UTC offset", () => {
  it("follows each zone's daylight saving", () => {
    const december = new Date("2026-12-21T15:04:00Z");
    const july = new Date("2026-07-21T15:04:00Z");
    expect(formatUtcOffset(december, "America/Santiago")).toBe("UTC−3");
    expect(formatUtcOffset(july, "America/Santiago")).toBe("UTC−4");
    expect(formatUtcOffset(december, "America/New_York")).toBe("UTC−5");
    expect(formatUtcOffset(july, "America/New_York")).toBe("UTC−4");
  });

  it("writes half-hour and zero offsets", () => {
    const at = new Date("2026-12-21T15:04:00Z");
    expect(formatUtcOffset(at, "Asia/Kolkata")).toBe("UTC+5:30");
    expect(formatUtcOffset(at, "Europe/London")).toBe("UTC+0");
  });

  it("reads the day, the 24-hour time and the weekday on the zone's wall clock", () => {
    const at = new Date("2026-12-21T15:04:00Z"); // a Monday
    expect(zonedWallClock(at, "Asia/Seoul")).toEqual({ ymd: "2026-12-22", hm: "00:04", weekday: 2 });
    expect(zonedWallClock(at, "America/New_York")).toEqual({ ymd: "2026-12-21", hm: "10:04", weekday: 1 });
  });
});

describe("clock face", () => {
  it("dims only a closed market", () => {
    expect(clockDimmed(clock({ session: { state: "closed", next_edge: "open", next_edge_at: null } as DashboardClockDto["session"] }))).toBe(true);
    expect(clockDimmed(clock())).toBe(false);
    expect(clockDimmed(clock({ session: { state: "unknown", next_edge: null, next_edge_at: null } as DashboardClockDto["session"] }))).toBe(false);
    expect(clockDimmed(clock({ market_id: null, market_label: null, session: null }))).toBe(false);
  });

  it("shows the city, offset and HH:MM in its zone", () => {
    expect(clockFace(clock(), new Date("2026-12-21T15:04:59Z"), "24h")).toEqual({
      label: "New York",
      offset: "UTC−5",
      time: "10:04",
      half: null,
      dimmed: false,
      hands: { hour: 302, minute: 24 },
    });
  });

  it("points the analog hands at the zone's wall time, the hour hand moving with the minutes", () => {
    expect(clockFace(clock(), new Date("2026-12-21T17:00:00Z"), "24h").hands).toEqual({ hour: 0, minute: 0 });
    expect(clockFace(clock(), new Date("2026-12-21T20:30:00Z"), "24h").hands).toEqual({ hour: 105, minute: 180 });
    expect(clockFace(clock(), new Date("2026-12-22T04:45:00Z"), "24h").hands).toEqual({ hour: 352.5, minute: 270 });
  });

  it("writes the time in 12 hours with its half of the day when asked", () => {
    expect(clockFace(clock(), new Date("2026-12-21T15:04:59Z"), "12h")).toMatchObject({ time: "10:04", half: "am" });
    expect(clockFace(clock(), new Date("2026-12-21T05:30:00Z"), "12h")).toMatchObject({ time: "12:30", half: "am" });
    expect(clockFace(clock(), new Date("2026-12-21T17:00:00Z"), "12h")).toMatchObject({ time: "12:00", half: "pm" });
    expect(clockFace(clock(), new Date("2026-12-21T23:59:00Z"), "12h")).toMatchObject({ time: "6:59", half: "pm" });
  });

  it("lists the shown clocks in position order", () => {
    const list = [clock({ id: 1, position: 2 }), clock({ id: 2, position: 0 }), clock({ id: 3, position: 1, shown: false })];
    expect(shownClocks(list).map((c) => c.id)).toEqual([2, 1]);
  });
});

describe("clock tooltip", () => {
  it("an open market closing the same day: state, then the close time and how long until it", () => {
    const lines = clockTooltipLines(clock(), new Date("2026-12-21T17:30:00Z"), "24h", t);
    expect(lines).toEqual([
      'dashboard.clocks.state.open {"market":"NYSE"}',
      'dashboard.clocks.closesIn {"time":"16:00","in":"dashboard.clocks.hoursMinutes {\\"h\\":3,\\"m\\":\\"30\\"}"}',
    ]);
  });

  it("a closed market opening another day: the weekday and time on the city's clock", () => {
    const c = clock({ session: { state: "closed", next_edge: "open", next_edge_at: "2026-12-21T14:30:00.000Z" } as DashboardClockDto["session"] });
    // Saturday 2026-12-19 12:00 in New York; Monday 09:30 opens.
    expect(clockTooltipLines(c, new Date("2026-12-19T17:00:00Z"), "24h", t)).toEqual([
      'dashboard.clocks.state.closed {"market":"NYSE"}',
      'dashboard.clocks.opensOn {"day":"common.weekdayShort.1","time":"09:30"}',
    ]);
  });

  it("writes the edge time in the viewer's 12-hour format", () => {
    const lines = clockTooltipLines(clock(), new Date("2026-12-21T17:30:00Z"), "12h", t);
    expect(lines[1]).toContain('"time":"4:00\u00a0dashboard.clocks.pm"');
  });

  it("adds the city's date when it is not Chile's", () => {
    const seoul = clock({ label: "Seoul", time_zone: "Asia/Seoul", market_id: null, market_label: null, session: null });
    // 2026-12-21 15:04 UTC: Monday 12:04 in Santiago, Tuesday 00:04 in Seoul.
    expect(clockTooltipLines(seoul, new Date("2026-12-21T15:04:00Z"), "24h", t)).toEqual([
      'dashboard.clocks.cityDate {"day":"common.weekdayShort.2","date":"2026-12-22","city":"Seoul"}',
    ]);
  });

  it("is empty for a clock with no market on Chile's day", () => {
    const lima = clock({ label: "Lima", time_zone: "America/Lima", market_id: null, market_label: null, session: null });
    expect(clockTooltipLines(lima, new Date("2026-12-21T15:04:00Z"), "24h", t)).toEqual([]);
  });

  it("rounds a duration up to the minute", () => {
    expect(formatClockDuration(30_000, t)).toBe('dashboard.clocks.minutes {"m":1}');
    expect(formatClockDuration(2 * 3_600_000, t)).toBe('dashboard.clocks.hours {"h":2}');
    expect(formatClockDuration(3_600_000 + 5 * 60_000 - 1, t)).toBe('dashboard.clocks.hoursMinutes {"h":1,"m":"05"}');
  });
});

describe("clocks re-read at the next edge", () => {
  const now = Date.parse("2026-12-21T17:30:00Z");

  it("waits until a second after the earliest shown edge", () => {
    const list = [
      clock({ id: 1 }), // 21:00Z
      clock({ id: 2, session: { state: "open", next_edge: "close", next_edge_at: "2026-12-21T18:00:00.000Z" } as DashboardClockDto["session"] }),
      clock({ id: 3, shown: false, session: { state: "open", next_edge: "close", next_edge_at: "2026-12-21T17:31:00.000Z" } as DashboardClockDto["session"] }),
    ];
    expect(clocksRefetchDelayMs(list, now)).toBe(30 * 60_000 + 1000);
  });

  it("an edge already past waits a minute, and no edge means no re-read", () => {
    expect(clocksRefetchDelayMs([clock({ session: { state: "open", next_edge: "close", next_edge_at: "2026-12-21T17:00:00.000Z" } as DashboardClockDto["session"] })], now)).toBe(PAST_EDGE_RETRY_MS);
    expect(clocksRefetchDelayMs([clock({ market_id: null, session: null })], now)).toBeNull();
  });
});
