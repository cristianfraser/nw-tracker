import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { formatCurrency } from "../../format";
import { dayOfMonthLabelParts, formatYearMonthLabel } from "../../formatDateLabel";
import type { UpcomingTimelineDto, UpcomingTimelineLaneDto } from "../../types";
import { cn } from "../../cn";
import { holidayLayers } from "../../holidayStyle";
import { ArrowDownRightIcon } from "../icons/MoneyDirectionIcons";
import { PackageIcon } from "../icons/PackageIcon";
import styles from "./UpcomingRuler.module.css";

/** What the pointer is on: the list rows it stands for (by key). */
export type RulerHover = { keys: readonly string[] } | null;

const pct = (fraction: number): string => `${fraction * 100}%`;

/** The height of a payment tick: a little for the smallest day, up to this much more for the busiest. */
const TICK_MIN_PX = 4;
const TICK_RANGE_PX = 14;
/** The sideways step between ticks of different kinds on one day. */
const TICK_STACK_PX = 7;

/** A lane's link: the bank's page in a new tab, an app route, or nothing. */
function LaneLink({ lane, className, style, title, onEnter, onLeave, children }: {
  lane: UpcomingTimelineLaneDto;
  className: string;
  style: React.CSSProperties;
  title: string;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const common = { className, style, title, onMouseEnter: onEnter, onMouseLeave: onLeave, onFocus: onEnter, onBlur: onLeave };
  if (lane.route_path == null) return <span {...common}>{children}</span>;
  if (lane.external) {
    return (
      <a {...common} href={lane.route_path} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <Link {...common} to={lane.route_path}>
      {children}
    </Link>
  );
}

/**
 * The ruler above «Calendario»'s month lists (docs/santander-promos-calendar-plan.md §4): the two
 * months as one row of days. Every dated row is a tick (a payment's height is its day's share of the
 * busiest day, money in a ring, a card close a diamond, a delivery a square), every range a bar in
 * its own lane with its end beside it. The server computed each position, height, lane row and
 * clip (`upcoming_payments.timeline`); this only draws. Hovering a tick or a bar marks the list rows
 * it stands for, and a row marks its tick (`hover`, kept by the panel); a tick's date, kind, rows
 * and amount are its accessible label. With no `timeline` yet the empty frame shows (dimmed by the
 * panel). With no ranges there are no lane rows.
 */
/** A month block narrower than this (of the ruler) cannot hold its name: the name sits at the ruler's right edge. */
const MONTH_NAME_MIN_WIDTH = 0.12;

export function UpcomingRuler({
  timeline,
  unit,
  rowName,
  hover,
  onHover,
}: {
  timeline: UpcomingTimelineDto | null;
  /** The payload's unit, for a tick's amount in its label. */
  unit: string;
  /** A list row's name by its key, for a tick's label. */
  rowName: (key: string) => string;
  hover: RulerHover;
  onHover: (hover: RulerHover) => void;
}) {
  const { t } = useTranslation();
  const hoverKeys = hover == null ? null : new Set(hover.keys);
  const on = (keys: readonly string[]): boolean => hoverKeys != null && keys.some((k) => hoverKeys.has(k));
  const laneHint = (lane: UpcomingTimelineLaneDto): string =>
    [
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

  return (
    <div className={styles.ruler} role="group" aria-label={t("dashboard.ccUpcoming.timeline.ariaLabel")}>
      <div className={styles.monthRow}>
        {timeline?.months.map((m) => (
          <span key={m.month} className={styles.monthName} style={m.width < MONTH_NAME_MIN_WIDTH ? { right: 0 } : { left: pct(m.left) }}>
            {formatYearMonthLabel(m.month)}
          </span>
        ))}
      </div>
      <div className={styles.axisRow}>
        {timeline?.axis.map((a) => (
          <span key={a.date} className={cn("mono", styles.axisMark)} style={{ left: `clamp(0.35rem, ${pct(a.at)}, calc(100% - 0.35rem))` }}>
            {dayOfMonthLabelParts(a.date).day}
          </span>
        ))}
      </div>
      <div className={styles.body}>
        <div className={styles.bg}>
          {timeline?.weekends.map((w) => (
            <div key={w.left} className={styles.weekend} style={{ left: pct(w.left), width: pct(w.width) }} />
          ))}
        </div>
        {timeline?.holidays.map((h) => (
          <div
            key={h.date}
            className={styles.holiday}
            style={{ left: pct(h.at - 0.5 / timeline.days), width: pct(1 / timeline.days), ...holidayLayers(h.calendars.map((c) => c.calendar)) }}
            title={`${h.date} · ${h.calendars.map((c) => `${t(`calendar.holidays.${c.key}`)} (${t(`calendar.holidayCalendars.${c.calendar}`)})`).join(" · ")}`}
          />
        ))}
        {timeline?.today_at != null ? (
          <div className={styles.today} style={{ left: pct(timeline.today_at) }} title={t("dashboard.ccUpcoming.timeline.today", { date: timeline.today })} />
        ) : null}
        <div className={styles.payLane}>
          {timeline?.ticks.map((tick, i) => (
            <button
              type="button"
              key={`${tick.date}|${tick.kind}`}
              className={cn(
                styles.tick,
                tick.kind === "payment" && styles.tickPayment,
                tick.kind === "incoming" && styles.tickIncoming,
                tick.kind === "close" && styles.tickClose,
                tick.kind === "delivery" && styles.tickDelivery,
                tick.late && styles.tickLate,
                tick.soon != null && styles.tickSoon,
                on(tick.row_keys) && styles.tickOn
              )}
              style={{
                left: tick.stack === 0 ? pct(tick.at) : `calc(${pct(tick.at)} + ${tick.stack * TICK_STACK_PX}px)`,
                height: tick.ratio != null ? `${TICK_MIN_PX + tick.ratio * TICK_RANGE_PX}px` : undefined,
              }}
              aria-label={[
                tick.date,
                t(`dashboard.ccUpcoming.timeline.kind.${tick.kind}`),
                tick.row_keys.map(rowName).join(", "),
                tick.amount_in_unit != null ? formatCurrency(tick.amount_in_unit, unit) : null,
              ]
                .filter((s) => s != null)
                .join(" · ")}
              data-tick={i}
              onMouseEnter={() => onHover({ keys: tick.row_keys })}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover({ keys: tick.row_keys })}
              onBlur={() => onHover(null)}
              onClick={() => onHover({ keys: tick.row_keys })}
            >
              {tick.kind === "incoming" ? <ArrowDownRightIcon size={9} strokeWidth={2.5} className={styles.tickArrow} /> : null}
            </button>
          ))}
        </div>
        {timeline != null && timeline.lane_rows > 0 ? (
          <div className={styles.lanes} style={{ height: `${(timeline.lane_rows + (timeline.more_lanes > 0 ? 1 : 0)) * 1.15}rem` }}>
            {timeline.lanes.map((lane) => {
              const keys = lane.kind === "delivery" ? [lane.key] : [];
              const enter = () => onHover({ keys });
              // The anchor spans from where the bar starts to the ruler's edge (name after), from the
              // edge to where the bar ends (name before) or just the bar (name in it), so the name
              // clips at the room it has.
              const end = lane.left + lane.width;
              const [from, span] = lane.name_at === "after" ? [lane.left, 1 - lane.left] : lane.name_at === "before" ? [0, end] : [lane.left, lane.width];
              const barWidth = lane.width / span;
              const barSide = lane.name_at === "before" ? { right: 0 } : { left: 0 };
              const name = lane.kind === "delivery" ? (
                <>
                  <PackageIcon size={11} className={styles.parcel} aria-label={t("calendar.kinds.delivery")} />
                  {lane.name}
                </>
              ) : (
                lane.name
              );
              return (
                <LaneLink
                  key={lane.key}
                  lane={lane}
                  className={cn(styles.item, on([lane.key]) && styles.itemOn)}
                  style={{ top: `${lane.row * 1.15}rem`, left: pct(from), width: pct(span) }}
                  title={laneHint(lane)}
                  onEnter={enter}
                  onLeave={() => onHover(null)}
                >
                  <span
                    className={cn(styles.bar, lane.clipped_start && styles.barStarted, lane.clipped_end && styles.barClippedEnd, lane.state === "future" && styles.barFuture)}
                    style={{ ...barSide, width: pct(barWidth) }}
                  >
                    {lane.name_at === "bar" ? <span className={styles.barName}>{name}</span> : null}
                  </span>
                  {lane.name_at !== "bar" ? (
                    <span
                      className={cn(styles.endText, lane.name_at === "after" ? styles.endTextAfter : styles.endTextBefore)}
                      style={lane.name_at === "after" ? { left: pct(barWidth) } : { right: pct(barWidth) }}
                    >
                      <span>{name}</span>
                    </span>
                  ) : null}
                </LaneLink>
              );
            })}
            {timeline.more_lanes > 0 ? (
              <Link to="/calendar" className={cn("text-link", styles.more)} title={t("dashboard.ccUpcoming.timeline.moreHint", { n: timeline.more_lanes })}>
                {t("dashboard.ccUpcoming.timeline.more", { n: timeline.more_lanes })}
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
