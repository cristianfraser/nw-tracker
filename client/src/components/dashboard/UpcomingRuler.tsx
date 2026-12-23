import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { dayOfMonthLabelParts, formatYearMonthLabel } from "../../formatDateLabel";
import { cn } from "../../cn";
import { holidayLayers } from "../../holidayStyle";
import { ParcelIcon, ParcelSmallIcon } from "../icons/ParcelIcons";
import { ArrowInPixelIcon, CardUprightPixelIcon } from "../icons/pixelIcons";
import { Tooltip } from "../ui/Tooltip";
import { useRulerStyle } from "./rulerGrid";
import { RulerLaneLink } from "./RulerLaneLink";
import { UpcomingRulerGrid } from "./UpcomingRulerGrid";
import { holidayHint, laneHint, paymentTickPx, tickLabel, type UpcomingRulerProps } from "./rulerMarks";
import styles from "./UpcomingRuler.module.css";

const pct = (fraction: number): string => `${fraction * 100}%`;

/** The sideways step between ticks of different kinds on one day. */
const TICK_STACK_PX = 7;

/**
 * The ruler above «Calendario»'s month lists (docs/history/santander-promos-calendar-plan.md §4): the two
 * months as one row of days. Every dated row is a tick (a payment's height is its day's share of the
 * busiest day, money in an arrow, a card close a small card, a delivery a parcel), every range a bar in
 * its own lane with its name inside it (cut with an ellipsis; the bar's tooltip gives it whole). The server computed each position, height, lane row and
 * clip (`upcoming_payments.timeline`); this only draws. Hovering a tick or a bar marks the list rows
 * it stands for, and a row marks its tick (`hover`, kept by the panel); a tick's date, kind, rows
 * and amount are its accessible label. With no `timeline` yet the empty frame shows (dimmed by the
 * panel). With no ranges there are no lane rows.
 */
/** A month block narrower than this (of the ruler) cannot hold its name: the name sits at the ruler's right edge. */
const MONTH_NAME_MIN_WIDTH = 0.12;

/** One lane row's height under the ruler, in rem. */
const LANE_ROW_REM = 1.15;

/** The ruler as the theme draws it (`--ruler-style`): the band below, or the spreadsheet grid. */
export function UpcomingRuler(props: UpcomingRulerProps) {
  return useRulerStyle() === "grid" ? <UpcomingRulerGrid {...props} /> : <UpcomingRulerBand {...props} />;
}

function UpcomingRulerBand({ timeline, unit, rowName, hover, onHover, onPick }: UpcomingRulerProps) {
  const { t } = useTranslation();
  const hoverKeys = hover == null ? null : new Set(hover.keys);
  const on = (keys: readonly string[]): boolean => hoverKeys != null && keys.some((k) => hoverKeys.has(k));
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
          <Tooltip key={h.date} content={holidayHint(t, h)} focusable={false}>
            <div
              className={styles.holiday}
              style={{ left: pct(h.at - 0.5 / timeline.days), width: pct(1 / timeline.days), ...holidayLayers(h.calendars.map((c) => c.calendar)) }}
            />
          </Tooltip>
        ))}
        {timeline?.today_at != null ? (
          <Tooltip content={t("dashboard.ccUpcoming.timeline.today", { date: timeline.today })} focusable={false}>
            <div className={styles.today} style={{ left: pct(timeline.today_at) }} />
          </Tooltip>
        ) : null}
        <div className={styles.payLane}>
          {timeline?.ticks.map((tick, i) => (
            <button
              type="button"
              key={`${tick.date}|${tick.kind}`}
              data-track={`upcoming-tick:${tick.kind}`}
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
                height: tick.ratio != null ? `${paymentTickPx(tick.ratio)}px` : undefined,
              }}
              aria-label={tickLabel(t, tick, unit, rowName)}
              data-tick={i}
              onMouseEnter={() => onHover({ keys: tick.row_keys })}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover({ keys: tick.row_keys })}
              onBlur={() => onHover(null)}
              onClick={() => (onPick ? onPick(tick.row_keys) : onHover({ keys: tick.row_keys }))}
            >
              {tick.kind === "incoming" ? <ArrowInPixelIcon className={styles.tickArrow} /> : null}
              {tick.kind === "close" ? <CardUprightPixelIcon className={styles.tickArrow} /> : null}
              {tick.kind === "delivery" ? <ParcelSmallIcon className={styles.tickArrow} /> : null}
            </button>
          ))}
        </div>
        {timeline == null ? (
          // Before the timeline arrives, one lane's room (the usual count: a cuota plan or a
          // delivery), so the list under the ruler does not move down when it lands.
          <div className={styles.lanes} style={{ height: `${LANE_ROW_REM}rem` }} aria-hidden="true" />
        ) : null}
        {timeline != null && timeline.lane_rows > 0 ? (
          <div className={styles.lanes} style={{ height: `${(timeline.lane_rows + (timeline.more_lanes > 0 ? 1 : 0)) * LANE_ROW_REM}rem` }}>
            {timeline.lanes.map((lane) => {
              const keys = lane.kind === "delivery" ? [lane.key] : [];
              const enter = () => onHover({ keys });
              const name = lane.kind === "delivery" ? (
                <>
                  <ParcelIcon className={styles.parcel} aria-label={t("calendar.kinds.delivery")} />
                  {lane.name}
                </>
              ) : (
                lane.name
              );
              return (
                <RulerLaneLink
                  key={lane.key}
                  lane={lane}
                  className={cn(styles.item, on([lane.key]) && styles.itemOn)}
                  style={{ top: `${lane.row * LANE_ROW_REM}rem`, left: pct(lane.left), width: pct(lane.width) }}
                  hint={laneHint(t, lane)}
                  onEnter={enter}
                  onLeave={() => onHover(null)}
                >
                  <span
                    className={cn(styles.bar, lane.clipped_start && styles.barStarted, lane.clipped_end && styles.barClippedEnd, lane.state === "future" && styles.barFuture)}
                  >
                    {/* The name stays in the bar, clipped; the lane's tooltip carries it whole. */}
                    <span className={styles.barName}>{name}</span>
                  </span>
                </RulerLaneLink>
              );
            })}
            {timeline.more_lanes > 0 ? (
              <Tooltip content={t("dashboard.ccUpcoming.timeline.moreHint", { n: timeline.more_lanes })}>
                <Link to="/calendar" className={cn("text-link", styles.more)}>
                  {t("dashboard.ccUpcoming.timeline.more", { n: timeline.more_lanes })}
                </Link>
              </Tooltip>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
