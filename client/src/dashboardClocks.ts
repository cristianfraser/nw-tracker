import type { DashboardClockDto } from "./types";
import { clockTimeParts, type ClockFormat } from "./clockFormatPreference";
import { formatUtcOffset, zonedWallClock } from "./formatDateLabel";

/**
 * The dashboard's world clocks (docs/history/dashboard-mobile-redesign-plan.md phase 4, market-data.md
 * «Dashboard clocks»): what a clock shows and its tooltip, from the server's rows and the time now.
 * The client ticks the time and formats it in the row's zone; it does no market arithmetic (the
 * session state and the next edge are the server's).
 */

/** The zone the tooltip compares a city's date with: the app's home day is Chile's. */
export const HOME_TIME_ZONE = "America/Santiago";

/**
 * What a clock draws: the city, its UTC offset now and its time now in the viewer's clock format
 * (`14:05`, or `2:05` with `half` `pm`).
 */
export type ClockFace = {
  label: string;
  offset: string;
  time: string;
  half: "am" | "pm" | null;
  dimmed: boolean;
  /** The analog face's hands, degrees clockwise from 12. */
  hands: ClockHands;
};

export type ClockHands = { hour: number; minute: number };

/** The hands of a 12-hour analog face for a 24-hour «HH:MM» wall time. */
export function clockHands(hm: string): ClockHands {
  const [h, m] = hm.split(":").map(Number);
  if (h === undefined || m === undefined || !Number.isInteger(h) || !Number.isInteger(m)) {
    throw new Error(`clockHands: not an HH:MM time: ${hm}`);
  }
  return { hour: ((h % 12) + m / 60) * 30, minute: m * 6 };
}

/** A clock dims while its market is closed; «no session data» (`unknown`) and no market do not. */
export function clockDimmed(clock: Pick<DashboardClockDto, "session">): boolean {
  return clock.session?.state === "closed";
}

export function clockFace(clock: DashboardClockDto, now: Date, format: ClockFormat): ClockFace {
  const hm = zonedWallClock(now, clock.time_zone).hm;
  return {
    label: clock.label,
    offset: formatUtcOffset(now, clock.time_zone),
    ...clockTimeParts(hm, format),
    dimmed: clockDimmed(clock),
    hands: clockHands(hm),
  };
}

/** The clocks a dashboard shows: the `shown` ones, in `position` order. */
export function shownClocks(clocks: readonly DashboardClockDto[]): DashboardClockDto[] {
  return clocks.filter((c) => c.shown).sort((a, b) => a.position - b.position || a.id - b.id);
}

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** A wall-clock `HH:MM` in the viewer's format, as one string: «14:05», «2:05 PM». */
export function formatClockTime(hm: string, format: ClockFormat, t: Translate): string {
  const { time, half } = clockTimeParts(hm, format);
  return half == null ? time : `${time}\u00A0${t(`dashboard.clocks.${half}`)}`;
}

/** «3 h 30», «3 h», «45 min» (at least a minute), rounded up to the minute. */
export function formatClockDuration(ms: number, t: Translate): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return t("dashboard.clocks.minutes", { m });
  if (m === 0) return t("dashboard.clocks.hours", { h });
  return t("dashboard.clocks.hoursMinutes", { h, m: String(m).padStart(2, "0") });
}

/**
 * The clock's tooltip, one line each: its market and state («NYSE · open»), the next edge
 * («closes 16:00 (in 3 h 30)» on the city's same day, «opens Mon 09:30» on another), and the
 * city's date when it is not Chile's. Times and days are on the clock's own wall clock, times in the
 * viewer's clock format. Empty for
 * a clock with no market whose day is Chile's (the tooltip then shows nothing).
 */
export function clockTooltipLines(clock: DashboardClockDto, now: Date, format: ClockFormat, t: Translate): string[] {
  const lines: string[] = [];
  const here = zonedWallClock(now, clock.time_zone);
  const session = clock.session;
  if (clock.market_id != null && session != null) {
    const market = clock.market_label ?? clock.market_id;
    lines.push(t(`dashboard.clocks.state.${session.state}`, { market }));
    if (session.next_edge_at != null && session.next_edge != null) {
      const at = new Date(session.next_edge_at);
      if (Number.isNaN(at.getTime())) throw new Error(`clock ${clock.id}: next_edge_at is no time: ${session.next_edge_at}`);
      const edge = zonedWallClock(at, clock.time_zone);
      lines.push(
        edge.ymd === here.ymd
          ? t(`dashboard.clocks.${session.next_edge}sIn`, { time: formatClockTime(edge.hm, format, t), in: formatClockDuration(at.getTime() - now.getTime(), t) })
          : t(`dashboard.clocks.${session.next_edge}sOn`, {
              day: t(`common.weekdayShort.${edge.weekday}`),
              time: formatClockTime(edge.hm, format, t),
            })
      );
    }
  }
  const home = zonedWallClock(now, HOME_TIME_ZONE);
  if (here.ymd !== home.ymd) {
    lines.push(t("dashboard.clocks.cityDate", { day: t(`common.weekdayShort.${here.weekday}`), date: here.ymd, city: clock.label }));
  }
  return lines;
}

/** The longest a `setTimeout` waits (a larger delay fires at once). */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** After a re-read that still names a past edge, wait this long before asking again. */
export const PAST_EDGE_RETRY_MS = 60_000;

/**
 * How long until the clocks should be read again: at the earliest next edge of a shown clock (a
 * second after it, so the server is past it), null when none has one. An edge the server still
 * names at or before now (its answer raced the edge) waits `PAST_EDGE_RETRY_MS`, so a stale answer
 * never loops.
 */
export function clocksRefetchDelayMs(clocks: readonly DashboardClockDto[], now: number): number | null {
  let earliest: number | null = null;
  for (const c of clocks) {
    if (!c.shown || c.session?.next_edge_at == null) continue;
    const at = Date.parse(c.session.next_edge_at);
    if (Number.isNaN(at)) throw new Error(`clock ${c.id}: next_edge_at is no time: ${c.session.next_edge_at}`);
    if (earliest == null || at < earliest) earliest = at;
  }
  if (earliest == null) return null;
  const delay = earliest - now;
  if (delay <= 0) return PAST_EDGE_RETRY_MS;
  return Math.min(delay + 1000, MAX_TIMEOUT_MS);
}

/** Milliseconds from `now` to the start of the next minute (the clocks tick on the minute). */
export function msToNextMinute(now: number): number {
  return 60_000 - (now % 60_000);
}
