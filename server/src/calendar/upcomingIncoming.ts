/**
 * «Próximos pagos»' money coming in (docs/calendar-plan.md §2.6): each pay month of the home block
 * also lists the arrivals still pending and the month in progress' expected salary, as the
 * calendar builds them (`pendingArrivalEvents`, `salaryEvents`: the same events, so the tile and
 * the calendar cannot disagree). They are `incoming` beside the month's payments, never in its
 * `total` (what is due). A late arrival or a late salary sits in the current month, as an overdue
 * payment does; one past the block's horizon is left to the calendar. A month with only money
 * coming in is added (total 0, no items). Only events with an amount: a later month's pay day alone
 * is the calendar's.
 */
import type { CalendarEventDto, UpcomingIncomingDto, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { addCalendarMonths, monthEndUtcYmd } from "nw-tracker-contracts";
import type { CurrencyCode } from "../rates.js";
import { UPCOMING_PAYMENTS_HORIZON_MONTHS } from "../upcomingPayments.js";
import { pendingArrivalEvents, salaryEvents, type CalendarEvent } from "./calendarEvents.js";
import { calendarEventsInUnit, compareCalendarEvents } from "./calendarPayload.js";

export function withUpcomingIncoming(block: UpcomingPaymentsDto, today: string, unit: CurrencyCode): UpcomingPaymentsDto {
  const currentMonth = today.slice(0, 7);
  const lastMonth = addCalendarMonths(currentMonth, UPCOMING_PAYMENTS_HORIZON_MONTHS - 1);
  const range = { from: `${currentMonth}-01`, to: monthEndUtcYmd(lastMonth) };
  const events: CalendarEvent[] = [...salaryEvents(today, range).events, ...pendingArrivalEvents(today, range)].filter(
    (e) => e.amount != null
  );
  const byMonth = new Map<string, CalendarEventDto[]>();
  for (const e of calendarEventsInUnit(events, unit, today)) {
    const month = e.status === "late" || e.date < today ? currentMonth : e.date.slice(0, 7);
    if (month > lastMonth) continue;
    const list = byMonth.get(month) ?? [];
    list.push(e);
    byMonth.set(month, list);
  }
  const incomingOf = (month: string): UpcomingIncomingDto[] =>
    (byMonth.get(month) ?? []).sort(compareCalendarEvents).map(incomingDto);
  const months = block.months.map((m) => {
    const incoming = incomingOf(m.pay_month);
    return { ...m, incoming, order: mergedOrder(m.items, incoming) };
  });
  for (const month of byMonth.keys()) {
    if (!months.some((m) => m.pay_month === month)) {
      const incoming = incomingOf(month);
      months.push({ pay_month: month, total: 0, items: [], incoming, order: mergedOrder([], incoming) });
    }
  }
  months.sort((a, b) => a.pay_month.localeCompare(b.pay_month));
  return { ...block, months };
}

type UpcomingMonth = UpcomingPaymentsDto["months"][number];

/**
 * A month's rows in one list, by the calendar's rule: what is past due first (an overdue payment, a
 * late arrival or salary), then by day, money in before payments on the same day; payments keep the
 * order «Próximos pagos» gave them among themselves.
 */
export function mergedOrder(items: UpcomingMonth["items"], incoming: UpcomingIncomingDto[]): UpcomingMonth["order"] {
  type Row = { kind: "payment" | "incoming"; key: string; pastDue: boolean; date: string; index: number };
  const rows: Row[] = [
    ...items.map((it, index) => ({ kind: "payment" as const, key: it.key, pastDue: it.overdue, date: it.due_iso, index })),
    ...incoming.map((it, index) => ({ kind: "incoming" as const, key: it.key, pastDue: it.status === "late", date: it.date, index })),
  ];
  rows.sort(
    (a, b) =>
      Number(b.pastDue) - Number(a.pastDue) ||
      a.date.localeCompare(b.date) ||
      (a.kind === b.kind ? a.index - b.index : a.kind === "incoming" ? -1 : 1)
  );
  return rows.map(({ kind, key }) => ({ kind, key }));
}

function incomingDto(e: CalendarEventDto): UpcomingIncomingDto {
  if (e.kind !== "arrival" && e.kind !== "salary") throw new Error(`upcoming incoming: event ${e.key} is a ${e.kind}`);
  if (e.status === "overdue" || e.status === "paid") throw new Error(`upcoming incoming: money in ${e.key} cannot be ${e.status}`);
  if (e.amount == null || e.amount_in_unit == null || e.amount_certainty == null) throw new Error(`upcoming incoming: ${e.key} has no amount`);
  return {
    key: e.key,
    kind: e.kind,
    date: e.date,
    status: e.status,
    // The tile names an arrival by where it comes from (the goal); its link goes to the account it lands in.
    name: e.detail?.kind === "arrival" ? e.detail.from_label : e.name,
    amount: e.amount,
    amount_in_unit: e.amount_in_unit,
    amount_certainty: e.amount_certainty,
    date_certainty: e.date_certainty,
    route_path: e.route_path,
  };
}
