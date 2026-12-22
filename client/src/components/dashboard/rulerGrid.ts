/**
 * The layout of the ruler drawn as a spreadsheet (`--ruler-style: grid`, `styles/tokens.css`): every
 * day a column of whole pixels, so positions here are day indices times the pitch, never the
 * payload's fractions of a width.
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import type { UpcomingTimelineDto, UpcomingTimelineLaneDto } from "../../types";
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

/** Whole pixels per day: the widest at which `days` fit in `width`. */
export function dayPitch(width: number, days: number): number {
  return Math.max(MIN_PITCH_PX, Math.floor(width / days));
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

/** The left edge of a mark `width` px wide centred on its day's cell (the pitch less its gridline), inside the grid. */
export function markLeft(day: number, width: number, pitch: number, days: number): number {
  const centred = day * pitch + Math.floor((pitch - 1 - width) / 2);
  return Math.min(Math.max(centred, 0), days * pitch - width);
}

export function barWidth(pitch: number): number {
  return Math.min(pitch - 1, MAX_BAR_PX);
}

/** A range's box, from its first day's left edge to its last day's right one, cut at the grid's ends. */
export function rangeBox(
  lane: Pick<UpcomingTimelineLaneDto, "date" | "date_to" | "clipped_start" | "clipped_end">,
  timeline: Pick<UpcomingTimelineDto, "first" | "days">,
  pitch: number
): { left: number; width: number } {
  const from = lane.clipped_start ? 0 : daysBetweenIso(timeline.first, lane.date);
  const to = lane.clipped_end ? timeline.days : daysBetweenIso(timeline.first, lane.date_to) + 1;
  return { left: from * pitch, width: (to - from) * pitch };
}

/** Whether `room` px are free at the right end of the last lane row (for the «+N more» link). */
export function lastRowHasRoom(
  lanes: readonly UpcomingTimelineLaneDto[],
  timeline: Pick<UpcomingTimelineDto, "first" | "days" | "lane_rows">,
  pitch: number,
  room: number
): boolean {
  const ends = lanes
    .filter((l) => l.row === timeline.lane_rows - 1)
    .map((l) => rangeBox(l, timeline, pitch))
    .map((b) => b.left + b.width);
  return Math.max(0, ...ends) + room <= timeline.days * pitch;
}
