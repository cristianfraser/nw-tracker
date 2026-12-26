import { memo, useEffect, useId, useRef, useState, type HTMLAttributes, type RefObject } from "react";
import { RowCopyLine } from "../ui/RowCopyLine";
import { FacturadoIncompleteMark } from "../credit-card/FacturadoIncompleteMark";
import { Tooltip } from "../ui/Tooltip";
import type { TFunction } from "i18next";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { formatCurrency, formatMoney } from "../../format";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { dayOfMonthLabelParts, formatYearMonthLabel } from "../../formatDateLabel";
import type {
  CcUpcomingPaymentRowDto,
  Money,
  UpcomingIncomingDto,
  UpcomingNoteDto,
  UpcomingPaymentDetailDto,
  UpcomingPaymentItemDto,
  UpcomingPaymentsDto,
} from "../../types";
import { calendarEventDetailText } from "../../calendarEventText";
import { ParcelIcon } from "../icons/ParcelIcons";
import { playUiSound } from "../../uiSounds";
import { DeliveryActionsPanel, DeliveryMoreButton } from "../deliveries/DeliveryActions";
import { deliveryHasActions, pointerHovers } from "../deliveries/deliveryShipment";
import { useCloseOnOutsidePointer } from "../deliveries/useCloseOnOutsidePointer";
import { deliveryLastEventHint, deliveryUpdatedAgo, deliveryValueSlot, deliveryValueText } from "../deliveries/deliverySlots";
import { cn } from "../../cn";
import { PageGridTile } from "../layout/PageGridTile";
import { HeadingLink } from "../ui/HeadingLink";
import { loadableClass } from "../ui/Loadable";
import type { RulerHover } from "./rulerMarks";
import { UpcomingRuler } from "./UpcomingRuler";
import { useCollapsePresence } from "../../useCollapsePresence";
import styles from "./DashboardFlowsSummary.module.css";
import { usePointerFeedback } from "../../pointerFeedback";
import { ROW_SELECT_EVENT, selectRow } from "../../listSelection";

/** What a list row takes to light up with its tick on the ruler (and light its tick when hovered). */
type RowHover = { on: boolean; handlers: Pick<HTMLAttributes<HTMLElement>, "onMouseEnter" | "onMouseLeave"> };

/**
 * An English day's ordinal («st», «nd», «rd», «th») in a box as wide as the widest of them, so the
 * right-aligned date column lines its day numbers up whatever the suffix. None in Spanish.
 */
function DaySuffix({ suffix }: { suffix: string }) {
  return suffix === "" ? null : <span className={styles.daySuffix}>{suffix}</span>;
}

/**
 * The due date and how it reads: «by» a deadline or «on» a day. The row sits under its month, so
 * only the day shows; an overdue row (counted in the current month) keeps its full date, in red.
 */
function DueCell({ item }: { item: UpcomingPaymentItemDto }) {
  const { t } = useTranslation();
  if (item.overdue) {
    const word = item.due_kind === "on" ? t("dashboard.ccUpcoming.payOnShort") : t("dashboard.ccUpcoming.payByShort");
    return (
      <Tooltip content={t("dashboard.ccUpcoming.overdueHint")}>
        <span style={{ color: "var(--negative)" }}>
          {word} <span className="mono">{item.due_iso}</span>
        </span>
      </Tooltip>
    );
  }
  const { day, suffix } = dayOfMonthLabelParts(item.due_iso);
  // A card's pay-by that no statement prints yet is derived from its close; the dates read dimmed
  // already, so it says so on hover only.
  const derived = item.card?.pay_by_source === "derived";
  const hint = derived ? `${item.due_iso} · ${t("accountDetail.creditCard.payByDerivedHint")}` : item.due_iso;
  return (
    <Tooltip content={hint}>
      <span className="muted">
        <span className={styles.dueWord}>
          {item.due_kind === "on" ? t("dashboard.ccUpcoming.payOnDay") : t("dashboard.ccUpcoming.payByDay")}
        </span>{" "}
        <span className={`mono ${styles.dueDay}`}>{day}</span>
        <DaySuffix suffix={suffix} />
      </span>
    </Tooltip>
  );
}

/**
 * A dot between the date and the amount: full on the day, fainter the day before, red once
 * a delivery is past the day it was due (`late`). A payment's hint names its last day to pay; money
 * coming in and a note's (`event`) just the day.
 */
function DueSoonDot({ dueSoon, event = false }: { dueSoon: "today" | "tomorrow" | "late"; event?: boolean }) {
  const { t } = useTranslation();
  const label =
    dueSoon === "late"
      ? t("dashboard.ccUpcoming.lateDeliveryHint")
      : event
        ? dueSoon === "today"
          ? t("dashboard.ccUpcoming.onTodayHint")
          : t("dashboard.ccUpcoming.onTomorrowHint")
        : dueSoon === "today"
          ? t("dashboard.ccUpcoming.dueTodayHint")
          : t("dashboard.ccUpcoming.dueTomorrowHint");
  const variant = dueSoon === "late" ? styles.dueSoonLate : dueSoon === "today" ? styles.dueSoonToday : null;
  return (
    <dd className={styles.dueSoonCell}>
      <Tooltip content={label} delay={0}>
        <span className={variant ? `${styles.dueSoonDot} ${variant}` : styles.dueSoonDot} role="img" aria-label={label} />
      </Tooltip>
    </dd>
  );
}

/**
 * A bill reads in the display unit (the server's `*_in_unit`, at today's mid rate); stated in another
 * currency, the tooltip adds the amount as stated.
 */
function withStatedAmount(hint: string | undefined, amount: Money, unit: string): string | undefined {
  if (amount.currency === unit) return hint;
  const native = formatMoney(amount, { precision: "full" });
  return hint ? `${hint} · ${native}` : native;
}

/** What is owed: a card's after its payments (the facturación on hover once part is paid), the mortgage's cuota (its bounds on hover), or that the loan's page still asks for data the cuota needs. */
function AmountCell({ item, unit }: { item: UpcomingPaymentItemDto; unit: string }) {
  const { t } = useTranslation();
  const card: CcUpcomingPaymentRowDto | null = item.card;
  if (item.amount == null || item.amount_in_unit == null) {
    const missing = t("dashboard.ccUpcoming.amountMissing");
    return (
      <Tooltip content={t("dashboard.ccUpcoming.amountMissingHint")}>
        {item.route_path ? (
          <Link to={item.route_path} className="text-link">
            {missing}
          </Link>
        ) : (
          <span className="muted">{missing}</span>
        )}
      </Tooltip>
    );
  }
  const shown = formatCurrency(item.amount_in_unit, unit);
  if (card?.incomplete) {
    return (
      <>
        <span className="mono">{shown}</span> <FacturadoIncompleteMark />
      </>
    );
  }
  if (card && card.amount.value !== card.billed.value) {
    const billed = formatMoney(card.billed);
    return (
      <Tooltip content={withStatedAmount(t("dashboard.ccUpcoming.partlyPaidHint", { amount: billed }), item.amount, unit)}>
        <span className="mono">{shown}</span>
      </Tooltip>
    );
  }
  const className = item.estimated ? `mono ${styles.estimate}` : "mono";
  // The mortgage shows one figure (its usual pace); the lender's minimum and maximum are only on hover.
  if (item.bounds != null) {
    const bounds = t("dashboard.ccUpcoming.mortgageBoundsHint", {
      min: formatCurrency(item.bounds.min_in_unit, unit),
      max: formatCurrency(item.bounds.max_in_unit, unit),
    });
    const hint = `${bounds} · ${t("dashboard.ccUpcoming.mortgagePaceHint")}${item.estimated ? ` · ${t("dashboard.ccUpcoming.estimatedHint")}` : ""}`;
    return (
      <Tooltip content={withStatedAmount(hint, item.amount, unit)}>
        <span className={className}>{shown}</span>
      </Tooltip>
    );
  }
  // An estimate reads in italics (no «≈»), its reason on hover.
  return (
    <Tooltip content={withStatedAmount(item.estimated ? t("dashboard.ccUpcoming.estimatedHint") : undefined, item.amount, unit)}>
      <span className={className}>{shown}</span>
    </Tooltip>
  );
}

/** An occurrence's detail as the hover reads it. */
function detailText(t: TFunction, detail: UpcomingPaymentDetailDto): string {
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
  }
}

/** The kind's word before the name, for the kinds that have one (a card and a declared payment are their name). */
function kindWord(t: TFunction, kind: UpcomingPaymentItemDto["kind"]): string | null {
  switch (kind) {
    case "mortgage":
      return t("dashboard.ccUpcoming.kindMortgage");
    case "hoa":
      return t("dashboard.ccUpcoming.kindHoaShort");
    case "contribuciones":
      return t("dashboard.ccUpcoming.kindContribuciones");
    case "card":
    case "recurring":
      return null;
  }
}

/**
 * What the payment is (the whole label links to its page when it has one): its kind and the name
 * the server sends; the occurrence's detail is on hover. A provisional card close and a declared
 * payment carry an asterisk, explained on hover too.
 */
function ItemLabel({ item }: { item: UpcomingPaymentItemDto }) {
  const { t } = useTranslation();
  const word = kindWord(t, item.kind);
  const asterisk =
    item.kind === "recurring"
      ? t("dashboard.ccUpcoming.wipHint")
      : item.card?.is_provisional_close
        ? t("accountDetail.creditCard.provisionalCloseHint")
        : null;
  // The name may end in «…» on a narrow tile, so the hover starts with it whole.
  const hint = [item.name, item.detail ? detailText(t, item.detail) : null, asterisk].filter((s) => s != null).join(" · ");
  return (
    // Inside the row's link, so no tab stop of its own.
    <Tooltip content={hint || null} focusable={false}>
      <span>
        {word ? `${word} · ` : ""}
        {item.name}
        {asterisk ? <span className="muted">*</span> : null}
      </span>
    </Tooltip>
  );
}

/**
 * Money expected in beside the month's payments (an arrival still pending, the expected salary):
 * «+» before its amount, never in the month's total. A late one keeps its full date, in red; an
 * estimated amount reads in italics.
 */
function IncomingLine({
  item,
  unit,
  rowHover,
  rowRef,
  leaving,
}: {
  item: UpcomingIncomingDto;
  unit: string;
  rowHover: RowHover;
  rowRef: RowRef;
  /** On its way out: inert while it collapses. */
  leaving: boolean;
}) {
  const { t } = useTranslation();
  const late = item.status === "late";
  const { day, suffix } = dayOfMonthLabelParts(item.date);
  const dateHint = late
    ? t("dashboard.ccUpcoming.incomingLateHint", { date: item.date })
    : t("dashboard.ccUpcoming.incomingExpectedHint", { date: item.date });
  const estimated = item.amount_certainty === "estimated";
  const label = (
    <Tooltip content={`${t(`calendar.kinds.${item.kind}`)} · ${item.name}`} focusable={false}>
      <span>
        {t(`calendar.kinds.${item.kind}`)} · {item.name}
      </span>
    </Tooltip>
  );
  return (
    <div
      ref={rowRef}
      inert={leaving}
      data-select-row=""
      data-select-key={item.key}
      className={cn(styles.paymentLine, rowHover.on && styles.rowOn)}
      data-lit={rowHover.on ? "" : undefined}
      aria-label={t("dashboard.ccUpcoming.incomingLabel")}
      {...rowHover.handlers}
    >
      <dt className="muted">
        {item.route_path ? (
          <Link to={item.route_path} className="text-link">
            {label}
          </Link>
        ) : (
          label
        )}
      </dt>
      <dd className={styles.due}>
        {late ? (
          <Tooltip content={dateHint}>
            <span style={{ color: "var(--negative)" }}>
              {t("dashboard.ccUpcoming.payOnShort")} <span className="mono">{item.date}</span>
            </span>
          </Tooltip>
        ) : (
          <Tooltip content={dateHint}>
            <span className="muted">
              <span className={styles.dueWord}>{t("dashboard.ccUpcoming.payOnDay")}</span> <span className={`mono ${styles.dueDay}`}>{day}</span>
              <DaySuffix suffix={suffix} />
            </span>
          </Tooltip>
        )}
      </dd>
      {item.status === "today" || item.status === "tomorrow" ? <DueSoonDot dueSoon={item.status} event /> : null}
      <dd className={styles.amount}>
        <Tooltip content={withStatedAmount(estimated ? t("dashboard.ccUpcoming.incomingEstimatedHint") : undefined, item.amount, unit)}>
          <span className={estimated ? `mono ${styles.estimate}` : "mono"}>+{formatCurrency(item.amount_in_unit, unit)}</span>
        </Tooltip>
      </dd>
    </div>
  );
}

/** A note's amount in the unit: the server converts every amount it states. */
function requireAmountInUnit(item: UpcomingNoteDto): number {
  if (item.amount_in_unit == null) throw new Error(`upcoming payments: note ${item.key} has an amount but none in the unit`);
  return item.amount_in_unit;
}

/**
 * A delivery nobody dated: the date slot says how long ago the carrier last said anything (amber
 * once it has gone quiet, `stale`), empty while no carrier said anything.
 */
function DeliveryUpdated({ item }: { item: UpcomingNoteDto }) {
  const { t } = useTranslation();
  const detail = item.detail?.kind === "delivery" ? item.detail : null;
  if (detail?.last_event == null) return null;
  const hint = [deliveryLastEventHint(t, detail.last_event), detail.stale ? t("calendar.delivery.staleHint") : null].filter((s) => s != null).join(" · ");
  return (
    <Tooltip content={hint}>
      <span className={detail.stale ? styles.deliveryStale : "muted"}>{deliveryUpdatedAgo(t, detail.last_event.at, new Date())}</span>
    </Tooltip>
  );
}

/**
 * A delivery's value slot: the city of the carrier's latest event, or a word for where it stands;
 * with actions, the ⋯ shares the cell (shown in the value's place on hover or focus).
 */
function DeliveryEnd({ item, open, onToggle, panelId }: { item: UpcomingNoteDto; open: boolean; onToggle: () => void; panelId: string }) {
  const { t } = useTranslation();
  if (item.detail?.kind !== "delivery") throw new Error(`upcoming payments: delivery ${item.key} has no delivery detail`);
  const slot = deliveryValueSlot(item.detail);
  const hint = item.detail.last_event ? deliveryLastEventHint(t, item.detail.last_event) : undefined;
  return (
    <span className={styles.deliveryEnd}>
      <Tooltip content={hint}>
        <span className={cn(styles.deliveryValue, "muted")}>{deliveryValueText(t, slot)}</span>
      </Tooltip>
      {deliveryHasActions(item) ? (
        <DeliveryMoreButton event={item} open={open} onToggle={onToggle} panelId={panelId} compact className={styles.deliveryMore} />
      ) : null}
    </span>
  );
}

/**
 * What else the calendar has that day (`notes`, calendar events): a card's close, with the bill so
 * far (a later close: the cuotas already scheduled in it), muted and never in the month's total; goods on their way, with a parcel. The name links like
 * a payment's; the detail is on hover.
 */
function NoteLine({
  item,
  month,
  unit,
  rowHover,
  rowRef,
  leaving,
}: {
  item: UpcomingNoteDto;
  month: string | null;
  unit: string;
  rowHover: RowHover;
  rowRef: RowRef;
  /** On its way out: inert while it collapses. */
  leaving: boolean;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const feedback = usePointerFeedback();
  const { day, suffix } = dayOfMonthLabelParts(item.date);
  const detail = item.detail ? calendarEventDetailText(t, item.detail, item.date, item.date_to) : null;
  const delivery = item.kind === "delivery";
  const actionable = delivery && deliveryHasActions(item);
  useCloseOnOutsidePointer(open, panelId, () => setOpen(false));
  const hint = [t(`calendar.kinds.${item.kind}`), item.name, detail].filter((s) => s != null).join(" · ");
  // A delivery is its parcel and the store; a close says «Close» before the card (the full kind on hover).
  const label = (
    <Tooltip content={hint} focusable={false}>
      <span className={styles.noteLabel}>
        {item.kind === "delivery" ? (
          <ParcelIcon className={styles.noteIcon} aria-label={t("calendar.kinds.delivery")} />
        ) : (
          `${t("dashboard.ccUpcoming.closeShort")} · `
        )}
        {item.name}
      </span>
    </Tooltip>
  );
  return (
    <div
      ref={rowRef}
      inert={leaving}
      data-delivery-row={actionable ? panelId : undefined}
      data-select-row=""
      data-select-key={item.key}
      data-row-click={actionable ? "" : undefined}
      className={cn(styles.paymentLine, styles.noteLine, delivery && styles.deliveryLine, actionable && styles.deliveryActionable, open && styles.deliveryOpen, rowHover.on && styles.rowOn)}
      data-lit={rowHover.on ? "" : undefined}
      // On touch, and where nothing shows on hover, a press on the row opens its actions (no ⋯ there); one on the store's link follows it.
      onClick={
        actionable
          ? (e) => {
              if ((feedback === "hover" && pointerHovers()) || (e.target as Element).closest("a")) return;
              playUiSound(open ? "collapse" : "expand", { gesture: true });
              setOpen((o) => !o);
            }
          : undefined
      }
      {...rowHover.handlers}
    >
      <dt className="muted">
        {item.route_path ? (
          <Link to={item.route_path} className="text-link">
            {label}
          </Link>
        ) : (
          label
        )}
      </dt>
      <dd className={styles.due}>
        {delivery && item.detail?.kind === "delivery" && !item.detail.dated ? (
          <DeliveryUpdated item={item} />
        ) : month == null ? null : item.status === "late" && item.date.slice(0, 7) !== month ? (
          // Late since an earlier month than the one it is listed under: its full date, so «el 28» never reads as this month's.
          <Tooltip content={t("dashboard.ccUpcoming.lateDeliveryHint")}>
            <span style={{ color: "var(--negative)" }}>
              {t("dashboard.ccUpcoming.payOnShort")} <span className="mono">{item.date}</span>
            </span>
          </Tooltip>
        ) : item.status === "late" ? (
          <Tooltip content={t("dashboard.ccUpcoming.lateDeliveryHint")}>
            <span style={{ color: "var(--negative)" }}>
              <span className={styles.dueWord}>{t("dashboard.ccUpcoming.payOnDay")}</span> <span className={`mono ${styles.dueDay}`}>{day}</span>
              <DaySuffix suffix={suffix} />
            </span>
          </Tooltip>
        ) : (
          <Tooltip content={item.date_certainty === "fixed" ? item.date : `≈ ${item.date}`}>
            <span className="muted">
              <span className={styles.dueWord}>{t("dashboard.ccUpcoming.payOnDay")}</span> <span className={`mono ${styles.dueDay}`}>{day}</span>
              <DaySuffix suffix={suffix} />
            </span>
          </Tooltip>
        )}
      </dd>
      {month != null && (item.status === "today" || item.status === "tomorrow" || (item.status === "late" && item.kind === "delivery")) ? (
        <DueSoonDot dueSoon={item.status} event />
      ) : null}
      <dd className={styles.amount}>
        {delivery ? <DeliveryEnd item={item} open={open} onToggle={() => setOpen((o) => !o)} panelId={panelId} /> : null}
        {item.amount != null ? (
          <Tooltip content={withStatedAmount(item.detail?.kind === "cuotas_only" ? t("calendar.cuotasOnlyHint") : t("calendar.closeBillSoFar"), item.amount, unit)}>
            <span className={`mono muted ${styles.estimate}`}>{formatCurrency(requireAmountInUnit(item), unit)}</span>
          </Tooltip>
        ) : null}
      </dd>
      {actionable && open ? (
        <dd className={styles.deliveryPanel} data-row-detail="">
          <RowCopyLine
            parts={[
              item.date,
              item.name,
              item.amount != null ? formatCurrency(requireAmountInUnit(item), unit) : null,
              t(`calendar.kinds.${item.kind}`),
              detail,
            ]}
          />
          <DeliveryActionsPanel event={item} id={panelId} onDone={() => setOpen(false)} />
        </dd>
      ) : null}
    </div>
  );
}

/**
 * «Upcoming» on the home dashboard: what is due, grouped by the month it is due in — the
 * cards' facturaciones, the mortgage cuota, gastos comunes, contribuciones and declared payments —
 * as the server built it (`upcoming_payments` on the page bundle). A card per month, its name over
 * its payments, with the date and amount on the right. The months the server
 * lists under the ruler show (`timeline.list_months`: every month the ruler reaches, at least two),
 * in a list box of fixed height (`.upcoming`) so the panel does not grow when the data lands; busier
 * months scroll inside it; the title links to the calendar, which shows every month. Each month also lists the
 * money expected in (`incoming`: pending arrivals, the expected salary) with a «+», outside its total. Every amount reads in the payload's own `unit` (the
 * server's `*_in_unit`); a bill stated in another currency shows that amount on hover. The
 * panel is always there: dimmed and empty before the server has answered (no bundle yet), an empty state when nothing is due, the bundle's error when it failed with nothing to show.
 * `data` is the bundle's block as the page shows it (held across a unit switch or a remount, dimmed,
 * in its own unit);
 *
 * Memoized (it follows the display preferences itself): the page's other queries do not re-render it.
 */
export const UpcomingPaymentsPanel = memo(function UpcomingPaymentsPanel({
  data: shown,
  loading: shownLoading,
  error,
}: {
  data: UpcomingPaymentsDto | null;
  loading: boolean;
  /** The bundle's load error (only when it has nothing to show). */
  error: unknown;
}) {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const data = shown;
  const unit = data?.unit ?? displayUnit;
  const loading = shownLoading;
  if (error != null) {
    return (
      <PageGridTile id="cc-upcoming" className={styles.upcomingTile}>
        <h2>
          <HeadingLink to="/calendar">{t("dashboard.ccUpcoming.title")}</HeadingLink>
        </h2>
        <p className="error">{error instanceof Error ? error.message : t("common.loadFailed")}</p>
      </PageGridTile>
    );
  }
  const allMonths = data?.months ?? [];
  return (
    <UpcomingTile data={data} allMonths={allMonths} unit={unit} loading={loading} />
  );
});

/** Under `select` the ruler's enter and leave say nothing. */
const ignoreHover = () => {};

/** Brings `row` into the list box, scrolling the box only, never the page. */
function scrollRowIntoBox(list: HTMLElement, row: HTMLElement): void {
  const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight;
}

/** How long the pointer rests on a ruler tick before the list first scrolls to its rows. */
const RULER_SCROLL_DELAY_MS = 500;

/** The tile's body once there is no error: the ruler over the month lists, sharing one hover. */
function UpcomingTile({
  data,
  allMonths,
  unit,
  loading,
}: {
  data: UpcomingPaymentsDto | null;
  allMonths: UpcomingPaymentsDto["months"];
  unit: string;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<RulerHover>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Under `select` nothing follows the pointer: the ruler's lit marks are the selection's (a row
  // pressed, or a mark, which selects its row), and `hover` holds that.
  const selecting = usePointerFeedback() === "select";
  useEffect(() => {
    if (!selecting) return;
    const onSelect = (e: Event) => {
      // This list's rows, or the tile's own clear.
      if (!(e.target instanceof Element) || !e.target.closest('[data-tile="cc-upcoming"]')) return;
      const key = (e as CustomEvent<{ key: string | null }>).detail.key;
      setHover(key == null ? null : { keys: [key], fromList: true });
    };
    document.addEventListener(ROW_SELECT_EVENT, onSelect);
    return () => {
      document.removeEventListener(ROW_SELECT_EVENT, onSelect);
      setHover(null);
    };
  }, [selecting]);
  const pickMark = (keys: readonly string[]) => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-select-key="${CSS.escape(keys[0] ?? "")}"]`);
    if (list == null || row == null) return;
    selectRow(row);
    scrollRowIntoBox(list, row);
  };
  // Whether the pointer has rested on a tick since it entered the ruler: until then a tick scrolls
  // the list only after RULER_SCROLL_DELAY_MS on it, so a pointer crossing the ruler moves nothing.
  const rulerWarmRef = useRef(false);
  // A tick lights rows the list box may have scrolled away: bring the first into the box (the box
  // only, never the page). A row hovered in the list is not moved, even when only part of it shows.
  useEffect(() => {
    if (hover == null || hover.fromList) return;
    const reveal = () => {
      const list = listRef.current;
      const row = list?.querySelector<HTMLElement>(`.${styles.rowOn}`);
      if (list == null || row == null) return;
      scrollRowIntoBox(list, row);
    };
    if (rulerWarmRef.current) {
      reveal();
      return;
    }
    const timer = window.setTimeout(() => {
      rulerWarmRef.current = true;
      reveal();
    }, RULER_SCROLL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [hover]);
  // The months the server lists under the ruler (every one it reaches): each tick names a listed row.
  const shownMonths = data == null ? [] : allMonths.slice(0, data.timeline.list_months);
  // A list row's name by its key, for a tick's label: every month's, since the grid's extra days may
  // reach one past the lists.
  const rowNames = new Map<string, string>();
  for (const m of allMonths) {
    for (const i of m.items) rowNames.set(i.key, i.name);
    for (const i of m.incoming) rowNames.set(i.key, i.name);
    for (const i of m.notes) rowNames.set(i.key, i.name);
  }
  const rowName = (key: string): string => {
    const name = rowNames.get(key);
    if (name == null) throw new Error(`upcoming payments: ruler row ${key} is not in the lists`);
    return name;
  };
  const hoverOf = (key: string): RowHover => ({
    on: !selecting && (hover?.keys.includes(key) ?? false),
    handlers: selecting ? {} : { onMouseEnter: () => setHover({ keys: [key], fromList: true }), onMouseLeave: () => setHover(null) },
  });
  return (
    <PageGridTile id="cc-upcoming" data-select-list="" className={cn(styles.upcomingTile, data != null && allMonths.length === 0 && data.undated.length === 0 && styles.upcomingTileEmpty)}>
      <h2>
        <HeadingLink to="/calendar">{t("dashboard.ccUpcoming.title")}</HeadingLink>
      </h2>
      <div
        className={loadableClass(loading || data == null, styles.upcomingRuler)}
        onMouseLeave={() => {
          rulerWarmRef.current = false;
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) rulerWarmRef.current = false;
        }}
      >
        <UpcomingRuler timeline={data?.timeline ?? null} unit={unit} rowName={rowName} hover={hover} onHover={selecting ? ignoreHover : setHover} onPick={selecting ? pickMark : undefined} />
      </div>
      {data != null && allMonths.length === 0 && data.undated.length === 0 ? <p className="muted">{t("dashboard.ccUpcoming.empty")}</p> : null}
      {data?.uf_status === "not_synced" ? <p className="muted">{t("calendar.ufNotSynced")}</p> : null}
      <UpcomingMonthCards
        listRef={listRef}
        undated={data?.undated ?? []}
        months={shownMonths}
        unit={unit}
        loading={loading || data == null}
        hoverOf={hoverOf}
      />
    </PageGridTile>
  );
}

/** A month card's rows as the server orders them, each with its own item. */
type UpcomingRow =
  | { kind: "incoming"; item: UpcomingIncomingDto }
  | { kind: "note"; item: UpcomingNoteDto }
  | { kind: "payment"; item: UpcomingPaymentItemDto };

/** A card of the list: the undated deliveries, or one pay month. */
type UpcomingCard = { kind: "undated"; items: readonly UpcomingNoteDto[] } | { kind: "month"; month: UpcomingPaymentsDto["months"][number] };

const UNDATED_CARD_KEY = "undated";

const upcomingCardKey = (card: UpcomingCard): string => (card.kind === "undated" ? UNDATED_CARD_KEY : card.month.pay_month);
const upcomingRowKey = (row: UpcomingRow): string => row.item.key;

function monthRows(month: UpcomingPaymentsDto["months"][number]): UpcomingRow[] {
  return month.order.map((row): UpcomingRow => {
    if (row.kind === "incoming") {
      const item = month.incoming.find((i) => i.key === row.key);
      if (!item) throw new Error(`upcoming payments: incoming row ${row.key} not in its month`);
      return { kind: "incoming", item };
    }
    if (row.kind === "note") {
      const item = month.notes.find((i) => i.key === row.key);
      if (!item) throw new Error(`upcoming payments: note row ${row.key} not in its month`);
      return { kind: "note", item };
    }
    const item = month.items.find((i) => i.key === row.key);
    if (!item) throw new Error(`upcoming payments: payment row ${row.key} not in its month`);
    return { kind: "payment", item };
  });
}

/** A row's ref for its collapse (`useCollapsePresence`'s `refFor`). */
type RowRef = (el: HTMLElement | null) => void;

/**
 * A card per pay month: its name and total, its payments below with the date and amount on the right;
 * above them the deliveries nobody dated yet («No date yet»: no day, no total, listed until closed).
 * A row or month that goes collapses its height before it unmounts, one that comes grows in
 * (`useCollapsePresence`), only while live data is shown: never on the first draw or across a
 * loading or held payload.
 */
function UpcomingMonthCards({
  listRef,
  undated,
  months,
  unit,
  loading,
  hoverOf,
}: {
  /** The list box, scrolled by `UpcomingTile` to a row its ruler lights. */
  listRef: RefObject<HTMLDivElement | null>;
  /** The server's `undated`: open deliveries with no day yet. */
  undated: readonly UpcomingNoteDto[];
  months: readonly UpcomingPaymentsDto["months"][number][];
  unit: string;
  loading: boolean;
  /** What a row takes to light up with its tick (`UpcomingTile`'s shared hover). */
  hoverOf: (key: string) => RowHover;
}) {
  const cards: UpcomingCard[] = [
    ...(undated.length > 0 ? [{ kind: "undated" as const, items: undated }] : []),
    ...months.map((month) => ({ kind: "month" as const, month })),
  ];
  const { entries, refFor } = useCollapsePresence(cards, upcomingCardKey, !loading);
  return (
    <div ref={listRef} className={loadableClass(loading, "cards cards--list", styles.upcoming)}>
      {entries.map(({ key, item: card, state }) => (
        <UpcomingMonthCard
          key={key}
          card={card}
          unit={unit}
          animate={!loading && state !== "leaving"}
          cardRef={refFor(key)}
          leaving={state === "leaving"}
          hoverOf={hoverOf}
        />
      ))}
    </div>
  );
}

/** One card of the list, its rows coming and going like the cards do. */
function UpcomingMonthCard({
  card,
  unit,
  animate,
  cardRef,
  leaving,
  hoverOf,
}: {
  card: UpcomingCard;
  unit: string;
  /** Whether its rows animate (live data, and the card itself not leaving). */
  animate: boolean;
  /** The card's ref for its own collapse. */
  cardRef: RowRef;
  /** On its way out: inert while it collapses. */
  leaving: boolean;
  hoverOf: (key: string) => RowHover;
}) {
  const { t } = useTranslation();
  const rows: UpcomingRow[] = card.kind === "undated" ? card.items.map((item) => ({ kind: "note", item })) : monthRows(card.month);
  const { entries, refFor } = useCollapsePresence(rows, upcomingRowKey, animate);
  const lines = entries.map(({ key, item: row, state }) => {
    const rowRef = refFor(key);
    const rowLeaving = state === "leaving";
    if (row.kind === "incoming") return <IncomingLine key={key} item={row.item} unit={unit} rowHover={hoverOf(key)} rowRef={rowRef} leaving={rowLeaving} />;
    if (row.kind === "note") {
      return (
        <NoteLine
          key={key}
          item={row.item}
          month={card.kind === "month" ? card.month.pay_month : null}
          unit={unit}
          rowHover={hoverOf(key)}
          rowRef={rowRef}
          leaving={rowLeaving}
        />
      );
    }
    return <PaymentLine key={key} item={row.item} unit={unit} rowHover={hoverOf(key)} rowRef={rowRef} leaving={rowLeaving} />;
  });
  return (
    <div ref={cardRef} inert={leaving} className={`card ${styles.period}`}>
      <div className={styles.monthHeading}>
        {card.kind === "undated" ? (
          <span>{t("dashboard.ccUpcoming.undated")}</span>
        ) : (
          <span>{formatYearMonthLabel(card.month.pay_month)}</span>
        )}
      </div>
      <dl className={styles.lines}>{lines}</dl>
    </div>
  );
}

/** A payment due: what it is (linked to its page), when, the due-soon dot and the amount owed. */
function PaymentLine({
  item,
  unit,
  rowHover,
  rowRef,
  leaving,
}: {
  item: UpcomingPaymentItemDto;
  unit: string;
  rowHover: RowHover;
  rowRef: RowRef;
  leaving: boolean;
}) {
  return (
    <div ref={rowRef} inert={leaving} data-select-row="" data-select-key={item.key} className={cn(styles.paymentLine, rowHover.on && styles.rowOn)} data-lit={rowHover.on ? "" : undefined} {...rowHover.handlers}>
      <dt className="muted">
        {item.route_path ? (
          <Link to={item.route_path} className="text-link">
            <ItemLabel item={item} />
          </Link>
        ) : (
          <ItemLabel item={item} />
        )}
      </dt>
      <dd className={styles.due}>
        <DueCell item={item} />
      </dd>
      {item.due_soon ? <DueSoonDot dueSoon={item.due_soon} /> : null}
      <dd className={styles.amount}>
        <AmountCell item={item} unit={unit} />
      </dd>
    </div>
  );
}
