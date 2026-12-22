import { describe, expect, it } from "vitest";
import type { UpcomingTimelineLaneDto } from "../../types";
import { HOLIDAY_SLOT_COUNT, holidaySlotsOf } from "../../holidayStyle";
import { barWidth, dayEdges, dayHeaderCells, gridDays, gridTimeline, lastRowHasRoom, markLeft, rangeBox, readRulerStyle, slotRows } from "./rulerGrid";

const FIRST = "2026-12-21";
const DAYS = 62;

function lane(over: Partial<UpcomingTimelineLaneDto>): UpcomingTimelineLaneDto {
  return {
    key: "k",
    kind: "promotion",
    name: "Test range",
    date: "2026-12-28",
    date_to: "2027-01-03",
    left: 0,
    width: 0,
    clipped_start: false,
    clipped_end: false,
    row: 0,
    state: "active",
    days_left: 1,
    starts_in_days: null,
    url: null,
    ...over,
  } as UpcomingTimelineLaneDto;
}

describe("the ruler's grid", () => {
  it("is off until a theme asks for it", () => {
    expect(readRulerStyle(() => "")).toBe("band");
    expect(readRulerStyle(() => " grid")).toBe("grid");
  });

  it("fills the width with whole-pixel columns that differ by one at most", () => {
    for (let width = 248; width <= 900; width += 1) {
      for (const days of [62, 67, 72]) {
        const edges = dayEdges(width, days);
        const widths = edges.slice(1).map((x, i) => x - edges[i]!);
        const total = Math.max(width, days * 4);
        const p = Math.floor(total / days);
        expect([edges[0], edges.at(-1), edges.length]).toEqual([0, total, days + 1]);
        expect(widths.every((w) => w === p || w === p + 1)).toBe(true);
      }
    }
  });

  it("draws more of the sent days when they fit at the ruler's pitch, never fewer than its own", () => {
    // 6px a day holds 62 with 3 px over; 5px holds 67, and 74 of which only 72 were sent; 100px not even 62.
    expect([375, 337, 371, 100].map((w) => gridDays(w, DAYS, 72))).toEqual([62, 67, 72, 62]);
    expect(gridDays(415, DAYS, 72)).toBe(69);
  });

  it("fills a row with whole-pixel slots for any number of countries", () => {
    expect(slotRows(18, 2)).toEqual([{ top: 0, height: 9 }, { top: 9, height: 9 }]);
    expect(slotRows(18, 3).map((s) => s.height)).toEqual([6, 6, 6]);
    for (const n of [1, 4, 5, 7]) expect(slotRows(18, n).reduce((sum, s) => sum + s.height, 0)).toBe(18);
  });

  it("puts both US calendars in one slot under Chile's", () => {
    expect(HOLIDAY_SLOT_COUNT).toBe(2);
    expect(holidaySlotsOf(["chile"])).toEqual([0]);
    expect(holidaySlotsOf(["nyse", "us_bank"])).toEqual([1]);
    expect(holidaySlotsOf(["us_bank", "chile"])).toEqual([0, 1]);
  });

  it("cuts the day row at each axis mark and at today", () => {
    const cells = dayHeaderCells({
      first: FIRST,
      days: DAYS,
      today: "2026-12-22",
      today_at: 1.5 / DAYS,
      axis: [
        { date: "2027-01-01", at: 0 },
        { date: "2027-01-08", at: 0 },
      ],
    });
    expect(cells).toEqual([
      { from: 0, to: 1, date: null, today: false },
      { from: 1, to: 11, date: "2026-12-22", today: true },
      { from: 11, to: 18, date: "2027-01-01", today: false },
      { from: 18, to: DAYS, date: "2027-01-08", today: false },
    ]);
  });

  it("draws a range from its first day to its last, and to the edge where it is cut", () => {
    const edges = dayEdges(DAYS * 6, DAYS);
    expect(rangeBox(lane({}), FIRST, edges)).toEqual({ left: 42, width: 42 });
    expect(rangeBox(lane({ date: "2026-12-01", clipped_start: true }), FIRST, edges)).toEqual({ left: 0, width: 84 });
    expect(rangeBox(lane({ date_to: "2027-06-01", clipped_end: true }), FIRST, edges)).toEqual({ left: 42, width: 330 });
  });

  it("keeps marks on whole pixels inside the grid", () => {
    const edges = dayEdges(DAYS * 6, DAYS);
    expect(markLeft(10, 5, edges)).toBe(60);
    expect(markLeft(0, 9, edges)).toBe(0);
    expect(markLeft(61, 9, edges)).toBe(363);
    expect([4, 6, 14].map((pitch) => barWidth(dayEdges(DAYS * pitch, DAYS)))).toEqual([3, 5, 9]);
    // One width on every day, whichever columns took a spare pixel.
    expect(barWidth(dayEdges(DAYS * 6 + 30, DAYS))).toBe(5);
  });

  it("finds room for the «more» link only past the last row's ranges", () => {
    const timeline = { first: FIRST, lane_rows: 2 };
    const edges = dayEdges(DAYS * 6, DAYS);
    const cut = lane({ clipped_end: true });
    expect(lastRowHasRoom([cut, lane({ row: 1 })], timeline, edges, 46)).toBe(true);
    expect(lastRowHasRoom([{ ...cut, row: 1 }], timeline, edges, 46)).toBe(false);
  });

  it("draws the first days of the longer window that fit, cutting what runs past them", () => {
    const extended = {
      first: FIRST,
      days: 72,
      months: [{ month: "2026-12", left: 0, width: 11 / 72 }, { month: "2027-03", left: 70 / 72, width: 2 / 72 }],
      weekends: [{ left: 66 / 72, width: 2 / 72 }, { left: 69 / 72, width: 2 / 72 }],
      axis: [{ date: "2027-03-01", at: 1 }],
      holidays: [],
      ticks: [{ date: "2027-02-25" }, { date: "2027-03-01" }],
      lanes: [
        lane({ date: "2027-02-20", date_to: "2027-03-02", row: 0 }),
        lane({ key: "late", date: "2027-02-27", date_to: "2027-03-02", row: 1 }),
      ],
      lane_rows: 2,
      more_lanes: 3,
    };
    // 67 days: FIRST through 2027-02-25.
    const t = gridTimeline({ days: DAYS, more_lanes: 1, extended } as unknown as Parameters<typeof gridTimeline>[0], 337);
    expect([t.days, t.last]).toEqual([67, "2027-02-25"]);
    expect(t.months).toEqual([expect.objectContaining({ month: "2026-12", from: 0, to: 11 })]);
    expect(t.weekends).toEqual([expect.objectContaining({ from: 66, to: 67 })]);
    expect(t.axis).toEqual([]);
    expect(t.ticks.map((x) => x.date)).toEqual(["2027-02-25"]);
    expect(t.lanes.map((l) => [l.key, l.clipped_end])).toEqual([["k", true]]);
    expect([t.lane_rows, t.more_lanes]).toEqual([1, 1]);
  });
});
