import type { TFunction } from "i18next";
import { formatCurrency } from "../../format";
import type { UpcomingTimelineDto, UpcomingTimelineLaneDto, UpcomingTimelineTickDto } from "../../types";

/* What the ruler's two renderings share (`--ruler-style`): their props, the marks' words, a payment's height. */

/** The rows lit together; `fromList` when a list row lit itself (it is on screen: nothing to scroll to). */
export type RulerHover = { keys: readonly string[]; fromList?: boolean } | null;

export type UpcomingRulerProps = {
  timeline: UpcomingTimelineDto | null;
  /** The payload's unit, for a tick's amount in its label. */
  unit: string;
  /** A list row's name by its key, for a tick's label. */
  rowName: (key: string) => string;
  hover: RulerHover;
  onHover: (hover: RulerHover) => void;
  /** Under `--pointer-feedback: select`: a press on a mark selects its rows. */
  onPick?: (keys: readonly string[]) => void;
};

/** The height of a payment tick: a little for the smallest day, up to this much more for the busiest. */
const TICK_MIN_PX = 4;
const TICK_RANGE_PX = 14;
export const PAYMENT_TICK_MAX_PX = TICK_MIN_PX + TICK_RANGE_PX;

export function paymentTickPx(ratio: number): number {
  return TICK_MIN_PX + ratio * TICK_RANGE_PX;
}

/** A range's tooltip: its kind, name, days, and how long is left or until it starts. */
export function laneHint(t: TFunction, lane: UpcomingTimelineLaneDto): string {
  return [
    t(`calendar.range.short.${lane.kind}`),
    lane.name,
    `${lane.date} → ${lane.date_to}`,
    lane.state === "future"
      ? t("dashboard.ccUpcoming.timeline.startsIn", { n: lane.starts_in_days })
      : lane.days_left === 0
        ? t("dashboard.ccUpcoming.timeline.endsToday")
        : t("dashboard.ccUpcoming.timeline.daysLeft", { n: lane.days_left }),
  ]
    .filter((s) => s != null)
    .join(" · ");
}

/** A tick's accessible label: its date, kind, rows and amount. */
export function tickLabel(t: TFunction, tick: UpcomingTimelineTickDto, unit: string, rowName: (key: string) => string): string {
  return [
    tick.date,
    t(`dashboard.ccUpcoming.timeline.kind.${tick.kind}`),
    tick.row_keys.map(rowName).join(", "),
    tick.amount_in_unit != null ? formatCurrency(tick.amount_in_unit, unit) : null,
  ]
    .filter((s) => s != null)
    .join(" · ");
}

/** A holiday's tooltip: the day, and its name in each calendar that closes. */
export function holidayHint(t: TFunction, h: UpcomingTimelineDto["holidays"][number]): string {
  return `${h.date} · ${h.calendars.map((c) => `${t(`calendar.holidays.${c.key}`)} (${t(`calendar.holidayCalendars.${c.calendar}`)})`).join(" · ")}`;
}
