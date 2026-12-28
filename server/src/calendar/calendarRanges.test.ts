import { afterAll, describe, expect, it } from "vitest";
import { addDaysIso } from "nw-tracker-contracts";
import { addCalendarMonths, monthEndUtcYmd } from "nw-tracker-contracts";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";
import type { OpenShipment } from "../shipments.js";
import { buildCalendarPayloadFor, buildCalendarPayload, calendarEventsInUnit } from "./calendarPayload.js";
import { deliveryEvent, promotionEvents } from "./calendarEvents.js";
import { withUpcomingIncoming } from "./upcomingIncoming.js";

/**
 * Ranges on the calendar (docs/calendar-plan.md «Ranges»): promotions from `card_promotions`
 * (newest of an overlapping page, the first-seen Chile day, ended ones kept), `ongoing`, the
 * month's `ranges` clipped and its days' `range_keys`, a delivery's `date_to`. Synthetic pages of a
 * made-up address; the rows are removed afterwards.
 */
const BASE = "https://calranges.vitest.test";
const TODAY = chileCalendarTodayYmd();

let seq = 0;
function promo(o: { url: string; from: string | null; until: string; firstSeen?: string }): number {
  const seen = o.firstSeen ?? `${o.from ?? o.until}T12:00:00.000Z`;
  return Number(
    db
      .prepare(
        `INSERT INTO card_promotions (issuer, source_url, title, installments, valid_from, valid_until, raw_text, first_seen_at, last_seen_at)
         VALUES ('santander', ?, 'VITEST 3 CUOTAS', 3, ?, ?, ?, ?, ?)`
      )
      .run(o.url, o.from, o.until, `vitest wording ${++seq}`, seen, seen).lastInsertRowid
  );
}

afterAll(() => {
  db.prepare(`DELETE FROM card_promotions WHERE source_url LIKE ?`).run(`${BASE}/%`);
});

describe("promotion events", () => {
  const T = "2096-06-10";
  const range = { from: "2096-06-01", to: "2096-07-31" };
  const keys = (events: { key: string }[]) => events.map((e) => e.key);

  it("shows only the newest row among overlapping rows of one page, and a later one that does not overlap", () => {
    const old = promo({ url: `${BASE}/ext`, from: "2096-06-01", until: "2096-06-05" });
    const extended = promo({ url: `${BASE}/ext`, from: "2096-06-01", until: "2096-06-20" });
    const next = promo({ url: `${BASE}/ext`, from: "2096-07-10", until: "2096-07-20" });
    const shown = keys(promotionEvents(T, range));
    expect(shown).not.toContain(`promotion:${old}`);
    expect(shown).toContain(`promotion:${extended}`);
    expect(shown).toContain(`promotion:${next}`);
  });

  it("starts a promotion with no stated first day on the Chile day it was first seen", () => {
    // 02:00 UTC in June is the evening of the 7th in Chile.
    const id = promo({ url: `${BASE}/unstated`, from: null, until: "2096-06-30", firstSeen: "2096-06-08T02:00:00.000Z" });
    const e = promotionEvents(T, range).find((x) => x.key === `promotion:${id}`)!;
    expect(e).toMatchObject({ date: "2096-06-07", range_to: "2096-06-30", date_certainty: "estimated", kind: "promotion", direction: "none", amount: null, counts_in_totals: false });
    expect(e.route_path).toBe(`${BASE}/unstated`);
    expect(e.detail).toEqual({ kind: "promotion", issuer: "santander", installments: 3 });
  });

  it("keeps an ended promotion that overlaps the window, drops one that ended before it, and states ongoing", () => {
    const ended = promo({ url: `${BASE}/ended`, from: "2096-05-01", until: "2096-06-02" });
    const before = promo({ url: `${BASE}/before`, from: "2096-04-01", until: "2096-04-10" });
    const running = promo({ url: `${BASE}/running`, from: "2096-06-05", until: "2096-06-25" });
    const coming = promo({ url: `${BASE}/coming`, from: "2096-06-20", until: "2096-06-30" });
    const events = calendarEventsInUnit(promotionEvents(T, range), "clp", T);
    const by = (id: number) => events.find((e) => e.key === `promotion:${id}`);
    expect(by(before)).toBeUndefined();
    expect(by(ended)).toMatchObject({ status: "done", ongoing: false, date: "2096-05-01", date_to: "2096-06-02" });
    expect(by(running)).toMatchObject({ status: "today", ongoing: true, date_to: "2096-06-25" });
    expect(by(coming)).toMatchObject({ status: "upcoming", ongoing: false });
  });

  it("starts a one-day promotion started today as not ongoing", () => {
    const id = promo({ url: `${BASE}/today`, from: T, until: "2096-06-12" });
    const e = calendarEventsInUnit(promotionEvents(T, range), "clp", T).find((x) => x.key === `promotion:${id}`)!;
    expect(e).toMatchObject({ status: "today", ongoing: false });
  });

  it("refuses a promotion first seen after it ended", () => {
    const id = promo({ url: `${BASE}/bad`, from: null, until: "2096-06-03", firstSeen: "2096-06-09T12:00:00.000Z" });
    expect(() => promotionEvents(T, range)).toThrow(/after it ended/);
    db.prepare(`DELETE FROM card_promotions WHERE id = ?`).run(id);
  });
});

describe("a delivery's range", () => {
  const shipment = (o: Partial<OpenShipment>): OpenShipment => ({
    id: 1,
    store: "mercadolibre" as OpenShipment["store"],
    store_name: "Vitest store",
    ref: "VT1|1",
    label: "box",
    date_from: "2096-06-08",
    date_to: "2096-06-14",
    precision: "range",
    source: "store_mail",
    previous_date: null,
    status: "expected",
    stage: null,
    last_event: null,
    stale: false,
    tracking: { carrier: null, carrier_printed: null, ref: null, enabled: true, page: null, unread: null },
    ...o,
  });

  it("carries its last day at the top level, not in the detail, and is ongoing between its days", () => {
    const [e] = calendarEventsInUnit([deliveryEvent(shipment({}), "2096-06-10")], "clp", "2096-06-10");
    expect(e).toMatchObject({ date: "2096-06-08", date_to: "2096-06-14", ongoing: true });
    expect(e!.detail).not.toHaveProperty("date_to");
    const [later] = calendarEventsInUnit([deliveryEvent(shipment({}), "2096-06-15")], "clp", "2096-06-15");
    expect(later).toMatchObject({ status: "late", ongoing: false, date_to: "2096-06-14" });
    const [day] = calendarEventsInUnit([deliveryEvent(shipment({ date_to: "2096-06-08", precision: "day" }), "2096-06-08")], "clp", "2096-06-08");
    expect(day).toMatchObject({ date_to: "2096-06-08", ongoing: false });
  });
});

describe("ranges in the calendar payload", () => {
  it("carries a promotion once per month it overlaps, clipped, and on the days it covers, never in a day's events", () => {
    const month = TODAY.slice(0, 7);
    const start = addDaysIso(`${month}-01`, -5);
    const end = addDaysIso(`${month}-01`, 40);
    const id = promo({ url: `${BASE}/payload`, from: start, until: end });
    const key = `promotion:${id}`;
    const calendar = buildCalendarPayloadFor("clp", month, 3, TODAY);
    for (const m of calendar.months) {
      const first = `${m.month}-01`;
      const last = monthEndUtcYmd(m.month);
      const overlaps = start <= last && end >= first;
      const r = m.ranges.find((x) => x.key === key);
      expect(r !== undefined, m.month).toBe(overlaps);
      for (const d of m.days) {
        expect(d.events.map((e) => e.key)).not.toContain(key);
        const covered = overlaps && d.date >= (start > first ? start : first) && d.date <= (end < last ? end : last);
        expect(d.range_keys.includes(key), d.date).toBe(covered);
      }
      if (r) {
        // `date` is the true first day, never clipped.
        expect(r.event).toMatchObject({ date: start, date_to: end, ongoing: true, direction: "none", amount: null, counts_in_totals: false });
        expect(r.shown_from).toBe(start > first ? start : first);
        expect(r.shown_to).toBe(end < last ? end : last);
      }
    }
    expect(calendar.months[0]!.ranges.some((r) => r.key === key)).toBe(true);
    expect(calendar.months[1]!.ranges.find((r) => r.key === key)!.shown_from).toBe(`${addCalendarMonths(month, 1)}-01`);
  });

  it("rebuilds the cached payload when a promotion is stored", () => {
    const month = TODAY.slice(0, 7);
    const before = buildCalendarPayload("clp", month, 1);
    const id = promo({ url: `${BASE}/cache`, from: TODAY, until: TODAY });
    const after = buildCalendarPayload("clp", month, 1);
    expect(before.months[0]!.ranges.some((r) => r.key === `promotion:${id}`)).toBe(false);
    // A one-day promotion is still a range (its band on one day), never a day's event.
    const range = after.months[0]!.ranges.find((r) => r.key === `promotion:${id}`);
    expect(range).toMatchObject({ shown_from: TODAY, shown_to: TODAY });
    expect(after.months[0]!.days.find((d) => d.date === TODAY)!.range_keys).toContain(`promotion:${id}`);
  });
});

describe("the synthetic person", () => {
  it("puts the generator's demo promotion on the calendar as one range", () => {
    // The generator dates it from the day the test database was built (six days before, to 25
    // after), and the base is not rebuilt daily: read its days from the stored row, never from today.
    const url = "https://banco.example/promos/todo";
    const row = db.prepare(`SELECT valid_from, valid_until FROM card_promotions WHERE source_url = ?`).get(url) as { valid_from: string; valid_until: string } | undefined;
    if (row == null) throw new Error("the Vitest person has no demo promotion");
    expect(addDaysIso(row.valid_from, 31)).toBe(row.valid_until);
    const found = promotionEvents(row.valid_from, { from: row.valid_from, to: row.valid_until }).filter((e) => e.route_path === url);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ date: row.valid_from, range_to: row.valid_until, name: "3 CUOTAS SIN INTERÉS EN TODO" });
  });
});

describe("the home tile's ruler", () => {
  it("carries a stored promotion as a lane, ongoing with its days left, and no list row for it", () => {
    const id = promo({ url: `${BASE}/tile`, from: addDaysIso(TODAY, -3), until: addDaysIso(TODAY, 10) });
    const empty = { schema_version: 0, unit: "clp", months: [] } as unknown as Parameters<typeof withUpcomingIncoming>[0];
    const tile = withUpcomingIncoming(empty, TODAY, "clp");
    const lane = tile.timeline.lanes.find((l) => l.key === `promotion:${id}`);
    expect(lane).toMatchObject({ kind: "promotion", state: "ongoing", days_left: 10, starts_in_days: null, external: true, route_path: `${BASE}/tile` });
    expect(tile.months.flatMap((m) => [...m.notes, ...m.incoming].map((r) => r.key))).not.toContain(`promotion:${id}`);
  });
});
