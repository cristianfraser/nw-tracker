import type { CSSProperties } from "react";
import { Link } from "react-router-dom";
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { cn } from "../../cn";
import { dayOfMonthLabelParts, formatMonthShortLabel, formatYearMonthLabel } from "../../formatDateLabel";
import { HOLIDAY_SLOT_COUNT, holidaySlotsOf } from "../../holidayStyle";
import { useTranslation } from "../../i18n";
import type { UpcomingTimelineDto, UpcomingTimelineTickDto } from "../../types";
import { useElementSize } from "../charts/useElementSize";
import { ParcelIcon, ParcelSmallIcon } from "../icons/ParcelIcons";
import { ArrowInPixelIcon, CardUprightPixelIcon, CutLeftPixelIcon, CutRightPixelIcon, TodayPixelIcon } from "../icons/pixelIcons";
import { Tooltip } from "../ui/Tooltip";
import { barWidth, dayHeaderCells, dayPitch, edgeIndex, lastRowHasRoom, markLeft, rangeBox, slotRows } from "./rulerGrid";
import { RulerLaneLink } from "./RulerLaneLink";
import { PAYMENT_TICK_MAX_PX, holidayHint, laneHint, paymentTickPx, tickLabel, type UpcomingRulerProps } from "./rulerMarks";
import styles from "./UpcomingRulerGrid.module.css";

/** Row heights, each with its gridline or edge. */
const HEAD_PX = 14;
const HOLIDAY_PX = 18;
const MARKS_PX = 35;
const LANE_PX = 17;
const LINE_PX = 1;

const HOLIDAY_TOP = 2 * HEAD_PX;
const MARKS_TOP = HOLIDAY_TOP + HOLIDAY_PX + LINE_PX;
const LANES_TOP = MARKS_TOP + MARKS_PX + LINE_PX;

/** The marks row in two: icons above, payments growing from its foot (with room for a late one's dot). */
const PAYMENTS_PX = PAYMENT_TICK_MAX_PX + 2;
const ICONS_PX = MARKS_PX - PAYMENTS_PX;

/** What the header's text and the «+N more» link need, in the theme's 11px face. */
const MONTH_LABEL_PX = 54;
const MONTH_SHORT_LABEL_PX = 24;
const DAY_LABEL_PX = 15;
const TODAY_LABEL_PX = 22;
const MORE_LINK_PX = 46;

const ICONS = {
  incoming: { Icon: ArrowInPixelIcon, width: 9 },
  close: { Icon: CardUprightPixelIcon, width: 7 },
  delivery: { Icon: ParcelSmallIcon, width: 9 },
} as const;
/** The sideways step between icons of one day. */
const ICON_STACK_PX = 7;
/** How far a mark's own cell (its lit or due-soon fill, its hit area) reaches past it on each side. */
const MARK_PAD_PX = 2;

/**
 * The ruler as a spreadsheet's sheet (`--ruler-style: grid`): header cells for the months and days, a
 * row of holidays (a slot per country), one of marks, and a row per lane of ranges, every day a
 * column of whole pixels ({@link dayPitch}). The same payload, hints, labels, links and hover as the band
 * (`UpcomingRuler.tsx`).
 */
export function UpcomingRulerGrid({ timeline, unit, rowName, hover, onHover }: UpcomingRulerProps) {
  const { t } = useTranslation();
  const { ref, width } = useElementSize<HTMLDivElement>();
  const drawn = timeline != null && width > 0 ? { timeline, pitch: dayPitch(width, timeline.days) } : null;
  const moreInRow = drawn != null && lastRowHasRoom(drawn.timeline.lanes, drawn.timeline, drawn.pitch, MORE_LINK_PX);
  // Before the timeline (or the width) is known, one lane's room: the list under it does not move.
  const laneRows = drawn == null ? (timeline?.lane_rows ?? 1) : drawn.timeline.lane_rows + (drawn.timeline.more_lanes > 0 && !moreInRow ? 1 : 0);
  return (
    <div className={styles.ruler} role="group" aria-label={t("dashboard.ccUpcoming.timeline.ariaLabel")}>
      <div ref={ref} className={styles.sheet} style={{ height: LANES_TOP + laneRows * LANE_PX }}>
        {drawn != null ? (
          <Sheet {...drawn} width={width} laneRows={laneRows} unit={unit} rowName={rowName} hover={hover} onHover={onHover} />
        ) : null}
      </div>
    </div>
  );
}

function Sheet({
  timeline,
  pitch,
  width,
  laneRows,
  unit,
  rowName,
  hover,
  onHover,
}: Omit<UpcomingRulerProps, "timeline"> & { timeline: UpcomingTimelineDto; pitch: number; width: number; laneRows: number }) {
  const { t } = useTranslation();
  const { days, first } = timeline;
  const gridWidth = days * pitch;
  const lit = (keys: readonly string[]): boolean => hover != null && keys.some((k) => hover.keys.includes(k));
  const dayIndex = (ymd: string): number => daysBetweenIso(first, ymd);
  const span = (from: number, to: number): CSSProperties => ({ left: from * pitch, width: (to - from) * pitch });
  const slots = slotRows(HOLIDAY_PX, HOLIDAY_SLOT_COUNT);
  const cellRows = [
    { top: HOLIDAY_TOP, height: HOLIDAY_PX },
    { top: MARKS_TOP, height: MARKS_PX },
  ];
  const iconsOfDay = new Map<string, number>();

  return (
    <>
      {timeline.months.map((m) => {
        const from = edgeIndex(m.left, days);
        const to = edgeIndex(m.left + m.width, days);
        const room = (to - from) * pitch;
        return (
          <div key={m.month} className={cn(styles.head, styles.month)} style={{ top: 0, height: HEAD_PX, ...span(from, to) }}>
            {room >= MONTH_LABEL_PX ? formatYearMonthLabel(m.month) : room >= MONTH_SHORT_LABEL_PX ? formatMonthShortLabel(m.month) : null}
          </div>
        );
      })}
      {dayHeaderCells(timeline).map((c) => {
        const room = (c.to - c.from) * pitch;
        const cell = (
          <div key={c.from} className={cn(styles.head, styles.day, c.today && styles.dayToday)} style={{ top: HEAD_PX, height: HEAD_PX, ...span(c.from, c.to) }}>
            {c.date != null && room >= DAY_LABEL_PX ? <span className="mono">{dayOfMonthLabelParts(c.date).day}</span> : null}
            {c.today && (room >= TODAY_LABEL_PX || room < DAY_LABEL_PX) ? <TodayPixelIcon className={styles.dayTodayMark} /> : null}
          </div>
        );
        return c.today ? (
          <Tooltip key={c.from} content={t("dashboard.ccUpcoming.timeline.today", { date: timeline.today })} focusable={false}>
            {cell}
          </Tooltip>
        ) : (
          cell
        );
      })}
      {/* The columns past the last day. */}
      {width > gridWidth ? <div className={styles.unused} style={{ left: gridWidth, width: width - gridWidth }} /> : null}

      {cellRows.map((row) => (
        <div key={row.top} className={styles.cells} style={{ ...row, width: gridWidth, "--ruler-pitch": `${pitch}px` } as CSSProperties}>
          {timeline.weekends.map((w) => (
            <div key={w.left} className={styles.weekend} style={span(edgeIndex(w.left, days), edgeIndex(w.left + w.width, days))} />
          ))}
        </div>
      ))}
      {[...cellRows, ...Array.from({ length: laneRows }, (_, i) => ({ top: LANES_TOP + i * LANE_PX, height: LANE_PX - LINE_PX }))].map((row) => (
        <div key={row.top} className={styles.rowLine} style={{ top: row.top + row.height, width: gridWidth }} />
      ))}

      {timeline.holidays.map((h) => (
        <Tooltip key={h.date} content={holidayHint(t, h)} focusable={false}>
          <div style={{ top: HOLIDAY_TOP, height: HOLIDAY_PX, left: dayIndex(h.date) * pitch, width: pitch - LINE_PX }}>
            {holidaySlotsOf(h.calendars.map((c) => c.calendar)).map((slot) => (
              <div key={slot} className={styles.holidaySlot} style={{ ...slots[slot], background: `var(--holiday-slot-${slot + 1}, var(--negative))` }} />
            ))}
          </div>
        </Tooltip>
      ))}

      {timeline.ticks.map((tick, i) => {
        const day = dayIndex(tick.date);
        let mark: { left: number; width: number; top: number; height: number };
        let body;
        if (tick.kind === "payment") {
          const w = barWidth(pitch);
          mark = { left: markLeft(day, w, pitch, days), width: w, top: MARKS_TOP + ICONS_PX, height: PAYMENTS_PX };
          body = <span className={styles.bar} style={{ height: Math.round(paymentTickPx(requireRatio(tick))) }} />;
        } else {
          const { Icon, width: w } = ICONS[tick.kind];
          const stack = iconsOfDay.get(tick.date) ?? 0;
          iconsOfDay.set(tick.date, stack + 1);
          mark = { left: Math.min(markLeft(day, w, pitch, days) + stack * ICON_STACK_PX, gridWidth - w), width: w, top: MARKS_TOP, height: ICONS_PX };
          body = <Icon className={styles.icon} />;
        }
        const enter = () => onHover({ keys: tick.row_keys });
        const leave = () => onHover(null);
        return (
          <button
            type="button"
            key={`${tick.date}|${tick.kind}`}
            className={cn(styles.tick, styles[tick.kind], tick.late && styles.late, tick.soon != null && styles.soon, lit(tick.row_keys) && styles.lit)}
            style={{ ...mark, left: mark.left - MARK_PAD_PX, width: mark.width + 2 * MARK_PAD_PX }}
            aria-label={tickLabel(t, tick, unit, rowName)}
            data-tick={i}
            onMouseEnter={enter}
            onMouseLeave={leave}
            onFocus={enter}
            onBlur={leave}
            onClick={enter}
          >
            {body}
          </button>
        );
      })}

      {timeline.today_at != null ? (
        <div
          className={styles.today}
          style={{ top: HOLIDAY_TOP, height: LANES_TOP - HOLIDAY_TOP, left: Math.max(0, dayIndex(timeline.today) * pitch - LINE_PX), width: pitch + LINE_PX }}
        />
      ) : null}

      {timeline.lanes.map((lane) => (
        <RulerLaneLink
          key={lane.key}
          lane={lane}
          className={cn(
            styles.range,
            lane.clipped_start && styles.rangeCutStart,
            lane.clipped_end && styles.rangeCutEnd,
            lane.state === "future" && styles.rangeFuture,
            lit([lane.key]) && styles.rangeLit
          )}
          style={{ top: LANES_TOP + lane.row * LANE_PX, height: LANE_PX - LINE_PX, ...rangeBox(lane, timeline, pitch) }}
          hint={laneHint(t, lane)}
          onEnter={() => onHover({ keys: lane.kind === "delivery" ? [lane.key] : [] })}
          onLeave={() => onHover(null)}
        >
          {lane.clipped_start ? <CutLeftPixelIcon className={styles.cut} /> : null}
          {/* The name stays in the range, cut with «…»; the tooltip carries it whole. */}
          <span className={styles.rangeName}>
            {lane.kind === "delivery" ? <ParcelIcon className={styles.parcel} aria-label={t("calendar.kinds.delivery")} /> : null}
            {lane.name}
          </span>
          {lane.clipped_end ? <CutRightPixelIcon className={styles.cut} /> : null}
        </RulerLaneLink>
      ))}
      {timeline.more_lanes > 0 ? (
        <Tooltip content={t("dashboard.ccUpcoming.timeline.moreHint", { n: timeline.more_lanes })}>
          <Link to="/calendar" className={styles.more} style={{ top: LANES_TOP + (laneRows - 1) * LANE_PX, right: Math.max(0, width - gridWidth) }}>
            {t("dashboard.ccUpcoming.timeline.more", { n: timeline.more_lanes })}
          </Link>
        </Tooltip>
      ) : null}
    </>
  );
}

function requireRatio(tick: UpcomingTimelineTickDto): number {
  if (tick.ratio == null) throw new Error(`upcoming ruler: the payment tick of ${tick.date} has no ratio`);
  return tick.ratio;
}
