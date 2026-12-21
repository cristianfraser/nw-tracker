/**
 * When a scheduled job with one Chile wall-clock slot a day runs next. Two rules: a job that
 * catches up a missed day (`nextDailyRunAtMs`), and one that only ever runs on its slot
 * (`nextDailySlotAfterMs`).
 */
import { addDaysIso, chileDayOf } from "nw-tracker-contracts/formats/dates";
import { dateAtTimeZoneWallClock } from "./chileDate.js";

export type DailySlot = { hour: number; minute: number };

function slotMs(ymd: string, slot: DailySlot): number {
  return dateAtTimeZoneWallClock(ymd, slot.hour, slot.minute, "America/Santiago").getTime();
}

/**
 * Today's slot while it is ahead; past it, at once (not before `earliestMs`) when today's run has
 * not happened (`lastRunYmd`, the Chile day of the last run); else tomorrow's slot.
 */
export function nextDailyRunAtMs(
  slot: DailySlot,
  input: { nowMs: number; todayYmd: string; lastRunYmd: string | null; earliestMs?: number }
): number {
  const todaySlot = slotMs(input.todayYmd, slot);
  if (input.nowMs < todaySlot) return todaySlot;
  if (input.lastRunYmd !== input.todayYmd) return Math.max(input.nowMs, input.earliestMs ?? input.nowMs);
  return slotMs(addDaysIso(input.todayYmd, 1), slot);
}

/** The next slot at least a minute after `nowMs`. */
export function nextDailySlotAfterMs(slot: DailySlot, nowMs: number): number {
  const today = chileDayOf(new Date(nowMs));
  for (const day of [today, addDaysIso(today, 1), addDaysIso(today, 2)]) {
    const at = slotMs(day, slot);
    if (at >= nowMs + 60_000) return at;
  }
  throw new Error(`no ${slot.hour}:${String(slot.minute).padStart(2, "0")} slot in the next two days`);
}
