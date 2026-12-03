import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { formatCurrency } from "../../format";
import { dayOfMonthLabelParts, formatMonthDayIso, formatYearMonthLabel } from "../../formatDateLabel";
import type { UpcomingTimelineDto, UpcomingTimelineLaneDto, UpcomingTimelineTickDto } from "../../types";
import { cn } from "../../cn";
import { PackageIcon } from "../icons/PackageIcon";
import styles from "./UpcomingRuler.module.css";

/** What the pointer is on: the list rows it stands for (by key) and, for a tick or a bar, the line the ruler reads out. */
export type RulerHover = { keys: readonly string[]; text: ReactNode } | null;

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
 * it stands for, and a row marks its tick (`hover`, kept by the panel). With no `timeline` yet the
 * empty frame shows (dimmed by the panel). With no ranges there are no lane rows.
 */
export function UpcomingRuler({
  timeline,
  unit,
  rowName,
  hover,
  onHover,
}: {
  timeline: UpcomingTimelineDto | null;
  unit: string;
  /** A list row's name by its key, for the line a tick reads out. */
  rowName: (key: string) => string;
  hover: RulerHover;
  onHover: (hover: RulerHover) => void;
}) {
  const { t } = useTranslation();
  const on = (keys: readonly string[]): boolean => hover != null && keys.some((k) => hover.keys.includes(k));
  const tickText = (tick: UpcomingTimelineTickDto): ReactNode => (
    <>
      <b className="mono">{tick.date}</b> · {tick.row_keys.map(rowName).join(" · ")}
      {tick.amount_in_unit != null ? <> · <span className="mono">{formatCurrency(tick.amount_in_unit, unit)}</span></> : null}
    </>
  );
  const endText = (lane: UpcomingTimelineLaneDto): ReactNode => {
    if (lane.state === "future") {
      return (
        <b className="mono">
          {formatMonthDayIso(lane.date)} → {formatMonthDayIso(lane.date_to)}
        </b>
      );
    }
    return (
      <>
        <b className="mono">{t("dashboard.ccUpcoming.timeline.until", { date: formatMonthDayIso(lane.date_to) })}</b>
        {" · "}
        {lane.days_left === 0 ? t("dashboard.ccUpcoming.timeline.endsToday") : t("dashboard.ccUpcoming.timeline.daysLeft", { n: lane.days_left })}
      </>
    );
  };
  const laneHint = (lane: UpcomingTimelineLaneDto): string =>
    [
      t(`calendar.range.short.${lane.kind}`),
      lane.name,
      `${lane.date} → ${lane.date_to}`,
      lane.state === "future" ? t("dashboard.ccUpcoming.timeline.startsIn", { n: lane.starts_in_days }) : null,
    ]
      .filter((s) => s != null)
      .join(" · ");

  return (
    <div className={styles.ruler} role="group" aria-label={t("dashboard.ccUpcoming.timeline.ariaLabel")}>
      <div className={styles.monthRow}>
        {timeline?.months.map((m) => (
          <span key={m.month} className={styles.monthName} style={{ left: pct(m.left) }}>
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
          {timeline?.months.slice(1).map((m) => (
            <div key={m.month} className={styles.monthLine} style={{ left: pct(m.left) }} />
          ))}
        </div>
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
              aria-label={`${tick.date} · ${t(`dashboard.ccUpcoming.timeline.kind.${tick.kind}`)} · ${tick.row_keys.map(rowName).join(", ")}`}
              data-tick={i}
              onMouseEnter={() => onHover({ keys: tick.row_keys, text: tickText(tick) })}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover({ keys: tick.row_keys, text: tickText(tick) })}
              onBlur={() => onHover(null)}
              onClick={() => onHover({ keys: tick.row_keys, text: tickText(tick) })}
            />
          ))}
        </div>
        {timeline != null && timeline.lane_rows > 0 ? (
          <div className={styles.lanes} style={{ height: `${(timeline.lane_rows + (timeline.more_lanes > 0 ? 1 : 0)) * 1.15}rem` }}>
            {timeline.lanes.map((lane) => {
              const keys = lane.kind === "delivery" ? [lane.key] : [];
              const enter = () => onHover({ keys, text: <b>{laneHint(lane)}</b> });
              // The anchor spans from where the bar starts to the ruler's edge (text after), from the
              // edge to where the bar ends (text before) or just the bar (text inside), so the text
              // clips at the room it has.
              const end = lane.left + lane.width;
              const [from, span] = lane.end_label === "after" ? [lane.left, 1 - lane.left] : lane.end_label === "before" ? [0, end] : [lane.left, lane.width];
              const barWidth = lane.width / span;
              const barSide = lane.end_label === "before" ? { right: 0 } : { left: 0 };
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
                    {lane.name_in_bar || lane.end_label === "inside" ? (
                      <span className={styles.barName}>{lane.end_label === "inside" ? endText(lane) : name}</span>
                    ) : null}
                  </span>
                  {lane.end_label !== "inside" ? (
                    <span
                      className={cn(styles.endText, lane.end_label === "after" ? styles.endTextAfter : styles.endTextBefore)}
                      style={lane.end_label === "after" ? { left: pct(barWidth) } : { right: pct(barWidth) }}
                    >
                      <span>
                        {lane.name_in_bar ? null : <>{name} · </>}
                        {endText(lane)}
                      </span>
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
      <div className={styles.readout} aria-live="polite">
        {hover?.text ?? (timeline != null ? t("dashboard.ccUpcoming.timeline.today", { date: timeline.today }) : null)}
      </div>
      <ul className={styles.legend}>
        <li><i className={styles.legendPayment} />{t("dashboard.ccUpcoming.timeline.legend.payment")}</li>
        <li><i className={styles.legendIncoming} />{t("dashboard.ccUpcoming.timeline.legend.incoming")}</li>
        <li><i className={styles.legendClose} />{t("dashboard.ccUpcoming.timeline.legend.close")}</li>
        <li><i className={styles.legendDelivery} />{t("dashboard.ccUpcoming.timeline.legend.delivery")}</li>
        <li><i className={styles.legendWeekend} />{t("dashboard.ccUpcoming.timeline.legend.weekend")}</li>
      </ul>
    </div>
  );
}
