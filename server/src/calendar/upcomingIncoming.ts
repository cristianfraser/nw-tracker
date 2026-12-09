/**
 * «Próximos pagos»' money coming in (docs/calendar-plan.md §2.6): each pay month of the home block
 * also lists the arrivals still pending and the month in progress' expected salary, as the
 * calendar builds them (`pendingArrivalEvents`, `salaryEvents`: the same events, so the tile and
 * the calendar cannot disagree). They are `incoming` beside the month's payments, never in its
 * `total` (what is due). A late arrival or a late salary sits in the current month, as an overdue
 * payment does; one past the block's horizon is left to the calendar. A month with only money
 * coming in is added (total 0, no items). Only events with an amount: a later month's pay day alone
 * is the calendar's.
 *
 * The same way each month lists its `notes`: the calendar's card closes (`cardCloseEvents`, the bill
 * so far) and deliveries (`deliveryEvents`; a late one sits in the current month on the day it was
 * due, first, as an overdue payment does), neither in the month's total; a delivery nobody dated
 * yet is in no month, listed apart in the block's `undated`. The block's `timeline` (the ruler above
 * the lists, `upcomingTimeline.ts`) is built here from the merged months and the calendar's range events. The tile's rows beyond its payments are the calendar's
 * events, picked by kind here, so a kind the tile shows cannot read differently on the two.
 */
import type { CalendarEventDto, UpcomingIncomingDto, UpcomingNoteDto, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { addCalendarMonths, monthEndUtcYmd } from "nw-tracker-contracts";
import { holidaysOn } from "./holidaysOn.js";
import type { CurrencyCode } from "../rates.js";
import { UPCOMING_PAYMENTS_HORIZON_MONTHS } from "../upcomingPayments.js";
import { cardCloseEvents, deliveryEvents, isUndatedDelivery, pendingArrivalEvents, promotionEvents, salaryEvents, type CalendarEvent } from "./calendarEvents.js";
import { calendarEventsInUnit, compareCalendarEvents } from "./calendarPayload.js";
import { buildUpcomingTimeline } from "./upcomingTimeline.js";

export function withUpcomingIncoming(block: UpcomingPaymentsDto, today: string, unit: CurrencyCode): UpcomingPaymentsDto {
  const currentMonth = today.slice(0, 7);
  const lastMonth = addCalendarMonths(currentMonth, UPCOMING_PAYMENTS_HORIZON_MONTHS - 1);
  const range = { from: `${currentMonth}-01`, to: monthEndUtcYmd(lastMonth) };
  const events: CalendarEvent[] = [...salaryEvents(today, range).events, ...pendingArrivalEvents(today, range)].filter(
    (e) => e.amount != null
  );
  const byMonth = groupByMonth(calendarEventsInUnit(events, unit, today), today, lastMonth);
  // A delivery nobody dated yet is in no month and not on the ruler: listed apart (`undated`).
  const allDeliveries = deliveryEvents(today, range);
  const deliveries = allDeliveries.filter((e) => !isUndatedDelivery(e));
  const undated = calendarEventsInUnit(allDeliveries.filter(isUndatedDelivery), unit, today).sort(compareCalendarEvents).map((e) => noteDto(e, today));
  const notesByMonth = groupByMonth(calendarEventsInUnit([...cardCloseEvents(today, range), ...deliveries], unit, today), today, lastMonth);
  const incomingOf = (month: string): UpcomingIncomingDto[] =>
    (byMonth.get(month) ?? []).sort(compareCalendarEvents).map(incomingDto);
  const notesOf = (month: string): UpcomingNoteDto[] =>
    (notesByMonth.get(month) ?? []).sort(compareCalendarEvents).map((e) => noteDto(e, today));
  const months = block.months.map((m) => {
    const incoming = incomingOf(m.pay_month);
    const notes = notesOf(m.pay_month);
    return { ...m, incoming, notes, order: mergedOrder(m.items, incoming, notes) };
  });
  for (const month of new Set([...byMonth.keys(), ...notesByMonth.keys()])) {
    if (!months.some((m) => m.pay_month === month)) {
      const incoming = incomingOf(month);
      const notes = notesOf(month);
      months.push({ pay_month: month, total: 0, items: [], incoming, notes, order: mergedOrder([], incoming, notes) });
    }
  }
  months.sort((a, b) => a.pay_month.localeCompare(b.pay_month));
  // The ruler's ranges are the calendar's own events: the bank's promotions and the delivery windows.
  const rangeEvents = calendarEventsInUnit([...promotionEvents(today, range), ...deliveries], unit, today);
  return { ...block, months, undated, timeline: buildUpcomingTimeline(months, rangeEvents, today, holidaysOn) };
}

/** Events by the tile's month: a late one, or one past its day (a delivery), in the current month. */
function groupByMonth(events: CalendarEventDto[], today: string, lastMonth: string): Map<string, CalendarEventDto[]> {
  const byMonth = new Map<string, CalendarEventDto[]>();
  for (const e of events) {
    const month = e.status === "late" || e.date < today ? today.slice(0, 7) : e.date.slice(0, 7);
    if (month > lastMonth) continue;
    byMonth.set(month, [...(byMonth.get(month) ?? []), e]);
  }
  return byMonth;
}

/**
 * A note as the tile draws it. A late delivery keeps the last day it was due (its `date_to`, the day
 * a range ends), so the tile shows the day the goods were promised for; one whose range is still
 * running reads on today.
 */
function noteDto(e: CalendarEventDto, today: string): UpcomingNoteDto {
  if (e.kind !== "card_close" && e.kind !== "delivery") throw new Error(`upcoming notes: event ${e.key} is a ${e.kind}`);
  if (e.status === "late") {
    if (e.detail?.kind !== "delivery") throw new Error(`upcoming notes: late event ${e.key} is not a delivery`);
    return { ...e, kind: e.kind, date: e.date_to };
  }
  return { ...e, kind: e.kind, date: e.date < today ? today : e.date };
}

type UpcomingMonth = UpcomingPaymentsDto["months"][number];

/**
 * A month's rows in one list, by the calendar's rule: what is past due first — money first (an
 * overdue payment, a late arrival or salary), then a late delivery —, then by day, money in, then
 * payments, then notes on the same day; each kind keeps the order it came in.
 */
export function mergedOrder(
  items: UpcomingMonth["items"],
  incoming: UpcomingIncomingDto[],
  notes: UpcomingNoteDto[] = []
): UpcomingMonth["order"] {
  type Row = { kind: "payment" | "incoming" | "note"; key: string; pastDue: boolean; date: string; index: number };
  const rows: Row[] = [
    ...items.map((it, index) => ({ kind: "payment" as const, key: it.key, pastDue: it.overdue, date: it.due_iso, index })),
    ...incoming.map((it, index) => ({ kind: "incoming" as const, key: it.key, pastDue: it.status === "late", date: it.date, index })),
    ...notes.map((it, index) => ({ kind: "note" as const, key: it.key, pastDue: it.status === "late", date: it.date, index })),
  ];
  const kindRank = { incoming: 0, payment: 1, note: 2 } as const;
  // 0: past-due money, 1: a late delivery, 2: the rest.
  const tier = (r: Row) => (!r.pastDue ? 2 : r.kind === "note" ? 1 : 0);
  rows.sort(
    (a, b) =>
      tier(a) - tier(b) ||
      a.date.localeCompare(b.date) ||
      kindRank[a.kind] - kindRank[b.kind] ||
      a.index - b.index
  );
  return rows.map(({ kind, key }) => ({ kind, key }));
}

function incomingDto(e: CalendarEventDto): UpcomingIncomingDto {
  if (e.kind !== "arrival" && e.kind !== "salary") throw new Error(`upcoming incoming: event ${e.key} is a ${e.kind}`);
  if (e.status === "overdue" || e.status === "paid" || e.status === "done") throw new Error(`upcoming incoming: money in ${e.key} cannot be ${e.status}`);
  if (e.amount == null || e.amount_in_unit == null || e.amount_certainty == null) throw new Error(`upcoming incoming: ${e.key} has no amount`);
  return {
    key: e.key,
    kind: e.kind,
    date: e.date,
    status: e.status,
    // The tile names an arrival by where it comes from (its source account's app name); its link goes to the account it lands in.
    name: e.detail?.kind === "arrival" ? e.detail.from_label : e.name,
    amount: e.amount,
    amount_in_unit: e.amount_in_unit,
    amount_certainty: e.amount_certainty,
    date_certainty: e.date_certainty,
    route_path: e.route_path,
  };
}
