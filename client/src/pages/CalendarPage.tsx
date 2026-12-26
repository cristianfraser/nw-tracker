import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import type { TFunction } from "i18next";
import { Link } from "react-router-dom";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { addCalendarMonths } from "nw-tracker-contracts/formats/months";
import { cn } from "../cn";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { ParcelIcon, ParcelSmallIcon } from "../components/icons/ParcelIcons";
import { ArrowInPixelIcon, CardPixelIcon, CheckPixelIcon } from "../components/icons/pixelIcons";
import { incomeKindColor } from "../components/income/incomeColors";
import { PageGridTile } from "../components/layout/PageGridTile";
import { Loadable } from "../components/ui/Loadable";
import { MonthGrid, type MonthGridHalf } from "../components/ui/MonthGrid";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { formatCurrency, formatMoney } from "../format";
import { formatDayMonthShortLabel, formatWeekdayShort, formatYearMonthLabel } from "../formatDateLabel";
import { useTranslation } from "../i18n";
import { holidayLayers } from "../holidayStyle";
import { calendarEventDetailText } from "../calendarEventText";
import { DeliveryActionsPanel, DeliveryMoreButton } from "../components/deliveries/DeliveryActions";
import { deliveryHasActions } from "../components/deliveries/deliveryShipment";
import { deliveryLastEventHint, deliveryUpdatedAgo } from "../components/deliveries/deliverySlots";
import { useCloseOnOutsidePointer } from "../components/deliveries/useCloseOnOutsidePointer";
import { useHeldCalendar } from "../queries/hooks";
import type { CalendarDayDto, CalendarEventDto, CalendarMonthDto, CalendarRangeDto } from "../types";
import styles from "./CalendarPage.module.css";
import { Tooltip } from "../components/ui/Tooltip";
import { entityCss } from "../chartTheme";
import { programmaticScrollBehavior } from "../motion";
import { usePointerFeedback } from "../pointerFeedback";
import { revealRow, ROW_SELECT_EVENT, selectRow } from "../listSelection";
import { LoadError } from "../components/ui/LoadError";

/** The months asked at once: the current one and the two after it. */
const FIRST_MONTHS = 3;
/** The rest of the «Upcoming» horizon, asked when its rows are scrolled to. */
const LATER_MONTHS = 3;
/** Marks a day's cell shows; the rest read «+n». */
const CELL_MARKS = 4;

/**
 * An event's mark, the same on its day's cell and on its line: a dot in its item's colour (the
 * server's `color_rgb`; a salary the income kind's), a small card for a card close, a small arrow
 * pointing down and right for money in (fainter for a pay day with no amount), a red ring around a payment past its date, a tick for a
 * payment made or anything else that happened (money landed, a close), a parcel for goods on their
 * way or delivered.
 */
function EventMark({ event, inCell = false }: { event: CalendarEventDto; inCell?: boolean }) {
  if (event.kind === "delivery") {
    // A day cell fits the dots' row: the parcel has its own 9 px drawing there.
    const Parcel = inCell ? ParcelSmallIcon : ParcelIcon;
    return <Parcel className={cn(styles.mark, styles.markDelivery)} />;
  }
  if (event.status === "paid" || event.status === "done") {
    return <CheckPixelIcon className={cn(styles.mark, styles.markPaid)} />;
  }
  const pastDue = event.status === "overdue" || event.status === "late";
  // No colour from the server: a salary reads in the income page's salary colour, money in white, the rest neutral.
  const color =
    event.color_rgb != null
      ? entityCss(event.color_rgb)
      : event.kind === "salary"
        ? incomeKindColor("salary")
        : event.direction === "in"
          ? "var(--text)"
          : "var(--muted)";
  const style = { "--mark": color } as CSSProperties;
  if (event.kind !== "card_close" && event.direction === "in") {
    return (
      <ArrowInPixelIcon
        className={cn(styles.mark, styles.markIn, event.amount == null && styles.markInFaint, pastDue && styles.markPastDue)}
        style={style}
      />
    );
  }
  if (event.kind === "card_close") {
    return <CardPixelIcon className={cn(styles.mark, styles.markClose, pastDue && styles.markPastDue)} style={style} />;
  }
  return <i className={cn(styles.mark, pastDue && styles.markPastDue)} style={style} aria-hidden="true" />;
}


/**
 * The amount in the display unit, «+» on money in; an estimated or expected amount reads in
 * italics (the dashboard's convention), its reason on hover; stated in another currency, the hover
 * adds the amount as stated. A card close's amount is the bill so far (a later close's, its scheduled cuotas), said on hover.
 */
function EventAmount({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  // A cuota whose loan lacks data: its name links to the page that asks for it.
  if (event.amount == null) {
    return event.kind === "mortgage" ? (
      <Tooltip content={t("dashboard.ccUpcoming.amountMissingHint")}>
        <span className="muted">{t("dashboard.ccUpcoming.amountMissing")}</span>
      </Tooltip>
    ) : null;
  }
  const hints: string[] = [];
  // A close still ahead shows the bill so far; one that happened, what it billed.
  if (event.kind === "card_close" && event.status !== "done" && event.detail?.kind !== "cuotas_only") hints.push(t("calendar.closeBillSoFar"));
  if (event.detail?.kind === "cuotas_only") hints.push(t("calendar.cuotasOnlyHint"));
  if (event.amount_certainty === "estimated") hints.push(t("calendar.estimatedHint"));
  if (event.amount_certainty === "expected") hints.push(t("calendar.expectedHint"));
  if (event.amount_in_unit == null) throw new Error(`calendar: ${event.key} has an amount but none in the unit`);
  if (event.amount.currency !== unit) hints.push(formatMoney(event.amount, { precision: "full" }));
  const sign = event.direction === "in" ? "+" : "";
  const unsure = event.amount_certainty === "estimated" || event.amount_certainty === "expected";
  return (
    <Tooltip content={hints.join(" · ") || null}>
    <span
      className={cn("mono", unsure && styles.estimate, event.kind === "card_close" && "muted")}
    >
      {sign}
      {formatCurrency(event.amount_in_unit, unit)}
    </span>
    </Tooltip>
  );
}

/**
 * What a range says on a day it is named: its first shown day (when it started, or since when),
 * its last day (or until when, at the month's end) and today. A delivery window is named by its own
 * list row, not here.
 */
function rangeNotes(t: TFunction, range: CalendarRangeDto, date: string, today: string): string[] {
  if (range.event.kind === "delivery") return [];
  const { event } = range;
  const notes: string[] = [];
  if (date === range.shown_from) {
    notes.push(event.date === range.shown_from ? t("calendar.range.starts") : t("calendar.range.since", { date: formatDayMonthShortLabel(event.date) }));
  }
  if (date === range.shown_to) {
    notes.push(event.date_to === range.shown_to ? t("calendar.range.lastDay") : t("calendar.range.until", { date: formatDayMonthShortLabel(event.date_to) }));
  } else if (date === today) {
    notes.push(t("calendar.range.until", { date: formatDayMonthShortLabel(event.date_to) }));
  }
  if (event.status === "done" && date === range.shown_to) notes.push(t("calendar.range.ended"));
  return notes;
}

/** A range named on its day: its kind, its name (a promotion links to the bank's page, in a new tab), what the day is for it. */
function RangeLine({ range, notes }: { range: CalendarRangeDto; notes: string[] }) {
  const { t } = useTranslation();
  const { event } = range;
  const ended = event.status === "done";
  const detail = event.detail ? calendarEventDetailText(t, event.detail, event.date, event.date_to) : null;
  return (
    <Tooltip content={`${event.date} → ${event.date_to}`}>
    <li className={cn(styles.event, ended && styles.paid)}>
      <span className={styles.kind}>
        <i className={cn(styles.mark, styles.markRange)} aria-hidden="true" />
        {t(`calendar.kinds.${event.kind}`)}
      </span>
      <span className={styles.name}>
        {event.route_path ? (
          <a href={event.route_path} target="_blank" rel="noopener noreferrer" className="text-link">
            {event.name}
          </a>
        ) : (
          event.name
        )}
        {detail ? <span className="muted"> · {detail}</span> : null}
        <span className="muted"> · {notes.join(" · ")}</span>
      </span>
      <span className={styles.amount} />
    </li>
    </Tooltip>
  );
}

/** What a past event says happened: paid, delivered, received (money in) or closed (a card close). */
function happenedWord(t: TFunction, event: CalendarEventDto): string {
  if (event.status === "paid") return t("calendar.paid");
  if (event.kind === "delivery") return t("calendar.done.delivered");
  if (event.kind === "card_close") return t("calendar.done.closed");
  if (event.kind === "promotion") return t("calendar.range.ended");
  if (event.direction === "in") return t("calendar.done.received");
  throw new Error(`calendar: no word for done ${event.kind} ${event.key}`);
}

/** One event: its kind, its name (linked to its page), its detail, and its amount on the right. */
function EventLine({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const actionable = event.kind === "delivery" && deliveryHasActions(event);
  useCloseOnOutsidePointer(open, panelId, () => setOpen(false));
  // A delivery nobody dated says how long ago its carrier last said anything (the home tile's date slot).
  const delivery = event.detail?.kind === "delivery" ? event.detail : null;
  const updated = delivery && !delivery.dated && delivery.last_event ? delivery.last_event : null;
  const pastDue = event.status === "overdue" || event.status === "late";
  // What happened reads like a payment made: muted, with the kind's word.
  const happened = event.status === "paid" || event.status === "done";
  // A delivery past its date with no delivered signal reads muted (listed until it is closed).
  const unconfirmed = event.detail?.kind === "delivery" && event.detail.status === "unconfirmed";
  const detail = event.detail ? calendarEventDetailText(t, event.detail, event.date, event.date_to) : null;
  const dateHint = event.date_certainty === "estimated" ? `≈ ${event.date}` : event.date;
  // The day it was due: a late delivery's is the last day it was promised for (a range's end), as the home tile shows it.
  const dueDay = event.status === "late" && event.detail?.kind === "delivery" ? event.date_to : event.date;
  const name = event.route_path ? (
    <Link to={event.route_path} className="text-link">
      {event.name}
    </Link>
  ) : (
    event.name
  );
  return (
    <Tooltip content={unconfirmed ? `${dateHint} · ${t("calendar.delivery.unconfirmedHint")}` : dateHint}>
    <li
      data-delivery-row={actionable ? panelId : undefined}
      className={cn(styles.event, pastDue && styles.pastDue, unconfirmed && styles.unconfirmed, happened && styles.paid, open && styles.open)}
    >
      <span className={cn(styles.kind, styles[`kind_${event.direction}`])}>
        <EventMark event={event} />
        {t(`calendar.kinds.${event.kind}`)}
      </span>
      <span className={styles.name}>
        {name}
        {detail ? <span className="muted"> · {detail}</span> : null}
        {updated ? (
          <Tooltip content={[deliveryLastEventHint(t, updated), delivery?.stale ? t("calendar.delivery.staleHint") : null].filter((s) => s != null).join(" · ")}>
            <span className={delivery?.stale ? styles.stale : "muted"}>
              {" "}
              · {deliveryUpdatedAgo(t, updated.at, new Date())}
            </span>
          </Tooltip>
        ) : null}
        {happened ? <span className="muted"> · {happenedWord(t, event)}</span> : null}
        {pastDue ? (
          <span className={styles.status}>
            {" "}
            · {t(event.status === "late" ? "calendar.late" : "calendar.overdue")} <span className="mono">{dueDay}</span>
          </span>
        ) : null}
      </span>
      <span className={styles.amount}>
        {event.kind !== "delivery" ? (
          <EventAmount event={event} unit={unit} />
        ) : actionable ? (
          <DeliveryMoreButton event={event} open={open} onToggle={() => setOpen((o) => !o)} panelId={panelId} />
        ) : null}
      </span>
      {actionable && open ? (
        <div className={styles.actionsLine}>
          <DeliveryActionsPanel event={event} id={panelId} onDone={() => setOpen(false)} />
        </div>
      ) : null}
    </li>
    </Tooltip>
  );
}

const dayRowId = (date: string) => `calendar-day-${date}`;
const monthTileId = (month: string) => `calendar-month-${month}`;

/** A day: its number and short weekday («today» / «tomorrow» under them), its holiday, its events. */
function DayRow({
  day,
  today,
  unit,
  named,
  lit,
  onLit,
}: {
  day: CalendarDayDto;
  today: string;
  unit: string;
  /** The ranges this day names, with what it says of each. */
  named: readonly { range: CalendarRangeDto; notes: string[] }[];
  lit: boolean;
  onLit: (date: string | null) => void;
}) {
  const { t } = useTranslation();
  const selecting = usePointerFeedback() === "select";
  const when = day.date === today ? t("calendar.today") : day.date === addDaysIso(today, 1) ? t("calendar.tomorrow") : null;
  return (
    <li
      id={dayRowId(day.date)}
      data-select-key={day.date}
      className={cn(styles.day, !day.bank_day && styles.offDay, day.date === today && styles.today, day.date < today && styles.pastDay, lit && styles.dayLit)}
      onMouseEnter={selecting ? undefined : () => onLit(day.date)}
      onMouseLeave={selecting ? undefined : () => onLit(null)}
    >
      <Tooltip content={day.date}>
        <div className={styles.date}>
          <span className={cn("mono", styles.dayNumber)}>{day.date.slice(8, 10)}</span>
          <span className={styles.weekday}>{formatWeekdayShort(day.date)}</span>
          {when ? <span className={styles.when}>{when}</span> : null}
        </div>
      </Tooltip>
      <ul data-select-skip="" className={styles.events}>
        {day.holidays.map((h) => (
          <li key={h.calendar} className={cn(styles.event, styles.holiday)}>
            <span className={styles.kind}>{t(`calendar.holidayKinds.${h.calendar}`)}</span>
            <span className={styles.name}>{t(`calendar.holidays.${h.key}`)}</span>
          </li>
        ))}
        {named.map((n) => (
          <RangeLine key={n.range.key} range={n.range} notes={n.notes} />
        ))}
        {day.events.map((e) => (
          <EventLine key={e.key} event={e} unit={unit} />
        ))}
      </ul>
    </li>
  );
}

/**
 * A day of the month grid: its number over its events' marks. A weekend is shaded, a holiday red-edged,
 * a past day dimmed, today outlined. A day with something on it is a button that brings its lines
 * into view; hovering or focusing it lights them, and the reverse. A past day shows what happened
 * on it, ticked (a delivery keeps its parcel). An overdue payment is on today (the server's rule) and also marks the day it was due.
 */
function DayCell({
  day,
  number,
  half,
  today,
  overdue,
  bands,
  named,
  lit,
  onLit,
}: {
  day: CalendarDayDto;
  number: number;
  half: MonthGridHalf | null;
  today: string;
  /** Payments past their date that were due this day. */
  overdue: readonly CalendarEventDto[];
  /** The ranges covering the day, one band each. */
  bands: readonly CalendarRangeDto[];
  /** How many of them the day's list names. */
  named: number;
  lit: boolean;
  onLit: (date: string | null) => void;
}) {
  const { t } = useTranslation();
  const selecting = usePointerFeedback() === "select";
  // A past day: what happened on it, and a payment due then and still unpaid.
  const marks = day.date < today ? [...overdue, ...day.events] : day.events;
  const className = cn(
    styles.cell,
    !day.bank_day && styles.cellOff,
    day.holidays.length > 0 && styles.cellHoliday,
    day.date < today && styles.cellPast,
    day.date === today && styles.cellToday,
    bands.length > 0 && styles.cellBanded,
    lit && styles.cellLit
  );
  const bandStyle = { "--bands": bands.length, ...holidayLayers(day.holidays.map((h) => h.calendar)) } as CSSProperties;
  const content = (
    <>
      <span className={styles.number}>{number}</span>
      {bands.length > 0 ? (
        <span className={styles.bands} aria-hidden="true">
          {bands.map((b) => (
            <span
              key={b.key}
              className={styles.band}
              data-kind={b.event.kind}
              data-first={day.date === b.shown_from ? "" : undefined}
              data-last={day.date === b.shown_to ? "" : undefined}
            >
              {day.date === b.shown_from ? t(`calendar.range.short.${b.event.kind}`) : null}
            </span>
          ))}
        </span>
      ) : null}
      {marks.length > 0 ? (
        <span className={styles.marks}>
          {marks.slice(0, CELL_MARKS).map((e) => (
            <EventMark key={e.key} event={e} inCell />
          ))}
          {marks.length > CELL_MARKS ? <span className={styles.more}>+{marks.length - CELL_MARKS}</span> : null}
        </span>
      ) : null}
    </>
  );
  const title = [
    day.holidays.length > 0 ? `${day.date} · ${day.holidays.map((h) => `${t(`calendar.holidays.${h.key}`)} (${t(`calendar.holidayCalendars.${h.calendar}`)})`).join(" · ")}` : day.date,
    ...bands.map((b) => b.event.name),
  ].join(" · ");
  const listed = day.events.length > 0 || day.holidays.length > 0 || named > 0;
  // A past day's overdue payment is listed on today: a cell with nothing else points there.
  const target = listed ? day.date : overdue.length > 0 ? today : null;
  if (target == null) {
    return (
      <Tooltip content={title}>
        <span className={className} style={bandStyle} data-half={half ?? undefined}>
          {content}
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={title}>
    <button
      type="button"
      className={className}
      style={bandStyle}
      data-half={half ?? undefined}
      aria-label={
        marks.length + named === 1
          ? t("calendar.dayEventsOne", { date: day.date })
          : t("calendar.dayEvents", { date: day.date, count: marks.length + named })
      }
      {...(selecting
        ? {
            // The press selects the day's row, which says so and lights this cell; no glide.
            onClick: () => {
              const row = document.getElementById(dayRowId(target));
              if (!row) return;
              selectRow(row);
              revealRow(row);
            },
          }
        : {
            onMouseEnter: () => onLit(target),
            onMouseLeave: () => onLit(null),
            onFocus: () => onLit(target),
            onBlur: () => onLit(null),
            onClick: () => document.getElementById(dayRowId(target))?.scrollIntoView({ block: "nearest", behavior: programmaticScrollBehavior() }),
          })}
    >
      {content}
    </button>
    </Tooltip>
  );
}

/** A month's «to pay» (not known while a payment's amount is not), «paid» (the month in progress) and «arriving» totals, in the payload's unit. */
function Totals({ out, inn, paid = 0, unit }: { out: number | null; inn: number; paid?: number; unit: string }) {
  const { t } = useTranslation();
  return (
    <span className={styles.totals}>
      <span>
        <span className="muted">{t("calendar.toPay")}</span> {out == null ? t("dashboard.ccUpcoming.amountMissing") : <span className="mono">{formatCurrency(out, unit)}</span>}
      </span>
      {paid !== 0 ? (
        <span>
          <span className="muted">{t("calendar.paid")}</span> <span className="mono">{formatCurrency(paid, unit)}</span>
        </span>
      ) : null}
      {inn !== 0 ? (
        <span>
          <span className="muted">{t("calendar.arriving")}</span> <span className="mono">+{formatCurrency(inn, unit)}</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * A month's row: its name and totals, its grid, and beside it (under it when narrow) the days with
 * an event or a holiday. The grid stays in view while a long month's days scroll past it.
 */
function MonthRow({
  month,
  today,
  unit,
  overdue,
  lit,
  onLit,
}: {
  month: CalendarMonthDto;
  today: string;
  unit: string;
  overdue: readonly CalendarEventDto[];
  lit: string | null;
  onLit: (date: string | null) => void;
}) {
  const { t } = useTranslation();
  const selecting = usePointerFeedback() === "select";
  const byDate = new Map(month.days.map((d) => [d.date, d]));
  const rangesByKey = new Map(month.ranges.map((r) => [r.key, r]));
  const bandsOf = (d: CalendarDayDto) => d.range_keys.map((k) => rangesByKey.get(k)!);
  const namedOf = (d: CalendarDayDto) =>
    bandsOf(d)
      .map((range) => ({ range, notes: rangeNotes(t, range, d.date, today) }))
      .filter((n) => n.notes.length > 0);
  const listed = month.days.filter((d) => d.events.length > 0 || d.holidays.length > 0 || namedOf(d).length > 0);
  const headingId = `${monthTileId(month.month)}-heading`;
  return (
    <PageGridTile id={monthTileId(month.month)} className={styles.monthTile} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.monthHeading}>
        <span>{formatYearMonthLabel(month.month)}</span>
        <Totals out={month.out_total} inn={month.in_total} paid={month.paid_total} unit={unit} />
      </h2>
      <div className={styles.rowFrame}>
        <div className={styles.row}>
          <div className={styles.grid}>
            <MonthGrid
              month={month.month}
              renderDay={(ymd, n, half) => {
                const day = byDate.get(ymd);
                if (!day) throw new Error(`calendar: ${month.month} has no day ${ymd}`);
                return (
                  <DayCell
                    key={ymd}
                    day={day}
                    number={n}
                    half={half}
                    today={today}
                    overdue={overdue.filter((e) => e.date === ymd)}
                    bands={bandsOf(day)}
                    named={namedOf(day).length}
                    lit={lit === ymd || (lit === today && ymd < today && overdue.some((e) => e.date === ymd))}
                    onLit={onLit}
                  />
                );
              }}
            />
          </div>
          {listed.length === 0 ? (
            <p className="muted">{t("calendar.monthEmpty")}</p>
          ) : (
            <ul className={styles.days}>
              {listed.map((d) => (
                <DayRow key={d.date} day={d} today={today} unit={unit} named={namedOf(d)} lit={!selecting && lit === d.date} onLit={onLit} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </PageGridTile>
  );
}

/**
 * The open deliveries nobody gave a day yet, above the months: on no day and in no total, listed
 * until they arrive or are closed (the server's `undated`).
 */
function UndatedTile({ events, unit }: { events: readonly CalendarEventDto[]; unit: string }) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="calendar-undated" aria-labelledby="calendar-undated-heading">
      <Tooltip content={t("calendar.undatedHint")}>
        <h2 id="calendar-undated-heading" className={styles.monthHeading}>
          <span>{t("calendar.undated")}</span>
        </h2>
      </Tooltip>
      <ul data-select-list="" className={cn(styles.events, styles.days)}>
        {events.map((e) => (
          <EventLine key={e.key} event={e} unit={unit} />
        ))}
      </ul>
    </PageGridTile>
  );
}

/** A month not asked yet: its name and its grid from the dates alone, dimmed, in the loaded row's place. */
function PendingMonthRow({ month, sentinel, deferred }: { month: string; sentinel?: (el: HTMLElement | null) => void; deferred: boolean }) {
  return (
    <PageGridTile id={monthTileId(month)} className={styles.monthTile}>
      <h2 className={styles.monthHeading}>
        <span>{formatYearMonthLabel(month)}</span>
      </h2>
      {/* A month nobody has scrolled to is not being loaded: no busy pointer for it. */}
      <Loadable loading className={styles.rowFrame} data-deferred={deferred ? "" : undefined}>
        <div className={styles.row} ref={sentinel}>
          <div className={styles.grid}>
            <MonthGrid
              month={month}
              renderDay={(ymd, n, half) => (
                <span key={ymd} className={styles.cell} data-half={half ?? undefined}>
                  <span className={styles.number}>{n}</span>
                </span>
              )}
            />
          </div>
        </div>
      </Loadable>
    </PageGridTile>
  );
}

/**
 * The calendar (`/calendar`): what is coming up, by date — payments due, card closes, the expected
 * salary, goods on their way, the person's holidays (Chile, the NYSE, the US banks) — as the server built it (`GET /api/calendar`).
 * One rendering at every width: a row per month, its grid beside its days (under them when narrow).
 * The first three months are asked at once; the rest of the horizon is a second window, asked when
 * its rows are scrolled to (or picked in the month strip) and framed from the dates until then.
 * Each window is held across a unit switch (the shown payload's unit formats its rows), dimmed
 * while loading, with no loading text.
 */
export function CalendarPage() {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const { data, loading, error } = useHeldCalendar("calendar", displayUnit, null, FIRST_MONTHS);
  const [laterWanted, setLaterWanted] = useState(false);
  const laterFrom = data == null ? null : addCalendarMonths(data.months[data.months.length - 1]!.month, 1);
  // Disabled until wanted: the placeholder month only keeps its key apart from the first window's.
  const later = useHeldCalendar("calendar.later", displayUnit, laterFrom ?? "pending", LATER_MONTHS, laterWanted && laterFrom != null);
  const [lit, setLit] = useState<string | null>(null);
  // Under `select` the lit day is the one selected, in whichever month.
  const selecting = usePointerFeedback() === "select";
  useEffect(() => {
    if (!selecting) return;
    const onSelect = (e: Event) => setLit((e as CustomEvent<{ key: string | null }>).detail.key);
    document.addEventListener(ROW_SELECT_EVENT, onSelect);
    return () => {
      document.removeEventListener(ROW_SELECT_EVENT, onSelect);
      setLit(null);
    };
  }, [selecting]);
  const observer = useRef<IntersectionObserver | null>(null);
  useEffect(() => () => observer.current?.disconnect(), []);
  const sentinel = (el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (el == null) return;
    observer.current = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setLaterWanted(true), { rootMargin: "200px" });
    observer.current.observe(el);
  };
  const unit = data?.unit ?? displayUnit;
  const laterData = laterFrom != null && later.data != null && later.data.months[0]?.month === laterFrom ? later.data : null;
  const pendingMonths = laterFrom == null || laterData != null ? [] : Array.from({ length: LATER_MONTHS }, (_, i) => addCalendarMonths(laterFrom, i));
  const outTotal = (total: number | null, of: string) => (total == null ? t("dashboard.ccUpcoming.amountMissing") : formatCurrency(total, of));
  const strip = [
    ...(data?.months ?? []).map((m) => ({ month: m.month, total: outTotal(m.out_total, unit) })),
    ...(laterData?.months ?? []).map((m) => ({ month: m.month, total: outTotal(m.out_total, laterData!.unit) })),
    ...pendingMonths.map((month) => ({ month, total: null })),
  ];
  const jump = (month: string) => {
    setLaterWanted(true);
    document.querySelector(`[data-tile="${monthTileId(month)}"]`)?.scrollIntoView({ block: "start", behavior: programmaticScrollBehavior() });
  };
  return (
    <main data-select-list="">
      <PageTitleRow title={t("calendar.title")} />
      <PageGridTile id="calendar-head">
        <Loadable loading={loading || data == null} className={styles.head}>
          <span className="muted">{t("calendar.nextSevenDays")}</span>
          {/* Blank until the payload is in (never a zero placeholder). */}
          {data != null ? <Totals out={data.next_seven_days.out_total} inn={data.next_seven_days.in_total} unit={unit} /> : null}
        </Loadable>
        {data?.uf_status === "not_synced" ? <p className="muted">{t("calendar.ufNotSynced")}</p> : null}
        {data != null && data.income_projection_errors > 0 ? (
          <p className="muted">
            <Link to="/flows/income" className="text-link">
              {t("calendar.projectionErrors")}
            </Link>
          </p>
        ) : null}
        {data != null && data.landed_without_movement > 0 ? (
          <p className="muted">
            {data.landed_without_movement === 1
              ? t("calendar.landedWithoutMovementOne")
              : t("calendar.landedWithoutMovement", { count: data.landed_without_movement })}
          </p>
        ) : null}
        <nav className={styles.strip} aria-label={t("calendar.monthsAria")}>
          {strip.map((m) => (
            <button key={m.month} type="button" className={styles.stripMonth} aria-current={data?.today.startsWith(m.month) ? "date" : undefined} onClick={() => jump(m.month)}>
              {formatYearMonthLabel(m.month)}
              <span className={cn("mono", styles.stripTotal)}>{m.total}</span>
            </button>
          ))}
        </nav>
        {data != null && data.holiday_calendars.length > 0 ? (
          <ul data-select-skip="" className={styles.legend} aria-label={t("calendar.holidayLegend")}>
            {data.holiday_calendars.map((c) => (
              <li key={c}>
                <span className={styles.legendSwatch} style={holidayLayers([c])} aria-hidden="true" />
                {t(`calendar.holidayCalendars.${c}`)}
              </li>
            ))}
          </ul>
        ) : null}
      </PageGridTile>
      {error != null ? (
        <PageGridTile id="calendar-error">
          <LoadError error={error} line={error instanceof Error ? error.message : t("calendar.loadFailed")} />
        </PageGridTile>
      ) : (
        <Loadable loading={loading || data == null} className={cn("page-grid", styles.months)}>
          {data != null && data.undated.length > 0 ? <UndatedTile events={data.undated} unit={unit} /> : null}
          {data != null && data.undated.length === 0 && data.months.every((m) => m.ranges.length === 0 && m.days.every((d) => d.events.length === 0)) ? (
            <PageGridTile id="calendar-empty">
              <p className="muted">{t("calendar.empty")}</p>
            </PageGridTile>
          ) : null}
          {(data?.months ?? []).map((m) => (
            <MonthRow key={m.month} month={m} today={data!.today} unit={unit} overdue={data!.overdue} lit={lit} onLit={setLit} />
          ))}
        </Loadable>
      )}
      {later.error != null && laterData == null ? (
        <PageGridTile id="calendar-later-error">
          <LoadError error={later.error} line={later.error instanceof Error ? later.error.message : t("calendar.loadFailed")} />
        </PageGridTile>
      ) : laterData != null ? (
        <Loadable loading={later.loading} className={cn("page-grid", styles.months)}>
          {laterData.months.map((m) => (
            <MonthRow key={m.month} month={m} today={laterData.today} unit={laterData.unit} overdue={[]} lit={lit} onLit={setLit} />
          ))}
        </Loadable>
      ) : (
        pendingMonths.map((month, i) => <PendingMonthRow key={month} month={month} sentinel={i === 0 ? sentinel : undefined} deferred={!laterWanted} />)
      )}
    </main>
  );
}
