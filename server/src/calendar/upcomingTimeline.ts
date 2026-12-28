/**
 * The ruler above the home tile's month lists (docs/history/santander-promos-calendar-plan.md §4, direction
 * C): yesterday through 60 days ahead as one row of days, every dated row a tick and every range (a bank
 * promotion, a delivery window of more than a day that is not late) a bar in a lane. Built here, whole:
 * positions are fractions of the ruler's width, tick heights are ratios of the busiest day, lanes are
 * packed into rows and clipped to the ruler, so the client only draws (GUIDELINES: the server computes
 * display shapes). Pure — the block's months and the range events come in — so the tile and its tests
 * share one builder; the ranges are the calendar's own events (`promotionEvents`, `deliveryEvents`).
 * The same window run a few days longer goes as `extended`, for a ruler with room for more days than that.
 */
import type { CalendarEventDto, UpcomingPaymentsDto, UpcomingTimelineDto, UpcomingTimelineLaneDto, UpcomingTimelineTickDto, UpcomingTimelineWindowDto } from "nw-tracker-contracts/dto";
import { addCalendarMonths, addDaysIso, daysBetweenIso, isoWeekdayOf, monthEndUtcYmd } from "nw-tracker-contracts";
import { compareEventsAsStated } from "./calendarEvents.js";

/** Lanes drawn; the rest is a count that links to the calendar. */
export const UPCOMING_TIMELINE_MAX_LANES = 3;
/** The ruler runs from yesterday to this many days after today. */
export const UPCOMING_TIMELINE_DAYS_AHEAD = 60;
/** The days `extended` goes on past the ruler: more than a grid's leftover width holds. */
export const UPCOMING_TIMELINE_EXTRA_DAYS = 10;
/** The fewest months the tile lists under the ruler (when the block has them), whatever the ruler reaches. */
export const UPCOMING_TILE_MIN_MONTHS = 2;
/** Day-of-month marks on the axis. */
const AXIS_DAYS = [1, 8, 15, 22] as const;

/** The tie-break when two ticks of a day name no row of the lists: the lists' own kind order. */
const TICK_KIND_ORDER: Record<UpcomingTimelineTickDto["kind"], number> = { incoming: 0, payment: 1, close: 2, delivery: 3 };

/** A fraction at four decimals: enough for a ruler of a few hundred pixels, small in the payload. */
function fraction(n: number): number {
  return Math.round(n * 10000) / 10000;
}

type Month = UpcomingPaymentsDto["months"][number];
type HolidaysOf = (ymd: string) => UpcomingTimelineDto["holidays"][number]["calendars"];

/** A row of the month lists as a tick draws it. */
type TickSource = {
  date: string;
  kind: UpcomingTimelineTickDto["kind"];
  key: string;
  amount: number | null;
  soon: "today" | "tomorrow" | null;
  late: boolean;
};

function tickSources(month: Month): TickSource[] {
  const out: TickSource[] = [];
  for (const it of month.items) {
    out.push({ date: it.due_iso, kind: "payment", key: it.key, amount: it.amount_in_unit, soon: it.due_soon, late: it.overdue });
  }
  for (const it of month.incoming) {
    out.push({
      date: it.date,
      kind: "incoming",
      key: it.key,
      amount: it.amount_in_unit,
      soon: it.status === "today" || it.status === "tomorrow" ? it.status : null,
      late: it.status === "late",
    });
  }
  for (const it of month.notes) {
    out.push({
      date: it.date,
      kind: it.kind === "card_close" ? "close" : "delivery",
      key: it.key,
      amount: null,
      soon: it.status === "today" || it.status === "tomorrow" ? it.status : null,
      late: it.status === "late",
    });
  }
  return out;
}

/**
 * The ranges the ruler draws: a promotion still valid or coming, a delivery window longer than a day
 * while it is not late. An ended promotion, a late delivery and a one-day delivery are not lanes.
 */
function isLaneEvent(e: CalendarEventDto): boolean {
  if (e.kind === "promotion") return e.status !== "done";
  if (e.kind === "delivery") return e.date_to > e.date && e.status !== "late";
  return false;
}

/**
 * `holidaysOf` lists a day's holidays, one per calendar the person shows (`holidaysOn`), empty on an
 * ordinary day; the caller passes it so the ruler's tests run in years the tables do not list.
 */
export function buildUpcomingTimeline(
  months: UpcomingPaymentsDto["months"],
  rangeEvents: readonly CalendarEventDto[],
  today: string,
  holidaysOf: HolidaysOf,
): UpcomingTimelineDto {
  const window = buildWindow(months, rangeEvents, today, holidaysOf, UPCOMING_TIMELINE_DAYS_AHEAD);
  // The tile lists every month the ruler reaches, so each tick names a row it lists: the ruler runs
  // 60 days, which always reach into the month after next. The block's months start at the current
  // month (an overdue or late row sits in it), never before the ruler's first month.
  const reached = months.filter((m) => m.pay_month <= window.last.slice(0, 7)).length;
  const listMonths = Math.max(reached, Math.min(UPCOMING_TILE_MIN_MONTHS, months.length));
  requireRows(window, months.slice(0, listMonths));
  // The extra days may reach a month the tile does not list; its rows are still the block's.
  const extended = buildWindow(months, rangeEvents, today, holidaysOf, UPCOMING_TIMELINE_DAYS_AHEAD + UPCOMING_TIMELINE_EXTRA_DAYS);
  requireRows(extended, months);
  return { ...window, list_months: listMonths, extended };
}

function requireRows(window: UpcomingTimelineWindowDto, months: readonly Month[]): void {
  const keys = new Set(months.flatMap((m) => [...m.items, ...m.incoming, ...m.notes].map((r) => r.key)));
  for (const key of window.ticks.flatMap((t) => t.row_keys)) {
    if (!keys.has(key)) throw new Error(`upcoming timeline: tick row ${key} is not in the listed months`);
  }
}

/** Yesterday through `daysAhead` days past today. */
function buildWindow(
  months: UpcomingPaymentsDto["months"],
  rangeEvents: readonly CalendarEventDto[],
  today: string,
  holidaysOf: HolidaysOf,
  daysAhead: number,
): UpcomingTimelineWindowDto {
  // The ruler rolls daily, whatever months the lists hold (a quiet month must not shift it or stretch
  // it over a gap).
  const first = addDaysIso(today, -1);
  const last = addDaysIso(today, daysAhead);
  const firstMonth = first.slice(0, 7);
  const lastMonth = last.slice(0, 7);
  const days = daysBetweenIso(first, last) + 1;
  const index = (ymd: string): number => daysBetweenIso(first, ymd);
  const clampedIndex = (ymd: string): number => Math.min(Math.max(index(ymd), 0), days - 1);
  const atOf = (i: number): number => fraction((i + 0.5) / days);

  // Month blocks are the part of each month inside the window; the axis marks fall inside it too.
  const rulerMonths: UpcomingTimelineDto["months"] = [];
  const axis: UpcomingTimelineDto["axis"] = [];
  for (let m = firstMonth; m <= lastMonth; m = addCalendarMonths(m, 1)) {
    const from = `${m}-01` < first ? first : `${m}-01`;
    const monthEnd = monthEndUtcYmd(m);
    const to = monthEnd > last ? last : monthEnd;
    rulerMonths.push({ month: m, left: fraction(index(from) / days), width: fraction((daysBetweenIso(from, to) + 1) / days) });
    for (const d of AXIS_DAYS) {
      const date = `${m}-${String(d).padStart(2, "0")}`;
      if (date >= first && date <= last) axis.push({ date, at: atOf(index(date)) });
    }
  }

  // Saturday and Sunday together are one run.
  const weekends: UpcomingTimelineDto["weekends"] = [];
  for (let i = 0; i < days; ) {
    const weekday = isoWeekdayOf(first) + i;
    const wd = ((weekday - 1) % 7) + 1;
    if (wd === 6 || wd === 7) {
      const runLength = wd === 6 ? Math.min(2, days - i) : 1;
      weekends.push({ left: fraction(i / days), width: fraction(runLength / days) });
      i += runLength;
    } else {
      i += 1;
    }
  }

  // A holiday is a column at its day's centre, whatever weekday it falls on; a day several calendars
  // close for is one column naming each.
  const holidays: UpcomingTimelineDto["holidays"] = [];
  for (let i = 0; i < days; i += 1) {
    const date = addDaysIso(first, i);
    const calendars = holidaysOf(date);
    if (calendars.length > 0) holidays.push({ date, at: atOf(i), calendars });
  }

  // Ticks: what a day holds of one kind. Only rows of the months the ruler covers; a row dated before
  // the ruler (overdue, late) sits on its first day.
  const sources = months
    .filter((m) => m.pay_month >= firstMonth && m.pay_month <= lastMonth)
    .flatMap(tickSources)
    .filter((s) => s.date <= last)
    // A row dated before the ruler is drawn on its first day only while it is late; a past, settled day is not on it.
    .filter((s) => s.date >= first || s.late)
    .map((s) => ({ ...s, date: s.date < first ? first : s.date }));
  const byTick = new Map<string, TickSource[]>();
  for (const s of sources) {
    const k = `${s.date}|${s.kind}`;
    byTick.set(k, [...(byTick.get(k) ?? []), s]);
  }
  const paymentTotals = [...byTick.values()].filter((g) => g[0]!.kind === "payment").map((g) => g.reduce((sum, s) => sum + (s.amount ?? 0), 0));
  const busiest = Math.max(0, ...paymentTotals);
  // Ticks of one day go left to right in the order of the lists' rows that day (`order`: money in, then
  // payments, then notes), so scrolling down a day's rows lights its marks from left to right.
  const rowPosition = new Map<string, number>();
  for (const m of months) for (const row of m.order) rowPosition.set(row.key, rowPosition.size);
  const firstRowOf = (group: TickSource[]) => Math.min(...group.map((s) => rowPosition.get(s.key) ?? Number.MAX_SAFE_INTEGER));
  const ordered = [...byTick.values()].sort(
    (a, b) =>
      a[0]!.date.localeCompare(b[0]!.date) ||
      firstRowOf(a) - firstRowOf(b) ||
      TICK_KIND_ORDER[a[0]!.kind] - TICK_KIND_ORDER[b[0]!.kind]
  );
  const stackOfDay = new Map<string, number>();
  const ticks: UpcomingTimelineTickDto[] = ordered.map((group) => {
    const { date, kind } = group[0]!;
    const sum = group.reduce((acc, s) => acc + (s.amount ?? 0), 0);
    const stack = stackOfDay.get(date) ?? 0;
    stackOfDay.set(date, stack + 1);
    return {
      date,
      kind,
      at: atOf(index(date)),
      ratio: kind === "payment" ? (busiest > 0 ? fraction(sum / busiest) : 0) : null,
      amount_in_unit: (kind === "payment" || kind === "incoming") && group.every((s) => s.amount != null) ? sum : null,
      row_keys: group.map((s) => s.key),
      stack,
      soon: group.some((s) => s.soon === "today") ? "today" : group.some((s) => s.soon === "tomorrow") ? "tomorrow" : null,
      late: group.some((s) => s.late),
    };
  });

  // Lanes: ongoing first, then by first day. Three at most; the rest is a count.
  const candidates = rangeEvents
    .filter(isLaneEvent)
    .filter((e) => e.date <= last && e.date_to >= first)
    .sort((a, b) => Number(a.date > today) - Number(b.date > today) || a.date.localeCompare(b.date) || compareEventsAsStated(a, b));
  const drawn = candidates.slice(0, UPCOMING_TIMELINE_MAX_LANES);
  const rowEnds: { from: number; to: number }[][] = [];
  const lanes: UpcomingTimelineLaneDto[] = drawn.map((e) => {
    const start = clampedIndex(e.date);
    const end = clampedIndex(e.date_to);
    const left = start / days;
    const width = (end - start + 1) / days;
    // The bar alone packs lanes into rows: its name stays inside it, clipped.
    const span = { from: left, to: left + width };
    let row = rowEnds.findIndex((taken) => taken.every((t) => span.to <= t.from || span.from >= t.to));
    if (row < 0) {
      rowEnds.push([]);
      row = rowEnds.length - 1;
    }
    rowEnds[row]!.push(span);
    const started = e.date <= today;
    return {
      key: e.key,
      kind: e.kind as "promotion" | "delivery",
      name: e.name,
      state: started ? "ongoing" : "future",
      date: e.date,
      date_to: e.date_to,
      left: fraction(left),
      width: fraction(width),
      clipped_start: e.date < first,
      clipped_end: e.date_to > last,
      row,
      days_left: daysBetweenIso(today, e.date_to),
      starts_in_days: started ? null : daysBetweenIso(today, e.date),
      route_path: e.route_path,
      external: e.route_path != null && /^https?:\/\//.test(e.route_path),
    };
  });

  return {
    first,
    last,
    days,
    today,
    today_at: today >= first && today <= last ? atOf(index(today)) : null,
    months: rulerMonths,
    weekends,
    holidays,
    axis,
    ticks,
    lanes,
    lane_rows: rowEnds.length,
    more_lanes: candidates.length - drawn.length,
  };
}
