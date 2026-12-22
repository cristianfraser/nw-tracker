/**
 * The layout of the ruler drawn as a spreadsheet (`--ruler-style: grid`, `styles/tokens.css`): every
 * day a column of whole pixels that together fill the width, so positions here are read from the
 * columns' edges by day index ({@link dayEdges}), never from the payload's fractions of a width.
 */
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import type { UpcomingTimelineDto, UpcomingTimelineLaneDto, UpcomingTimelineWindowDto } from "../../types";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

export type RulerStyle = "band" | "grid";

export function readRulerStyle(get: TraitReader): RulerStyle {
  return oneOf("--ruler-style", get("--ruler-style").trim(), ["band", "grid"]);
}

/** How the current theme draws the ruler. */
export const useRulerStyle = themeStore(readRulerStyle).use;

/** The narrowest column that still shows its fill beside its gridline. */
const MIN_PITCH_PX = 4;
/** A payment's bar is its cell, up to this wide. */
const MAX_BAR_PX = 9;

/**
 * How many days to draw in `width`: `days` at the widest whole pitch that fits them, then as many
 * more of the `sent` as that pitch has room for.
 */
export function gridDays(width: number, days: number, sent: number): number {
  const pitch = Math.max(MIN_PITCH_PX, Math.floor(width / days));
  return Math.min(sent, Math.max(days, Math.floor(width / pitch)));
}

/**
 * The columns' edges, `days` + 1 whole pixels from 0 to the width: what does not divide is spread a
 * pixel at a time, so no two columns differ by more than one.
 */
export function dayEdges(width: number, days: number): number[] {
  const total = Math.max(Math.floor(width), days * MIN_PITCH_PX);
  return Array.from({ length: days + 1 }, (_, i) => Math.round((total * i) / days));
}

/** The edge `day` days in. */
export function edgeAt(edges: readonly number[], day: number): number {
  const x = edges[day];
  if (x == null) throw new Error(`upcoming ruler: no day ${day} among ${edges.length - 1}`);
  return x;
}

/** The ruler the grid draws: a window of days, its month blocks and weekends as day indices. */
export type GridTimeline = Omit<UpcomingTimelineWindowDto, "months" | "weekends"> & {
  months: { month: string; from: number; to: number }[];
  weekends: { from: number; to: number }[];
};

/**
 * The first days of the longer window that fit `width`: what starts later is left out, and a range
 * running past them is cut. The count behind «+N more» is the ruler's own.
 */
export function gridTimeline(timeline: UpcomingTimelineDto, width: number): GridTimeline {
  const sent = timeline.extended;
  const days = gridDays(width, timeline.days, sent.days);
  const last = addDaysIso(sent.first, days - 1);
  const runs = <T extends { left: number; width: number }>(blocks: T[]) =>
    blocks
      .map((b) => ({ ...b, from: edgeIndex(b.left, sent.days), to: Math.min(days, edgeIndex(b.left + b.width, sent.days)) }))
      .filter((b) => b.from < days);
  const lanes = sent.lanes.filter((l) => l.date <= last).map((l) => ({ ...l, clipped_end: l.date_to > last }));
  return {
    ...sent,
    days,
    last,
    months: runs(sent.months),
    weekends: runs(sent.weekends),
    axis: sent.axis.filter((a) => a.date <= last),
    holidays: sent.holidays.filter((h) => h.date <= last),
    ticks: sent.ticks.filter((t) => t.date <= last),
    lanes,
    lane_rows: Math.max(0, ...lanes.map((l) => l.row + 1)),
    more_lanes: timeline.more_lanes,
  };
}

/** `height` cut into `count` slots of whole pixels that fill it, top to bottom. */
export function slotRows(height: number, count: number): { top: number; height: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const top = Math.round((height * i) / count);
    return { top, height: Math.round((height * (i + 1)) / count) - top };
  });
}

/** A payload fraction that falls on a day's edge, as that edge's index. */
export function edgeIndex(fraction: number, days: number): number {
  return Math.round(fraction * days);
}

export type HeaderCell = {
  from: number;
  /** One past the last day. */
  to: number;
  /** The day whose number the cell shows; null for the days before the first mark. */
  date: string | null;
  today: boolean;
};

/**
 * The day row's header cells: one from each axis mark to the next, and one from today, which is a
 * mark of its own. Days before the first mark are a cell without a number.
 */
export function dayHeaderCells(timeline: Pick<UpcomingTimelineDto, "first" | "days" | "today" | "today_at" | "axis">): HeaderCell[] {
  const starts = new Map(timeline.axis.map((a) => [daysBetweenIso(timeline.first, a.date), a.date] as const));
  const today = timeline.today_at == null ? null : daysBetweenIso(timeline.first, timeline.today);
  if (today != null) starts.set(today, timeline.today);
  const at = [...starts.keys()].sort((a, b) => a - b);
  const cells = at.map((from, i): HeaderCell => ({ from, to: at[i + 1] ?? timeline.days, date: starts.get(from) ?? null, today: from === today }));
  const first = at[0] ?? timeline.days;
  return first > 0 ? [{ from: 0, to: first, date: null, today: false }, ...cells] : cells;
}

/** The left edge of a mark `width` px wide centred on its day's cell (the column less its gridline), inside the grid. */
export function markLeft(day: number, width: number, edges: readonly number[]): number {
  const from = edgeAt(edges, day);
  const centred = from + Math.floor((edgeAt(edges, day + 1) - from - 1 - width) / 2);
  return Math.min(Math.max(centred, 0), edgeAt(edges, edges.length - 1) - width);
}

/** A payment's bar, one width on every day: the narrowest column's. */
export function barWidth(edges: readonly number[]): number {
  const narrowest = Math.floor(edgeAt(edges, edges.length - 1) / (edges.length - 1));
  return Math.min(narrowest - 1, MAX_BAR_PX);
}

/** A range's box, from its first day's left edge to its last day's right one, cut at the grid's ends. */
export function rangeBox(
  lane: Pick<UpcomingTimelineLaneDto, "date" | "date_to" | "clipped_start" | "clipped_end">,
  first: string,
  edges: readonly number[]
): { left: number; width: number } {
  const from = lane.clipped_start ? 0 : daysBetweenIso(first, lane.date);
  const to = lane.clipped_end ? edges.length - 1 : daysBetweenIso(first, lane.date_to) + 1;
  return { left: edgeAt(edges, from), width: edgeAt(edges, to) - edgeAt(edges, from) };
}

/** Whether `room` px are free at the right end of the last lane row (for the «+N more» link). */
export function lastRowHasRoom(
  lanes: readonly UpcomingTimelineLaneDto[],
  timeline: Pick<UpcomingTimelineWindowDto, "first" | "lane_rows">,
  edges: readonly number[],
  room: number
): boolean {
  const ends = lanes
    .filter((l) => l.row === timeline.lane_rows - 1)
    .map((l) => rangeBox(l, timeline.first, edges))
    .map((b) => b.left + b.width);
  return Math.max(0, ...ends) + room <= edgeAt(edges, edges.length - 1);
}
