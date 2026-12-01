import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { TFunction } from "i18next";
import { Link } from "react-router-dom";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { addCalendarMonths } from "nw-tracker-contracts/formats/months";
import { cn } from "../cn";
import { PackageIcon } from "../components/icons/PackageIcon";
import { incomeKindColor } from "../components/income/incomeColors";
import { PageGridTile } from "../components/layout/PageGridTile";
import { Loadable } from "../components/ui/Loadable";
import { MonthGrid, type MonthGridHalf } from "../components/ui/MonthGrid";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { formatCurrency, formatMoney } from "../format";
import { formatDayMonthShortLabel, formatWeekdayShort, formatYearMonthLabel } from "../formatDateLabel";
import { useTranslation } from "../i18n";
import { useHeldCalendar } from "../queries/hooks";
import type { CalendarDayDto, CalendarEventDetail, CalendarEventDto, CalendarMonthDto } from "../types";
import styles from "./CalendarPage.module.css";

/** The months asked at once: the current one and the two after it. */
const FIRST_MONTHS = 3;
/** The rest of the «Próximos pagos» horizon, asked when its rows are scrolled to. */
const LATER_MONTHS = 3;
/** Marks a day's cell shows; the rest read «+n». */
const CELL_MARKS = 4;

/**
 * An event's mark, the same on its day's cell and on its line: a dot in its item's colour (the
 * server's `color_rgb`; a salary the income kind's), a ring for a card close, a diamond for money in
 * (hollow for a pay day with no amount), a red ring around a payment past its date, a tick for a
 * payment made, a parcel for goods on their way.
 */
function EventMark({ event }: { event: CalendarEventDto }) {
  if (event.kind === "delivery") {
    return <PackageIcon size={11} className={cn(styles.mark, styles.markDelivery)} />;
  }
  if (event.status === "paid") {
    return (
      <i className={cn(styles.mark, styles.markPaid)} aria-hidden="true">
        ✓
      </i>
    );
  }
  const shape =
    event.kind === "card_close" ? styles.markClose : event.direction === "in" ? (event.amount == null ? styles.markInHollow : styles.markIn) : null;
  const pastDue = event.status === "overdue" || event.status === "late";
  // No colour from the server: a salary reads in the income page's salary colour, money in white, the rest neutral.
  const color =
    event.color_rgb != null
      ? `rgb(${event.color_rgb})`
      : event.kind === "salary"
        ? incomeKindColor("salary")
        : event.direction === "in"
          ? "var(--text)"
          : "var(--muted)";
  const style = { "--mark": color } as CSSProperties;
  return <i className={cn(styles.mark, shape, pastDue && styles.markPastDue)} style={style} aria-hidden="true" />;
}

/** An event's detail as its line reads it (the facturación month, the cuota, the declared text, a partial salary). */
function detailText(t: TFunction, detail: CalendarEventDetail, date: string): string | null {
  switch (detail.kind) {
    case "billing_month":
      return t("dashboard.ccUpcoming.billingMonthHint", { month: formatYearMonthLabel(detail.month) });
    case "bill_month":
      return formatYearMonthLabel(detail.month);
    case "cuota":
      return detail.count == null
        ? t("dashboard.ccUpcoming.cuota", { n: detail.n })
        : t("dashboard.ccUpcoming.cuotaOf", { n: detail.n, count: detail.count });
    case "text":
      return detail.text;
    case "pay_day":
      return t("calendar.payDay");
    case "cuotas_only":
      return t("calendar.cuotasOnly", { month: formatYearMonthLabel(detail.month) });
    case "salary":
      return detail.days_paid != null && detail.days_paid < 30 ? t("calendar.salaryPartial", { days: detail.days_paid }) : null;
    case "arrival":
      return t("calendar.arrivalFrom", { label: detail.from_label });
    case "delivery":
      // What is in it, then a range's last day, the day it moved from and where it stands.
      return [
        detail.label,
        detail.date_to !== date ? t("calendar.delivery.until", { date: formatDayMonthShortLabel(detail.date_to) }) : null,
        detail.previous_date ? t("calendar.delivery.was", { date: formatDayMonthShortLabel(detail.previous_date) }) : null,
        detail.status === "in_transit" ? t("calendar.delivery.inTransit") : detail.status === "unconfirmed" ? t("calendar.delivery.unconfirmed") : null,
      ]
        .filter((x): x is string => x != null)
        .join(" · ");
  }
}

/**
 * The amount in its own currency, «+» on money in; an estimated or expected amount reads in
 * italics (the dashboard's convention), its reason on hover; in another display unit the hover adds
 * the unit's figure. A card close's amount is the bill so far, said on hover.
 */
function EventAmount({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  if (event.amount == null) return null;
  const hints: string[] = [];
  if (event.kind === "card_close") hints.push(t("calendar.closeBillSoFar"));
  if (event.detail?.kind === "cuotas_only") hints.push(t("calendar.cuotasOnlyHint"));
  if (event.amount_certainty === "estimated") hints.push(t("calendar.estimatedHint"));
  if (event.amount_certainty === "expected") hints.push(t("calendar.expectedHint"));
  if (event.amount.currency !== unit && event.amount_in_unit != null) hints.push(`≈ ${formatCurrency(event.amount_in_unit, unit)}`);
  const sign = event.direction === "in" ? "+" : "";
  const unsure = event.amount_certainty === "estimated" || event.amount_certainty === "expected";
  return (
    <span
      className={cn("mono", unsure && styles.estimate, event.kind === "card_close" && "muted")}
      title={hints.join(" · ") || undefined}
    >
      {sign}
      {formatMoney(event.amount)}
    </span>
  );
}

/** One event: its kind, its name (linked to its page), its detail, and its amount on the right. */
function EventLine({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  const pastDue = event.status === "overdue" || event.status === "late";
  const paid = event.status === "paid";
  // A delivery past its date with no delivered signal reads muted (it leaves the calendar a week later).
  const unconfirmed = event.detail?.kind === "delivery" && event.detail.status === "unconfirmed";
  const detail = event.detail ? detailText(t, event.detail, event.date) : null;
  const dateHint = event.date_certainty === "estimated" ? `≈ ${event.date}` : event.date;
  const name = event.route_path ? (
    <Link to={event.route_path} className="text-link">
      {event.name}
    </Link>
  ) : (
    event.name
  );
  return (
    <li
      className={cn(styles.event, pastDue && styles.pastDue, unconfirmed && styles.unconfirmed, paid && styles.paid)}
      title={unconfirmed ? `${dateHint} · ${t("calendar.delivery.unconfirmedHint")}` : dateHint}
    >
      <span className={cn(styles.kind, styles[`kind_${event.direction}`])}>
        <EventMark event={event} />
        {t(`calendar.kinds.${event.kind}`)}
      </span>
      <span className={styles.name}>
        {name}
        {detail ? <span className="muted"> · {detail}</span> : null}
        {paid ? <span className="muted"> · {t("calendar.paid")}</span> : null}
        {pastDue ? (
          <span className={styles.status}>
            {" "}
            · {t(event.status === "late" ? "calendar.late" : "calendar.overdue")} <span className="mono">{event.date}</span>
          </span>
        ) : null}
      </span>
      <span className={styles.amount}>
        <EventAmount event={event} unit={unit} />
      </span>
    </li>
  );
}

const dayRowId = (date: string) => `calendar-day-${date}`;
const monthTileId = (month: string) => `calendar-month-${month}`;

/** A day: its number and short weekday («today» / «tomorrow» under them), its holiday, its events. */
function DayRow({
  day,
  today,
  unit,
  lit,
  onLit,
}: {
  day: CalendarDayDto;
  today: string;
  unit: string;
  lit: boolean;
  onLit: (date: string | null) => void;
}) {
  const { t } = useTranslation();
  const when = day.date === today ? t("calendar.today") : day.date === addDaysIso(today, 1) ? t("calendar.tomorrow") : null;
  return (
    <li
      id={dayRowId(day.date)}
      className={cn(styles.day, !day.bank_day && styles.offDay, day.date === today && styles.today, lit && styles.dayLit)}
      onMouseEnter={() => onLit(day.date)}
      onMouseLeave={() => onLit(null)}
    >
      <div className={styles.date} title={day.date}>
        <span className={cn("mono", styles.dayNumber)}>{day.date.slice(8, 10)}</span>
        <span className={styles.weekday}>{formatWeekdayShort(day.date)}</span>
        {when ? <span className={styles.when}>{when}</span> : null}
      </div>
      <ul className={styles.events}>
        {day.holiday ? (
          <li className={cn(styles.event, styles.holiday)}>
            <span className={styles.kind}>{t("calendar.kinds.holiday")}</span>
            <span className={styles.name}>{t(`calendar.holidays.${day.holiday.key}`)}</span>
          </li>
        ) : null}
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
 * into view; hovering or focusing it lights them, and the reverse. A past day shows what was paid
 * on it, ticked. An overdue payment is on today (the server's rule) and also marks the day it was due.
 */
function DayCell({
  day,
  number,
  half,
  today,
  overdue,
  lit,
  onLit,
}: {
  day: CalendarDayDto;
  number: number;
  half: MonthGridHalf | null;
  today: string;
  /** Payments past their date that were due this day. */
  overdue: readonly CalendarEventDto[];
  lit: boolean;
  onLit: (date: string | null) => void;
}) {
  const { t } = useTranslation();
  // A past day: what was paid on it, and a payment due then and still unpaid.
  const marks = day.date < today ? [...overdue, ...day.events] : day.events;
  const className = cn(
    styles.cell,
    !day.bank_day && styles.cellOff,
    day.holiday != null && styles.cellHoliday,
    day.date < today && styles.cellPast,
    day.date === today && styles.cellToday,
    lit && styles.cellLit
  );
  const content = (
    <>
      <span className={styles.number}>{number}</span>
      {marks.length > 0 ? (
        <span className={styles.marks}>
          {marks.slice(0, CELL_MARKS).map((e) => (
            <EventMark key={e.key} event={e} />
          ))}
          {marks.length > CELL_MARKS ? <span className={styles.more}>+{marks.length - CELL_MARKS}</span> : null}
        </span>
      ) : null}
    </>
  );
  const title = day.holiday ? `${day.date} · ${t(`calendar.holidays.${day.holiday.key}`)}` : day.date;
  const listed = day.events.length > 0 || day.holiday != null;
  // A past day's overdue payment is listed on today: a cell with nothing else points there.
  const target = listed ? day.date : overdue.length > 0 ? today : null;
  if (target == null) {
    return (
      <span className={className} data-half={half ?? undefined} title={title}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={className}
      data-half={half ?? undefined}
      title={title}
      aria-label={marks.length === 1 ? t("calendar.dayEventsOne", { date: day.date }) : t("calendar.dayEvents", { date: day.date, count: marks.length })}
      onMouseEnter={() => onLit(target)}
      onMouseLeave={() => onLit(null)}
      onFocus={() => onLit(target)}
      onBlur={() => onLit(null)}
      onClick={() => document.getElementById(dayRowId(target))?.scrollIntoView({ block: "nearest", behavior: "smooth" })}
    >
      {content}
    </button>
  );
}

/** A month's «to pay», «paid» (the month in progress) and «arriving» totals, in the payload's unit. */
function Totals({ out, inn, paid = 0, unit }: { out: number; inn: number; paid?: number; unit: string }) {
  const { t } = useTranslation();
  return (
    <span className={styles.totals}>
      <span>
        <span className="muted">{t("calendar.toPay")}</span> <span className="mono">{formatCurrency(out, unit)}</span>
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
  const byDate = new Map(month.days.map((d) => [d.date, d]));
  const listed = month.days.filter((d) => d.events.length > 0 || d.holiday != null);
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
                <DayRow key={d.date} day={d} today={today} unit={unit} lit={lit === d.date} onLit={onLit} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </PageGridTile>
  );
}

/** A month not asked yet: its name and its grid from the dates alone, dimmed, in the loaded row's place. */
function PendingMonthRow({ month, sentinel }: { month: string; sentinel?: (el: HTMLElement | null) => void }) {
  return (
    <PageGridTile id={monthTileId(month)} className={styles.monthTile}>
      <h2 className={styles.monthHeading}>
        <span>{formatYearMonthLabel(month)}</span>
      </h2>
      <Loadable loading className={styles.rowFrame}>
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
 * salary, goods on their way, Chile's bank holidays — as the server built it (`GET /api/calendar`).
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
  const strip = [
    ...(data?.months ?? []).map((m) => ({ month: m.month, total: formatCurrency(m.out_total, unit) })),
    ...(laterData?.months ?? []).map((m) => ({ month: m.month, total: formatCurrency(m.out_total, laterData!.unit) })),
    ...pendingMonths.map((month) => ({ month, total: null })),
  ];
  const jump = (month: string) => {
    setLaterWanted(true);
    document.querySelector(`[data-tile="${monthTileId(month)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  return (
    <main>
      <PageGridTile id="calendar-head">
        <h1>{t("calendar.title")}</h1>
        <Loadable loading={loading || data == null} className={styles.head}>
          <span className="muted">{t("calendar.nextSevenDays")}</span>
          {/* Blank until the payload is in (never a zero placeholder). */}
          {data != null ? <Totals out={data.next_seven_days.out_total} inn={data.next_seven_days.in_total} unit={unit} /> : null}
        </Loadable>
        {data != null && data.income_projection_errors > 0 ? (
          <p className="muted">
            <Link to="/flows/income" className="text-link">
              {t("calendar.projectionErrors")}
            </Link>
          </p>
        ) : null}
        <nav className={styles.strip} aria-label={t("calendar.monthsAria")}>
          {strip.map((m) => (
            <button key={m.month} type="button" className={styles.stripMonth} onClick={() => jump(m.month)}>
              {formatYearMonthLabel(m.month)}
              <span className={cn("mono", styles.stripTotal)}>{m.total}</span>
            </button>
          ))}
        </nav>
      </PageGridTile>
      {error != null ? (
        <PageGridTile id="calendar-error">
          <p className="error">{error instanceof Error ? error.message : t("calendar.loadFailed")}</p>
        </PageGridTile>
      ) : (
        <Loadable loading={loading || data == null} className={cn("page-grid", styles.months)}>
          {data != null && data.months.every((m) => m.days.every((d) => d.events.length === 0)) ? (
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
          <p className="error">{later.error instanceof Error ? later.error.message : t("calendar.loadFailed")}</p>
        </PageGridTile>
      ) : laterData != null ? (
        <Loadable loading={later.loading} className={cn("page-grid", styles.months)}>
          {laterData.months.map((m) => (
            <MonthRow key={m.month} month={m} today={laterData.today} unit={laterData.unit} overdue={[]} lit={lit} onLit={setLit} />
          ))}
        </Loadable>
      ) : (
        pendingMonths.map((month, i) => <PendingMonthRow key={month} month={month} sentinel={i === 0 ? sentinel : undefined} />)
      )}
    </main>
  );
}
