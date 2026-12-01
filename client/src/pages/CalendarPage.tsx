import type { TFunction } from "i18next";
import { Link } from "react-router-dom";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { cn } from "../cn";
import { PageGridTile } from "../components/layout/PageGridTile";
import { Loadable } from "../components/ui/Loadable";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { formatCurrency, formatMoney } from "../format";
import { formatDayMonthShortLabel, formatWeekdayInitial, formatYearMonthLabel } from "../formatDateLabel";
import { useTranslation } from "../i18n";
import { useHeldCalendar } from "../queries/hooks";
import type { CalendarDayDto, CalendarDto, CalendarEventDetail, CalendarEventDto } from "../types";
import styles from "./CalendarPage.module.css";

/** The «Próximos pagos» horizon: the current month and the five after it. */
const CALENDAR_MONTHS = 6;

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
 * The amount in its own currency, «+» on money in; an estimated amount reads «≈», an expected one in
 * italics; in another display unit the hover adds the unit's figure. A card close's amount is the
 * bill so far, said on hover.
 */
function EventAmount({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  if (event.amount == null) return null;
  const hints: string[] = [];
  if (event.kind === "card_close") hints.push(t("calendar.closeBillSoFar"));
  if (event.amount_certainty === "estimated") hints.push(t("calendar.estimatedHint"));
  if (event.amount_certainty === "expected") hints.push(t("calendar.expectedHint"));
  if (event.amount.currency !== unit && event.amount_in_unit != null) hints.push(`≈ ${formatCurrency(event.amount_in_unit, unit)}`);
  const sign = event.direction === "in" ? "+" : "";
  const approx = event.amount_certainty === "estimated" ? "≈ " : "";
  return (
    <span
      className={cn("mono", event.amount_certainty === "expected" && styles.expected, event.kind === "card_close" && "muted")}
      title={hints.join(" · ") || undefined}
    >
      {approx}
      {sign}
      {formatMoney(event.amount)}
    </span>
  );
}

/** One event: its kind, its name (linked to its page), its detail, and its amount on the right. */
function EventLine({ event, unit }: { event: CalendarEventDto; unit: string }) {
  const { t } = useTranslation();
  const pastDue = event.status === "overdue" || event.status === "late";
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
      className={cn(styles.event, pastDue && styles.pastDue, unconfirmed && styles.unconfirmed)}
      title={unconfirmed ? `${dateHint} · ${t("calendar.delivery.unconfirmedHint")}` : dateHint}
    >
      <span className={cn(styles.kind, styles[`kind_${event.direction}`])}>{t(`calendar.kinds.${event.kind}`)}</span>
      <span className={styles.name}>
        {name}
        {detail ? <span className="muted"> · {detail}</span> : null}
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

/** A day: its number and weekday initial («today» / «tomorrow» beside it), its holiday, its events. */
function DayRow({ day, today, unit }: { day: CalendarDayDto; today: string; unit: string }) {
  const { t } = useTranslation();
  const when = day.date === today ? t("calendar.today") : day.date === addDaysIso(today, 1) ? t("calendar.tomorrow") : null;
  return (
    <li className={cn(styles.day, !day.bank_day && styles.offDay, day.date === today && styles.today)}>
      <div className={styles.date} title={day.date}>
        <span className={cn("mono", styles.dayNumber)}>{day.date.slice(8, 10)}</span>
        <span className={styles.weekday}>{formatWeekdayInitial(day.date)}</span>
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

/** A month's «to pay» and «arriving» totals, in the payload's unit. */
function Totals({ out, inn, unit }: { out: number; inn: number; unit: string }) {
  const { t } = useTranslation();
  return (
    <span className={styles.totals}>
      <span>
        <span className="muted">{t("calendar.toPay")}</span> <span className="mono">{formatCurrency(out, unit)}</span>
      </span>
      {inn !== 0 ? (
        <span>
          <span className="muted">{t("calendar.arriving")}</span> <span className="mono">+{formatCurrency(inn, unit)}</span>
        </span>
      ) : null}
    </span>
  );
}

/** The agenda: a heading per month with its totals, then the days with an event or a holiday. */
function Agenda({ data }: { data: CalendarDto }) {
  const { t } = useTranslation();
  const listed = data.months.map((m) => ({ ...m, days: m.days.filter((d) => d.events.length > 0 || d.holiday != null) }));
  const anyEvent = data.months.some((m) => m.days.some((d) => d.events.length > 0));
  return (
    <>
      {!anyEvent ? <p className="muted">{t("calendar.empty")}</p> : null}
      {listed.map((m) => (
        <section key={m.month} className={styles.month} aria-labelledby={`calendar-month-${m.month}`}>
          <h3 id={`calendar-month-${m.month}`} className={styles.monthHeading}>
            <span>{formatYearMonthLabel(m.month)}</span>
            <Totals out={m.out_total} inn={m.in_total} unit={data.unit} />
          </h3>
          <ul className={styles.days}>
            {m.days.map((d) => (
              <DayRow key={d.date} day={d} today={data.today} unit={data.unit} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/**
 * The calendar (`/calendar`): what is coming up, by date — payments due, card closes, the expected
 * salary, goods on their way, Chile's bank holidays — as the server built it (`GET /api/calendar`). One rendering at
 * every width: an agenda by day under month headings. The query is held across a unit switch (the
 * shown payload's unit formats it), dimmed while loading, with no loading text.
 */
export function CalendarPage() {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const { data, loading, error } = useHeldCalendar("calendar", displayUnit, CALENDAR_MONTHS);
  const unit = data?.unit ?? displayUnit;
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
      </PageGridTile>
      <PageGridTile id="calendar-agenda">
        {error != null ? (
          <p className="error">{error instanceof Error ? error.message : t("calendar.loadFailed")}</p>
        ) : (
          <Loadable loading={loading || data == null} className={styles.agenda}>
            {data != null ? <Agenda data={data} /> : null}
          </Loadable>
        )}
      </PageGridTile>
    </main>
  );
}
