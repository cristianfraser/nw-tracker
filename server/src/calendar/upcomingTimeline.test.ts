import { describe, expect, it } from "vitest";
import type { CalendarEventDto, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { mergedOrder } from "./upcomingIncoming.js";
import { buildUpcomingTimeline } from "./upcomingTimeline.js";

/** The ruler over two months (docs/history/santander-promos-calendar-plan.md §4): synthetic months and events, no database. */
const TODAY = "2096-12-03";
const NO_HOLIDAYS = (): [] => [];
type Month = UpcomingPaymentsDto["months"][number];

function item(key: string, due: string, amountInUnit: number, o: Partial<Month["items"][number]> = {}): Month["items"][number] {
  return { key, due_iso: due, amount_in_unit: amountInUnit, overdue: false, due_soon: null, ...o } as Month["items"][number];
}
function note(key: string, kind: "card_close" | "delivery", date: string, o: Partial<Month["notes"][number]> = {}): Month["notes"][number] {
  return { key, kind, date, status: "upcoming", ...o } as Month["notes"][number];
}
function month(pay_month: string, parts: Partial<Pick<Month, "items" | "incoming" | "notes">> = {}): Month {
  return { pay_month, total: 0, items: [], incoming: [], notes: [], order: [], ...parts };
}
function range(key: string, kind: "promotion" | "delivery", date: string, dateTo: string, o: Partial<CalendarEventDto> = {}): CalendarEventDto {
  return {
    key,
    kind,
    date,
    date_to: dateTo,
    ongoing: date < TODAY && dateTo >= TODAY,
    status: "upcoming",
    name: key,
    route_path: kind === "promotion" ? "https://bank.vitest.test/promo" : null,
    ...o,
  } as CalendarEventDto;
}

const DEC = month("2096-12", {
  items: [item("card", "2096-12-05", 600), item("hip", "2096-12-05", 400), item("hoa", "2096-12-10", 250)],
  incoming: [{ key: "sal", kind: "salary", date: "2096-12-30", status: "upcoming", amount_in_unit: 2350 } as Month["incoming"][number]],
  notes: [note("close", "card_close", "2096-12-22"), note("parcel", "delivery", "2096-12-04", { status: "tomorrow" })],
});
const JAN = month("2097-01", { items: [item("card2", "2097-01-05", 500)] });

describe("the ruler's days", () => {
  const t = buildUpcomingTimeline([DEC, JAN], [], TODAY, NO_HOLIDAYS);

  it("rolls from yesterday to 60 days after today, with month blocks cut to it, weekends and an axis", () => {
    expect([t.first, t.last, t.days, t.today]).toEqual(["2096-12-02", "2097-02-01", 62, TODAY]);
    expect(t.today_at).toBeCloseTo(1.5 / 62, 3);
    expect(t.months).toEqual([
      { month: "2096-12", left: 0, width: 0.4839 },
      { month: "2097-01", left: 0.4839, width: 0.5 },
      { month: "2097-02", left: 0.9839, width: 0.0161 },
    ]);
    expect(t.axis.map((a) => a.date)).toEqual(["2096-12-08", "2096-12-15", "2096-12-22", "2097-01-01", "2097-01-08", "2097-01-15", "2097-01-22", "2097-02-01"]);
    // Saturday and Sunday are one run (never wider than two days).
    expect(t.weekends.every((w) => w.width <= 2 / 62 + 1e-4)).toBe(true);
  });

  it("is always yesterday through 60 days ahead, whatever months the lists hold", () => {
    const empty = buildUpcomingTimeline([], [], TODAY, NO_HOLIDAYS);
    expect([empty.first, empty.last]).toEqual(["2096-12-02", "2097-02-01"]);
    expect(empty.ticks).toEqual([]);
    expect(empty.lane_rows).toBe(0);
    // A quiet month never shifts the ruler or stretches it over a gap: a later month's rows stay off it.
    const later = buildUpcomingTimeline([month("2097-05")], [], TODAY, NO_HOLIDAYS);
    expect([later.first, later.last]).toEqual(["2096-12-02", "2097-02-01"]);
    expect(later.today_at).not.toBeNull();
    expect(later.ticks).toEqual([]);
  });
});

describe("ticks", () => {
  const t = buildUpcomingTimeline([DEC, JAN], [], TODAY, NO_HOLIDAYS);
  const tick = (date: string, kind: string) => t.ticks.find((x) => x.date === date && x.kind === kind)!;

  it("sums a day's payments into one tick whose height is the share of the busiest day", () => {
    expect(tick("2096-12-05", "payment")).toMatchObject({ ratio: 1, amount_in_unit: 1000, row_keys: ["card", "hip"] });
    expect(tick("2096-12-10", "payment").ratio).toBeCloseTo(0.25, 4);
    expect(tick("2097-01-05", "payment").ratio).toBeCloseTo(0.5, 4);
  });

  it("gives money in, closes and deliveries their own kind with no height, stacked on a shared day", () => {
    expect(tick("2096-12-30", "incoming")).toMatchObject({ ratio: null, amount_in_unit: 2350, row_keys: ["sal"] });
    expect(tick("2096-12-22", "close")).toMatchObject({ ratio: null, amount_in_unit: null });
    expect(tick("2096-12-04", "delivery")).toMatchObject({ soon: "tomorrow", row_keys: ["parcel"] });
    const same = buildUpcomingTimeline([month("2096-12", { items: [item("a", "2096-12-22", 10)], notes: [note("c", "card_close", "2096-12-22")] })], [], TODAY, NO_HOLIDAYS);
    expect(same.ticks.map((x) => [x.kind, x.stack])).toEqual([["payment", 0], ["close", 1]]);
  });

  it("stacks a day's marks in the order of the lists' rows: money in, payments, then notes", () => {
    const items = [item("a", "2096-12-22", 10)];
    const incoming = [{ key: "sal", kind: "salary", date: "2096-12-22", status: "upcoming", amount_in_unit: 5 } as Month["incoming"][number]];
    const notes = [note("c", "card_close", "2096-12-22")];
    const m = month("2096-12", { items, incoming, notes });
    m.order = mergedOrder(items, incoming, notes);
    const r = buildUpcomingTimeline([m], [], TODAY, NO_HOLIDAYS);
    expect(r.ticks.map((x) => [x.kind, x.stack, x.row_keys[0]])).toEqual([["incoming", 0, "sal"], ["payment", 1, "a"], ["close", 2, "c"]]);
  });

  it("puts an overdue payment from before the ruler on its first day, marked late, and leaves later months out", () => {
    const m = month("2096-12", { items: [item("old", "2096-11-20", 90, { overdue: true })] });
    const far = month("2097-05", { items: [item("far", "2097-05-02", 90)] });
    const r = buildUpcomingTimeline([m, month("2097-01"), far], [], TODAY, NO_HOLIDAYS);
    expect(r.ticks).toHaveLength(1);
    expect(r.ticks[0]).toMatchObject({ date: "2096-12-02", late: true, row_keys: ["old"] });
  });
});

describe("the months the tile lists", () => {
  it("lists every month the ruler reaches, so a row early in the month after next has its tick and its row", () => {
    // TODAY + 60 = 2097-02-01: a cuota due that day is on the ruler, in the third month.
    const feb = month("2097-02", { items: [item("mortgage|1|36", "2097-02-01", 300)] });
    const t = buildUpcomingTimeline([DEC, JAN, feb, month("2097-03", { items: [item("later", "2097-03-05", 10)] })], [], TODAY, NO_HOLIDAYS);
    expect(t.ticks.some((x) => x.row_keys.includes("mortgage|1|36"))).toBe(true);
    expect(t.list_months).toBe(3);
  });

  it("lists at least the first two months, fewer only when the block has fewer", () => {
    expect(buildUpcomingTimeline([DEC, JAN], [], TODAY, NO_HOLIDAYS).list_months).toBe(2);
    expect(buildUpcomingTimeline([month("2097-04"), month("2097-05"), month("2097-06")], [], TODAY, NO_HOLIDAYS).list_months).toBe(2);
    expect(buildUpcomingTimeline([DEC], [], TODAY, NO_HOLIDAYS).list_months).toBe(1);
    expect(buildUpcomingTimeline([], [], TODAY, NO_HOLIDAYS).list_months).toBe(0);
  });

  it("names a listed row with every tick on any day of the month", () => {
    for (let d = 1; d <= 31; d += 1) {
      const today = `2097-01-${String(d).padStart(2, "0")}`;
      const months = ["2097-01", "2097-02", "2097-03", "2097-04"].map((m) =>
        month(m, { items: Array.from({ length: 28 }, (_, i) => item(`${m}|${i + 1}`, `${m}-${String(i + 1).padStart(2, "0")}`, 10)) })
      );
      const t = buildUpcomingTimeline(months, [], today, NO_HOLIDAYS);
      const listed = new Set(months.slice(0, t.list_months).flatMap((m) => m.items.map((i) => i.key)));
      expect(t.ticks.flatMap((x) => x.row_keys).every((k) => listed.has(k))).toBe(true);
    }
  });
});

describe("lanes", () => {
  it("clips a promotion that started before the ruler and names it in its bar", () => {
    const t = buildUpcomingTimeline([DEC, JAN], [range("p1", "promotion", "2096-11-27", "2096-12-31")], TODAY, NO_HOLIDAYS);
    expect(t.lane_rows).toBe(1);
    expect(t.lanes).toEqual([
      expect.objectContaining({
        key: "p1",
        kind: "promotion",
        state: "ongoing",
        left: 0,
        clipped_start: true,
        clipped_end: false,
        days_left: 28,
        starts_in_days: null,
        row: 0,
        external: true,
        date_to: "2096-12-31",
      }),
    ]);
    expect(t.lanes[0]!.width).toBeCloseTo(30 / 62, 3);
  });

  it("marks a promotion that starts later as future with the days until it starts, and does not clip it", () => {
    const t = buildUpcomingTimeline([DEC, JAN], [range("p2", "promotion", "2096-12-12", "2096-12-14")], TODAY, NO_HOLIDAYS);
    expect(t.lanes[0]).toMatchObject({ state: "future", starts_in_days: 9, days_left: 11, clipped_start: false });
  });

  it("packs lanes that do not meet on one row and sends the rest to a second", () => {
    const events = [
      range("a", "promotion", "2096-12-02", "2096-12-04"),
      range("b", "promotion", "2096-12-03", "2096-12-05"),
      range("c", "promotion", "2097-01-25", "2097-01-28", { status: "upcoming" }),
    ];
    const t = buildUpcomingTimeline([DEC, JAN], events, TODAY, NO_HOLIDAYS);
    const row = (k: string) => t.lanes.find((l) => l.key === k)!.row;
    expect(row("a")).toBe(0);
    expect(row("b")).toBe(1);
    expect(t.lane_rows).toBe(2);
  });

  it("draws three lanes at most, ongoing first, and counts the rest", () => {
    const events = [
      range("f1", "promotion", "2096-12-20", "2096-12-22"),
      range("f2", "promotion", "2096-12-21", "2096-12-23"),
      range("o1", "promotion", "2096-12-01", "2096-12-31"),
      range("f3", "promotion", "2096-12-24", "2096-12-26"),
      range("f4", "promotion", "2096-12-27", "2096-12-28"),
    ];
    const t = buildUpcomingTimeline([DEC, JAN], events, TODAY, NO_HOLIDAYS);
    expect(t.lanes.map((l) => l.key)).toEqual(["o1", "f1", "f2"]);
    expect(t.more_lanes).toBe(2);
    expect(t.lane_rows).toBeLessThanOrEqual(3);
  });

  it("draws a delivery lane only for a window of more than one day that is not late", () => {
    const events = [
      range("delivery|1", "delivery", "2096-12-26", "2097-01-04"),
      range("delivery|2", "delivery", "2096-12-10", "2096-12-10"),
      range("delivery|3", "delivery", "2096-11-28", "2096-12-01", { status: "late" }),
    ];
    const t = buildUpcomingTimeline([DEC, JAN], events, TODAY, NO_HOLIDAYS);
    expect(t.lanes.map((l) => l.key)).toEqual(["delivery|1"]);
    expect(t.lanes[0]).toMatchObject({ kind: "delivery", external: false, route_path: null, state: "future", clipped_start: false });
  });

  it("leaves an ended promotion and a range outside the ruler out, and clips the end", () => {
    const events = [
      range("done", "promotion", "2096-11-01", "2096-12-02", { status: "done" }),
      range("past", "promotion", "2096-10-01", "2096-10-20"),
      range("long", "promotion", "2097-01-20", "2097-03-01"),
    ];
    const t = buildUpcomingTimeline([DEC, JAN], events, TODAY, NO_HOLIDAYS);
    expect(t.lanes.map((l) => l.key)).toEqual(["long"]);
    expect(t.lanes[0]).toMatchObject({ clipped_end: true });
    expect(t.lanes[0]!.left + t.lanes[0]!.width).toBeCloseTo(1, 3);
  });

  it("keeps the ticks and draws no lane rows when no range is on the ruler", () => {
    const t = buildUpcomingTimeline([DEC, JAN], [], TODAY, NO_HOLIDAYS);
    expect(t.lanes).toEqual([]);
    expect(t.lane_rows).toBe(0);
    expect(t.more_lanes).toBe(0);
    expect(t.ticks.length).toBeGreaterThan(0);
  });
});

describe("the ruler's holidays", () => {
  it("draws each holiday day at its centre, a weekend one too, with every calendar that closes it in order", () => {
    const named: Record<string, { calendar: "chile" | "nyse" | "us_bank"; key: string }[]> = {
      "2096-12-08": [{ calendar: "chile", key: "immaculate_conception" }],
      "2096-12-25": [
        { calendar: "chile", key: "christmas" },
        { calendar: "nyse", key: "christmas" },
        { calendar: "us_bank", key: "christmas" },
      ],
      "2097-01-01": [
        { calendar: "nyse", key: "new_year" },
        { calendar: "us_bank", key: "new_year" },
      ],
    };
    const t = buildUpcomingTimeline([DEC, JAN], [], TODAY, (ymd) => named[ymd] ?? []);
    expect(t.holidays.map((h) => [h.date, h.calendars])).toEqual(Object.entries(named));
    expect(t.holidays[0]!.at).toBeCloseTo(6.5 / t.days, 4);
  });
});

describe("the longer window", () => {
  const events = [range("near", "promotion", "2096-12-10", "2096-12-12"), range("beyond", "promotion", "2097-02-05", "2097-02-20")];
  const feb = month("2097-02", { items: [item("extra", "2097-02-06", 100)] });
  const march = month("2097-03", { items: [item("later", "2097-03-05", 10)] });
  const t = buildUpcomingTimeline([DEC, JAN, feb, march], events, TODAY, (ymd) => (ymd === "2097-02-08" ? [{ calendar: "chile", key: "test" }] : []));

  it("runs ten days past the ruler with that stretch's ticks, ranges and holidays", () => {
    expect([t.extended.first, t.extended.last, t.extended.days]).toEqual([t.first, "2097-02-11", t.days + 10]);
    expect(t.extended.ticks.filter((x) => x.date > t.last).map((x) => x.row_keys)).toEqual([["extra"]]);
    expect(t.extended.lanes.map((l) => l.key)).toEqual(["near", "beyond"]);
    expect(t.extended.holidays.map((h) => h.date)).toEqual(["2097-02-08"]);
  });

  it("leaves the ruler itself as it was", () => {
    expect([t.last, t.days, t.list_months]).toEqual(["2097-02-01", 62, 3]);
    expect(t.lanes.map((l) => l.key)).toEqual(["near"]);
    expect(t.holidays).toEqual([]);
    expect(t.ticks.some((x) => x.row_keys.includes("extra"))).toBe(false);
  });
});
