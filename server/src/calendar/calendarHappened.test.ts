import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDaysIso } from "nw-tracker-contracts";
import type { CalendarDto, CalendarEventDto, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";
import { insertMovement } from "../movementWrites.js";
import { listLandedArrivals } from "../pendingArrivals.js";
import { buildCalendarPayloadFor, calendarRange } from "./calendarPayload.js";
import { cardCloseEvents, closedFacturacionEvents } from "./calendarEvents.js";
import { withUpcomingIncoming } from "./upcomingIncoming.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

const TODAY = chileCalendarTodayYmd();
const MONTH = TODAY.slice(0, 7);
/** A past day of the month in progress (today itself on the 1st, when the month has none). */
const PAST_DAY = TODAY.endsWith("-01") ? TODAY : addDaysIso(TODAY, -1);
/** A day of last month: never shown, the past days kept are the month in progress'. */
const LAST_MONTH_DAY = addDaysIso(`${MONTH}-01`, -1);

const TAG = "vitestcalhappened";
const ids = { order: 0, account: 0, shipments: [] as number[], arrivals: [] as number[], payslips: [] as number[] };

function eventsOn(calendar: CalendarDto, day: string): CalendarEventDto[] {
  return calendar.months.flatMap((m) => m.days).find((d) => d.date === day)!.events;
}
function allEvents(calendar: CalendarDto): CalendarEventDto[] {
  return calendar.months.flatMap((m) => m.days.flatMap((d) => d.events));
}

function insertShipment(
  ref: string,
  o: { state: "delivered" | "cancelled"; on: string | null; by: "mail" | "carrier" | "hand"; expected: string; expectedTo?: string }
): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO shipments (order_id, shipment_ref, label, state, delivered_on, closed_by, closed_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(ids.order, ref, `vitest parcel ${ref}`, o.state, o.on, o.by).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO shipment_date_readings (shipment_id, source, source_ref, read_at, date_from, date_to, precision) VALUES (?, 'store_mail', ?, ?, ?, ?, ?)`
  ).run(id, `${TAG}-${ref}`, `${LAST_MONTH_DAY}T10:00:00Z`, o.expected, o.expectedTo ?? o.expected, o.expectedTo ? "range" : "day");
  ids.shipments.push(id);
  return id;
}

function insertArrival(ref: string, o: { state: "landed" | "cancelled"; movementId: number | null; expectedOn: string }): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO pending_arrivals (source, source_ref, requested_at, from_label, to_account_id, amount_minor, currency, amount_final, expected_on, expected_on_stated, state, landed_movement_id, resolved_at, resolved_by)
         VALUES ('manual', ?, ?, 'vitest Happened Goal', ?, 100000, 'clp', 0, ?, 1, ?, ?, datetime('now'), 'hand')`
      )
      .run(`<${TAG}-${ref}>`, `${LAST_MONTH_DAY}T12:00:00Z`, ids.account, o.expectedOn, o.state, o.movementId).lastInsertRowid
  );
  ids.arrivals.push(id);
  return id;
}

/** The calendar's key of a shipment. */
const eventKey = (id: number): string =>
  db.prepare(`SELECT 'delivery|' || o.store || '|' || o.order_key || '|' || s.shipment_ref FROM shipments s JOIN purchase_orders o ON o.id = s.order_id WHERE s.id = ?`).pluck().get(id) as string;

describe("calendar: what happened stays on its day (the month in progress)", () => {
  let delivered = 0;
  let byMail = 0;
  let cancelled = 0;
  let lastMonth = 0;
  let onTimeInRange = 0;
  let landed = 0;
  let landedLastMonth = 0;
  let payslip = 0;
  let calendar: CalendarDto;

  beforeAll(() => {
    ids.order = Number(
      db
        .prepare(`INSERT INTO purchase_orders (store, order_ref, order_key, ordered_on, source_ref) VALUES ('micoca_cola', ?, ?, ?, ?)`)
        .run(`${TAG}-order`, TAG, LAST_MONTH_DAY, `${TAG}-order`).lastInsertRowid
    );
    // Arrived a day after it was promised, read by the carrier; another by a delivered mail.
    delivered = insertShipment("carrier", { state: "delivered", on: PAST_DAY, by: "carrier", expected: LAST_MONTH_DAY });
    byMail = insertShipment("mail", { state: "delivered", on: TODAY, by: "mail", expected: TODAY });
    cancelled = insertShipment("cancelled", { state: "cancelled", on: null, by: "hand", expected: PAST_DAY });
    lastMonth = insertShipment("old", { state: "delivered", on: LAST_MONTH_DAY, by: "carrier", expected: LAST_MONTH_DAY });
    // Promised for a range it arrived inside: on time, no earlier day to show.
    onTimeInRange = insertShipment("range", { state: "delivered", on: TODAY, by: "carrier", expected: LAST_MONTH_DAY, expectedTo: addDaysIso(TODAY, 2) });

    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    ids.account = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, 'vitest Happened Corriente', 0, datetime('now'), NULL)`)
        .run(group.id).lastInsertRowid
    );
    // Asked 100.000 (amount may vary), 98.500 landed.
    const movement = insertMovement({ accountId: ids.account, amount: 98_500, currency: "clp", occurredOn: PAST_DAY, note: "vitest happened retiro", evidence: APP_EVIDENCE });
    const oldMovement = insertMovement({ accountId: ids.account, amount: 5_000, currency: "clp", occurredOn: LAST_MONTH_DAY, note: "vitest happened old", evidence: APP_EVIDENCE });
    landed = insertArrival("landed", { state: "landed", movementId: movement, expectedOn: PAST_DAY });
    landedLastMonth = insertArrival("landed-old", { state: "landed", movementId: oldMovement, expectedOn: LAST_MONTH_DAY });
    // Expected last month, marked landed now (today, Chile) with no movement: counted by the day it landed.
    insertArrival("landed-no-movement", { state: "landed", movementId: null, expectedOn: LAST_MONTH_DAY });
    insertArrival("cancelled", { state: "cancelled", movementId: null, expectedOn: PAST_DAY });

    // A payslip on file whose pay landed on a past day (its wire's day; no movement linked).
    payslip = Number(
      db
        .prepare(
          `INSERT INTO payroll_work_earnings (period_month, employer_name, earning_type, liquido_minor, liquido_currency, source_pdf, wire_received_on)
           VALUES (?, 'VITEST HAPPENED LLC', 'salary', 1234567, 'clp', ?, ?)`
        )
        .run(MONTH, `${TAG}.pdf`, PAST_DAY).lastInsertRowid
    );
    ids.payslips.push(payslip);

    calendar = buildCalendarPayloadFor("clp", MONTH, 1, TODAY);
  });

  afterAll(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE id IN (${ids.payslips.map(() => "?").join(",")})`).run(...ids.payslips);
    db.prepare(`DELETE FROM pending_arrivals WHERE source_ref LIKE ?`).run(`<${TAG}-%`);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(ids.account);
    db.prepare(`DELETE FROM purchase_orders WHERE id = ?`).run(ids.order);
  });

  it("keeps a delivered shipment on the day it arrived, with the day it was expected; never a cancelled one or last month's", () => {
    const e = eventsOn(calendar, PAST_DAY).find((x) => x.key === eventKey(delivered))!;
    expect(e).toMatchObject({
      kind: "delivery",
      status: "done",
      direction: "none",
      date_certainty: "fixed",
      counts_in_totals: false,
      date_to: PAST_DAY,
      ongoing: false,
      detail: { kind: "delivery", status: "delivered", previous_date: LAST_MONTH_DAY },
    });
    // A delivered mail states its own day: expected, not fixed; promised today, so no earlier day.
    expect(eventsOn(calendar, TODAY).find((x) => x.key === eventKey(byMail))).toMatchObject({
      status: "done",
      date_certainty: "expected",
      detail: { previous_date: null },
    });
    expect(eventsOn(calendar, TODAY).find((x) => x.key === eventKey(onTimeInRange))).toMatchObject({
      status: "done",
      detail: { status: "delivered", previous_date: null },
    });
    const keys = allEvents(calendar).map((x) => x.key);
    expect(keys).not.toContain(eventKey(cancelled));
    expect(keys).not.toContain(eventKey(lastMonth));
  });

  it("keeps a landed arrival on its movement's day with what landed, outside what is arriving; counts one with no movement", () => {
    const e = eventsOn(calendar, PAST_DAY).find((x) => x.key === `arrival|${landed}`)!;
    expect(e).toMatchObject({
      kind: "arrival",
      status: "done",
      direction: "in",
      amount: { value: 98_500, currency: "clp" },
      amount_certainty: "fixed",
      counts_in_totals: false,
      name: "vitest Happened Corriente",
    });
    expect(allEvents(calendar).map((x) => x.key)).not.toContain(`arrival|${landedLastMonth}`);
    expect(calendar.landed_without_movement).toBeGreaterThanOrEqual(1);
    // Last month's window never counts it: it landed this month, whatever day it was expected.
    expect(listLandedArrivals(LAST_MONTH_DAY, LAST_MONTH_DAY).without_movement).toBe(0);
    const day = calendar.months[0]!.days.find((d) => d.date === PAST_DAY)!;
    const arriving = day.events.filter((x) => x.counts_in_totals && x.direction === "in").reduce((a, x) => a + (x.amount_in_unit ?? 0), 0);
    expect(day.in_total).toBe(arriving);
  });

  it("keeps a salary on the day its net landed, as its payslip printed it", () => {
    expect(eventsOn(calendar, PAST_DAY).find((x) => x.key === `salary|payslip|${payslip}`)).toMatchObject({
      kind: "salary",
      status: "done",
      direction: "in",
      name: "VITEST HAPPENED LLC",
      amount: { value: 1_234_567, currency: "clp" },
      source: { type: "payslip", ref: String(payslip) },
      counts_in_totals: false,
    });
  });

  it("leaves «Upcoming» as it was: nothing that happened becomes a note or money coming in", () => {
    const empty = { schema_version: 0, unit: "clp", months: [] } as unknown as UpcomingPaymentsDto;
    const tile = withUpcomingIncoming(empty, TODAY, "clp").months;
    const keys = new Set(tile.flatMap((m) => [...m.notes.map((n) => n.key), ...m.incoming.map((i) => i.key)]));
    for (const key of [eventKey(delivered), eventKey(byMail), `arrival|${landed}`, `salary|payslip|${payslip}`]) expect(keys.has(key), key).toBe(false);
  });

  it("keeps each card close of the month before today on its day, never one the forward closes also place", () => {
    const range = calendarRange(MONTH, 1, TODAY);
    const closed = closedFacturacionEvents(TODAY, range);
    const forward = new Set(cardCloseEvents(TODAY, range).map((e) => e.key));
    const served = new Map(allEvents(calendar).map((e) => [e.key, e]));
    for (const e of closed) {
      expect(e.date >= `${MONTH}-01` && e.date < TODAY, e.key).toBe(true);
      expect(e).toMatchObject({ kind: "card_close", status: "done", counts_in_totals: false });
      expect(forward.has(e.key), e.key).toBe(false);
      expect(served.get(e.key)?.date).toBe(e.date);
    }
  });

  it("holds on a past day only what happened: payments made and the rest that was done", () => {
    for (const d of calendar.months[0]!.days) {
      if (d.date >= TODAY) continue;
      for (const e of d.events) expect(["paid", "done"]).toContain(e.status);
    }
  });
});
