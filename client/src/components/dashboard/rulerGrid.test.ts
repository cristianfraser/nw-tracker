import { describe, expect, it } from "vitest";
import type { UpcomingTimelineLaneDto } from "../../types";
import { HOLIDAY_SLOT_COUNT, holidaySlotsOf } from "../../holidayStyle";
import { barWidth, dayHeaderCells, dayPitch, lastRowHasRoom, markLeft, rangeBox, readRulerStyle, slotRows } from "./rulerGrid";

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

  it("gives a day the widest whole pitch that fits, never under 4", () => {
    expect([375, 337, 322, 652, 100].map((w) => dayPitch(w, DAYS))).toEqual([6, 5, 5, 10, 4]);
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
    const timeline = { first: FIRST, days: DAYS };
    expect(rangeBox(lane({}), timeline, 6)).toEqual({ left: 42, width: 42 });
    expect(rangeBox(lane({ date: "2026-12-01", clipped_start: true }), timeline, 6)).toEqual({ left: 0, width: 84 });
    expect(rangeBox(lane({ date_to: "2027-06-01", clipped_end: true }), timeline, 6)).toEqual({ left: 42, width: 330 });
  });

  it("keeps marks on whole pixels inside the grid", () => {
    expect(markLeft(10, 5, 6, DAYS)).toBe(60);
    expect(markLeft(0, 9, 6, DAYS)).toBe(0);
    expect(markLeft(61, 9, 6, DAYS)).toBe(363);
    expect([4, 6, 14].map(barWidth)).toEqual([3, 5, 9]);
  });

  it("finds room for the «more» link only past the last row's ranges", () => {
    const timeline = { first: FIRST, days: DAYS, lane_rows: 2 };
    const cut = lane({ clipped_end: true });
    expect(lastRowHasRoom([cut, lane({ row: 1 })], timeline, 6, 46)).toBe(true);
    expect(lastRowHasRoom([{ ...cut, row: 1 }], timeline, 6, 46)).toBe(false);
  });
});
