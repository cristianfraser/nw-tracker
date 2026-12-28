/**
 * The calendar's events (docs/calendar-plan.md §2.2): the only place an event is made. It adapts
 * what other modules already built and never recomputes:
 *
 * - payments: «Upcoming»'s own items (`collectUpcomingPaymentItems`), so the tile and the
 *   calendar cannot disagree; the automatic declared payments as informational charges;
 * - card closes: each active card's open facturación row from the cached billing detail (its close
 *   and the bill so far), then the close of every later month through the window
 *   (`closeDateForBillingMonth`), certainty by where the close comes from, with the cuotas already
 *   scheduled to bill in it as what it holds so far (`scheduledLaterCuotas`, the figure
 *   `laterCuotaEvents` puts on its pay-by);
 * - later cuotas (`laterCuotaEvents`): for each facturación after a card's open one, the cuotas
 *   already scheduled to bill in it («Cuotas por facturación», the rows the card group's lanes
 *   read), on its pay-by, as an estimate — never on the closed or the open facturación, whose
 *   amounts already hold their cuotas;
 * - salary: the month in progress from the flows overview's cached income projection (never a
 *   second simulation), later months as the pay day alone from the declared regimes;
 * - payments made (`paidEvents`, the month in progress): each card's dated payments (the payment
 *   evidence «Upcoming» subtracts), each loan's ledger rows, each place's gastos comunes and
 *   contribuciones bill on the day of the purchase that backs it, each declared payment on the day
 *   of the line that paid it — so a payment stays on the calendar after it leaves «Upcoming»;
 * - arrivals: `pendingArrivalEvents`, from `listPendingArrivals` (`pendingArrivals.ts`);
 * - deliveries: `deliveryEvents`, from `listOpenShipments` (`shipments.ts`): never money;
 * - promotions (`promotionEvents`, `card_promotions`): a bank's «cuotas sin interés en todo» range,
 *   never money, kept in the month in progress once ended;
 * - what happened (docs/calendar-plan.md §2.8, status `done`, the month in progress through today):
 *   each delivered shipment on the day it arrived (`deliveredEvents`), each card close
 *   (`closedFacturacionEvents`), each salary on the day its net landed (`receivedSalaryEvents`), each
 *   arrival on the day its movement landed (`landedArrivalEvents`). Each is its own builder, called
 *   only here: the forward builders «Upcoming» reads keep their output.
 *
 * Amounts stay in their own currency; `calendarPayload.ts` converts them into the display unit.
 */
import { minorAmountSql } from "../moneySql.js";
import type { CalendarCertainty, CalendarEventDto, CalendarEventKind, CalendarEventStatus, PendingArrivalDto } from "nw-tracker-contracts/dto";
import { listLandedArrivals, listPendingArrivals } from "../pendingArrivals.js";
import { listDeliveredShipments, listOpenShipments, type OpenShipment } from "../shipments.js";
import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import { billingDetailCacheForAccount } from "../ccBillingDetailCache.js";
import { cardBillingCurrency } from "../cards/cardCurrencies.js";
import { closeDateForBillingMonth, type CcCloseSource } from "../cards/facturacion.js";
import { cardStoppedBilling } from "../cards/lifecycle.js";
import { getAccountColorRgb } from "../accountDrawnColors.js";
import { placeColorRgb, recurringPaymentColorRgb } from "../chartColorRgb.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { openAndLatestClosedFacturacion } from "../dashboardCcUpcomingPayments.js";
import { chileWallClockAt } from "../chileDate.js";
import { db } from "../db.js";
import { buildFlowsOverviewPayload } from "../flowsOverview.js";
import { HOME_CURRENCY } from "../displayUnits.js";
import { groupExpectedPayDay, isClRegime, listClIncomeRegimes, listIncomeRegimes, payslipGroupsForMonth, regimeDisplayName } from "../incomeRegimes.js";
import { usBiweeklyPayDates } from "../usBankCalendar.js";
import { listCcPaymentEvidenceRows } from "../ccPaymentMirrorEvidence.js";
import { loadAllDeptoLedgers } from "../deptoLedgerFromMovements.js";
import { realEstateBillSlotsReadOnly } from "../flowsRealEstateExpenses.js";
import { numericCuota } from "../loanSchedule.js";
import { CONTRIBUCIONES_DUE_MONTHS } from "../realEstateExpenseMerchants.js";
import { ufProjectorIfSynced } from "../ufProjection.js";
import {
  accountRoutePath,
  collectUpcomingPaymentItems,
  mortgagePaymentName,
  realEstatePlaceRoutePath,
  type AutomaticRecurringOccurrence,
  type UpcomingPaymentItem,
} from "../upcomingPayments.js";

/**
 * An event as built, before the display unit: the served event without `amount_in_unit`, plus what
 * a card payment owes per currency (the unit converts each currency on its own, as «Upcoming» does).
 */
export type CalendarEvent = Omit<CalendarEventDto, "amount_in_unit" | "date_to" | "ongoing"> & {
  owed_by_currency: Record<string, number> | null;
  /** A range's last day; unset = a one-day event (`calendarEventsInUnit` states `date_to` and `ongoing`). */
  range_to?: string;
};

/** The days the calendar covers: `from` and `to` inclusive (YYYY-MM-DD). */
export type CalendarRange = { from: string; to: string };

/** A day's status from its date alone (an overdue payment and a late arrival are set by their source). */
function statusOfDate(date: string, today: string): CalendarEventStatus {
  if (date === today) return "today";
  if (date === addDaysIso(today, 1)) return "tomorrow";
  return "upcoming";
}

const UPCOMING_KIND: Record<UpcomingPaymentItem["kind"], CalendarEventKind> = {
  card: "card_payment",
  mortgage: "mortgage",
  hoa: "bill",
  contribuciones: "bill",
  recurring: "declared_payment",
};

/** How sure an upcoming item's due day is: a printed or declared day is fixed; the app's own day is estimated. */
function upcomingDateCertainty(it: UpcomingPaymentItem): CalendarCertainty {
  switch (it.kind) {
    case "card":
      return it.card?.pay_by_source === "derived" ? "estimated" : "fixed";
    case "mortgage":
      // The best UF day of the month, the app's choice.
      return "estimated";
    case "hoa":
      // A statement on file states its day; a later month repeats the latest statement's.
      return it.estimated ? "expected" : "fixed";
    case "contribuciones":
    case "recurring":
      return "fixed";
  }
}

function upcomingAmountCertainty(it: UpcomingPaymentItem): CalendarCertainty | null {
  if (it.amount == null) return null;
  if (it.estimated) return "estimated";
  // The open facturación still grows until its close.
  if (it.card?.is_open_month) return "estimated";
  return "fixed";
}

/** One «Upcoming» item as an event: same key, date and amount. */
export function upcomingItemEvent(it: UpcomingPaymentItem, today: string): CalendarEvent {
  const currency = it.card?.currency ?? HOME_CURRENCY;
  return {
    key: it.key,
    kind: UPCOMING_KIND[it.kind],
    date: it.due_iso,
    date_kind: it.due_kind,
    date_certainty: upcomingDateCertainty(it),
    direction: "out",
    amount: it.amount == null ? null : { value: it.amount, currency },
    owed_by_currency: it.card ? { ...it.card.owed } : null,
    amount_certainty: upcomingAmountCertainty(it),
    counts_in_totals: true,
    status: it.overdue ? "overdue" : statusOfDate(it.due_iso, today),
    name: it.name,
    detail: it.detail,
    route_path: it.route_path,
    color_rgb: it.account_id == null ? it.color_rgb : getAccountColorRgb(it.account_id),
    source: { type: "upcoming_payment", ref: it.key },
  };
}

/** An automatic declared payment still to be charged: informational (the card's bill counts it). */
function automaticChargeEvent(o: AutomaticRecurringOccurrence, today: string): CalendarEvent | null {
  if (o.status !== "upcoming" && o.status !== "overdue") return null;
  return {
    key: `automatic|${o.key}`,
    kind: "automatic_charge",
    date: o.due_iso,
    date_kind: "on",
    date_certainty: "fixed",
    direction: "out",
    amount: { value: o.amount_clp, currency: HOME_CURRENCY },
    owed_by_currency: null,
    amount_certainty: o.estimated ? "estimated" : "fixed",
    counts_in_totals: false,
    status: o.status === "overdue" ? "overdue" : statusOfDate(o.due_iso, today),
    name: o.name,
    detail: o.detail == null ? null : { kind: "text", text: o.detail },
    route_path: null,
    color_rgb: recurringPaymentColorRgb(o.recurring_payment_id),
    source: { type: "upcoming_payment", ref: o.key },
  };
}

const CLOSE_CERTAINTY: Record<CcCloseSource, CalendarCertainty> = {
  statement: "fixed",
  feed: "fixed",
  announced: "expected",
  estimated: "estimated",
};

const accountNameStmt = db.prepare<[number], { name: string }>(`SELECT name FROM accounts WHERE id = ?`);

const brokerCashStmt = db.prepare<[number], { one: number }>(
  `SELECT 1 AS one FROM account_roles WHERE account_id = ? AND role = 'broker_cash'`
);

/** A broker's cash account: the source of a dollar withdrawal request, which its mail's label says more about. */
function isBrokerCashAccount(accountId: number): boolean {
  return brokerCashStmt.get(accountId) != null;
}

function accountName(accountId: number): string {
  const row = accountNameStmt.get(accountId);
  if (!row) throw new Error(`calendar: account ${accountId} not found`);
  return row.name;
}

/**
 * A card's facturaciones after its open one that have cuotas scheduled to bill in them: the cached
 * billing detail's ledger `months` («Cuotas por facturación», plan amounts, so in the card's frame;
 * the card payload copies them), month, total and pay-by. Read from the billing detail, not the
 * card payload, so the home bundle never builds a card's proxy or historial. A card with no open
 * facturación has none.
 */
function scheduledLaterCuotas(accountId: number, openBillingMonth: string): { month: string; total: number; pay_by_date: string }[] {
  const months = billingDetailCacheForAccount(accountId).payload?.months ?? [];
  return months.filter((m) => m.month > openBillingMonth && m.total > 0);
}

/**
 * Each card that still bills: its open facturación's close with the bill so far (the cached row the
 * card page shows), then the close of every later month through the window, with the cuotas
 * already scheduled to bill in it (detail `cuotas_only`: a floor), or no amount when it has none.
 */
export function cardCloseEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const lastMonth = range.to.slice(0, 7);
  for (const accountId of listCreditCardMasterAccountIds()) {
    if (cardStoppedBilling(accountId)) continue;
    const name = accountName(accountId);
    const frame = cardBillingCurrency(accountId);
    const route = accountRoutePath(accountId);
    const { open } = openAndLatestClosedFacturacion(billingDetailCacheForAccount(accountId).facturaciones);
    const push = (billingMonth: string, date: string, source: CcCloseSource, billed: number | null, cuotasOnly = false) => {
      if (date < today || date < range.from || date > range.to) return;
      out.push({
        key: `card_close|${accountId}|${billingMonth}`,
        kind: "card_close",
        date,
        date_kind: "on",
        date_certainty: CLOSE_CERTAINTY[source],
        direction: "none",
        amount: billed == null ? null : { value: billed, currency: frame },
        owed_by_currency: null,
        amount_certainty: billed == null ? null : "estimated",
        counts_in_totals: false,
        status: statusOfDate(date, today),
        name,
        detail: cuotasOnly ? { kind: "cuotas_only", month: billingMonth } : { kind: "billing_month", month: billingMonth },
        route_path: route,
        color_rgb: getAccountColorRgb(accountId),
        source: { type: "card_facturacion", ref: `${accountId}|${billingMonth}` },
      });
    };
    let next = today.slice(0, 7);
    const cuotasByMonth = new Map<string, number>();
    if (open) {
      push(open.billing_month, open.close_date_iso, open.close_date_source, open.facturado_total);
      next = addCalendarMonths(open.billing_month, 1);
      for (const m of scheduledLaterCuotas(accountId, open.billing_month)) cuotasByMonth.set(m.month, m.total);
    }
    for (let month = next; month <= lastMonth; month = addCalendarMonths(month, 1)) {
      const close = closeDateForBillingMonth(accountId, month);
      const cuotas = cuotasByMonth.get(month) ?? null;
      push(month, close.close_iso, close.source, cuotas, cuotas != null);
    }
  }
  return out;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Each billing card's facturaciones after its open one: the cuotas already scheduled to bill in
 * each (`months` of the card payload, «Cuotas por facturación», in the card's frame), on its
 * pay-by — the rule of the card group's lanes (`ccGroupLanes.ts` `laterCuotas`). An estimate and a
 * floor: what the card will bill beside them is not known. A card with no open facturación has none.
 */
export function laterCuotaEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  for (const accountId of listCreditCardMasterAccountIds()) {
    if (cardStoppedBilling(accountId)) continue;
    const { open } = openAndLatestClosedFacturacion(billingDetailCacheForAccount(accountId).facturaciones);
    if (!open) continue;
    const frame = cardBillingCurrency(accountId);
    for (const m of scheduledLaterCuotas(accountId, open.billing_month)) {
      if (!ISO_DAY.test(m.pay_by_date)) throw new Error(`calendar: card ${accountId} cuota month ${m.month} pay-by «${m.pay_by_date}» is not a day`);
      if (m.pay_by_date < today || m.pay_by_date < range.from || m.pay_by_date > range.to) continue;
      out.push({
        key: `card_cuotas|${accountId}|${m.month}`,
        kind: "card_payment",
        date: m.pay_by_date,
        date_kind: "by",
        date_certainty: "estimated",
        direction: "out",
        amount: { value: m.total, currency: frame },
        owed_by_currency: null,
        amount_certainty: "estimated",
        counts_in_totals: true,
        status: statusOfDate(m.pay_by_date, today),
        name: accountName(accountId),
        detail: { kind: "cuotas_only", month: m.month },
        route_path: accountRoutePath(accountId),
        color_rgb: getAccountColorRgb(accountId),
        source: { type: "card_cuota_schedule", ref: `${accountId}|${m.month}` },
      });
    }
  }
  return out;
}

/** The overview whose income projection the calendar reads (pesos; the payload converts). */
const SALARY_OVERVIEW_UNIT = HOME_CURRENCY;

/**
 * The month in progress' expected salaries, read from the flows overview's cached projection (one
 * per employer's payslip, until its net is received or its payslip is on file); later months in the
 * window carry each expected payslip's pay day alone. Returns the events and how many salaries of
 * the month in progress could not be simulated.
 */
export function salaryEvents(today: string, range: CalendarRange): { events: CalendarEvent[]; errors: number } {
  const events: CalendarEvent[] = [];
  const currentMonth = today.slice(0, 7);
  let errors = 0;
  if (range.from.slice(0, 7) <= currentMonth && currentMonth <= range.to.slice(0, 7)) {
    const projection = buildFlowsOverviewPayload(SALARY_OVERVIEW_UNIT, "split", null).income_projection;
    if (projection) {
      errors = projection.errors.length;
      for (const s of projection.salaries) {
        if (s.net_received) continue;
        // A Chilean payslip is one per month; a US regime pays every 14 days, each pay its own event.
        const key = `salary|${s.regime_ids.join(",")}|${s.jurisdiction === "us" ? s.expected_on : projection.period_month}`;
        events.push({
          key,
          kind: "salary",
          date: s.expected_on,
          date_kind: "on",
          date_certainty: "expected",
          direction: "in",
          amount: { value: s.net, currency: SALARY_OVERVIEW_UNIT },
          owed_by_currency: null,
          amount_certainty: "estimated",
          counts_in_totals: true,
          status: s.late ? "late" : statusOfDate(s.expected_on, today),
          name: s.display_name,
          detail: { kind: "salary", days_paid: s.days_paid },
          route_path: null,
          color_rgb: null,
          source: { type: "income_projection", ref: key },
        });
      }
    }
  }
  // Later months: each Chilean employer's payslip day, and each US regime's pay dates.
  const regimes = listClIncomeRegimes();
  const payDay = (key: string, date: string, name: string): CalendarEvent => ({
    key,
    kind: "salary",
    date,
    date_kind: "on",
    date_certainty: "expected",
    direction: "in",
    amount: null,
    owed_by_currency: null,
    amount_certainty: null,
    counts_in_totals: false,
    status: statusOfDate(date, today),
    name,
    detail: { kind: "pay_day" },
    route_path: null,
    color_rgb: null,
    source: { type: "income_regime", ref: key },
  });
  const laterFrom = `${addCalendarMonths(currentMonth, 1)}-01`;
  const laterOn = laterFrom > range.from ? laterFrom : range.from;
  for (const r of listIncomeRegimes()) {
    if (isClRegime(r) || laterOn > range.to) continue;
    for (const d of usBiweeklyPayDates(r.pay_anchor_date, laterOn, range.to, r.ends_on)) events.push(payDay(`salary|${r.id}|${d.paid}`, d.paid, regimeDisplayName(r)));
  }
  if (regimes.length === 0) return { events, errors };
  for (let month = addCalendarMonths(currentMonth, 1); month <= range.to.slice(0, 7); month = addCalendarMonths(month, 1)) {
    if (month < range.from.slice(0, 7)) continue;
    for (const group of payslipGroupsForMonth(regimes, month)) {
      const date = groupExpectedPayDay(group.regimes, month);
      const key = `salary|${group.regimes.map((r) => r.id).join(",")}|${month}`;
      events.push(payDay(key, date, regimeDisplayName(group.regimes[group.regimes.length - 1]!)));
    }
  }
  return { events, errors };
}

/**
 * Money requested and not landed yet (docs/calendar-plan.md §2.3), from `listPendingArrivals`, the
 * one reader: kind `arrival`, direction `in`, on its expected day (a late one is placed on today by
 * the payload). The day is `expected` when the source states it, else `estimated`; the amount
 * `expected`, or `estimated` when the source says it may still vary. Named by the account it lands
 * in, linking to it, with where it comes from as its detail: the source account by its app name,
 * the label the mail printed for a broker's cash account (a dollar request) or no source account.
 */
export function pendingArrivalEvents(today: string, range: CalendarRange): CalendarEvent[] {
  return listPendingArrivals(today)
    .filter((a) => a.status === "late" || a.expected_on <= range.to)
    .map((a) => pendingArrivalEvent(a, today));
}

/** How an arrival reads, pending or landed: named by the account it lands in, with where it comes from. */
function arrivalNaming(
  a: Pick<PendingArrivalDto, "from_account_id" | "from_label" | "to_account_id">
): Pick<CalendarEvent, "name" | "detail" | "route_path" | "color_rgb"> {
  const routeAccount = a.to_account_id ?? a.from_account_id;
  // A retiro from a goal reads as the app names the goal; a dollar request from the broker's cash
  // account, or an arrival with no source account, keeps the label the mail printed (its subject).
  const fromLabel =
    a.from_account_id != null && !isBrokerCashAccount(a.from_account_id) ? accountName(a.from_account_id) : a.from_label;
  return {
    // Named by the account it lands in, «from <source>» beside it; with no account, by where it comes from.
    name: a.to_account_id == null ? fromLabel : accountName(a.to_account_id),
    detail: a.to_account_id == null ? null : { kind: "arrival", from_label: fromLabel },
    route_path: routeAccount == null ? null : accountRoutePath(routeAccount),
    color_rgb: routeAccount == null ? null : getAccountColorRgb(routeAccount),
  };
}

export function pendingArrivalEvent(a: PendingArrivalDto, today: string): CalendarEvent {
  return {
    key: `arrival|${a.id}`,
    kind: "arrival",
    date: a.expected_on,
    date_kind: "on",
    date_certainty: a.expected_on_stated ? "expected" : "estimated",
    direction: "in",
    amount: a.amount,
    owed_by_currency: null,
    amount_certainty: a.amount_final ? "expected" : "estimated",
    counts_in_totals: true,
    status: a.status === "late" ? "late" : statusOfDate(a.expected_on, today),
    ...arrivalNaming(a),
    source: { type: "pending_arrival", ref: String(a.id) },
  };
}

/**
 * Goods bought online on their way (docs/deliveries-plan.md §2.5), from `listOpenShipments`, the
 * one reader: kind `delivery`, direction `none`, never in the totals. Dated by the shown reading's
 * first day (a range is `by` its last day, in the detail); `expected` when a store or carrier stated
 * the day, `estimated` for a weekday or a range, `fixed` for a date the person set. A shipment past
 * its date stays on today (the payload places it) until it is closed; the detail says «was <day>»
 * when the date moved and `unconfirmed` two days past it; past its last day its status is `late`.
 * A shipment nobody dated yet is `estimated` with `dated` false in the detail, dated today only
 * because an event has a day: the payloads list it apart (`undated`), on no day.
 * Named by the store, the label as detail.
 */
export function deliveryEvents(today: string, range: CalendarRange): CalendarEvent[] {
  return listOpenShipments(today)
    .filter((s) => (s.date_from ?? today) <= range.to)
    .map((s) => deliveryEvent(s, today));
}

/** Events tied on all else, by what they state (name, last day, amount); a key may hold a row's id, so it only comes last. */
export function compareEventsAsStated(
  a: Pick<CalendarEvent, "name" | "amount" | "key"> & { range_to?: string | undefined; date_to?: string | undefined },
  b: Pick<CalendarEvent, "name" | "amount" | "key"> & { range_to?: string | undefined; date_to?: string | undefined }
): number {
  const last = (e: typeof a) => e.date_to ?? e.range_to ?? "";
  return (
    a.name.localeCompare(b.name) ||
    last(a).localeCompare(last(b)) ||
    (b.amount?.value ?? 0) - (a.amount?.value ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

/** A delivery nobody dated yet (`dated` false): listed apart, never on a day. */
export function isUndatedDelivery(e: { detail?: CalendarEventDto["detail"] | null }): boolean {
  return e.detail?.kind === "delivery" && !e.detail.dated;
}

/** An event's key breaks ties, so it holds what the shipment's mails state, never its row's id (that is its `source`). */
const deliveryKey = (s: { store: string; ref: string }): string => `delivery|${s.store}|${s.ref}`;

/** What the carrier says of an open shipment, as the delivery detail carries it. */
function carrierDetail(
  s: OpenShipment
): { stage: OpenShipment["stage"]; last_event: OpenShipment["last_event"]; stale: boolean; tracking: OpenShipment["tracking"] } {
  return { stage: s.stage, last_event: s.last_event, stale: s.stale, tracking: s.tracking };
}

export function deliveryEvent(s: OpenShipment, today: string): CalendarEvent {
  const base = {
    key: deliveryKey(s),
    kind: "delivery",
    direction: "none",
    amount: null,
    owed_by_currency: null,
    amount_certainty: null,
    counts_in_totals: false,
    name: s.store_name,
    route_path: null,
    color_rgb: null,
    source: { type: "shipment", ref: String(s.id) },
  } as const;
  if (s.date_from == null || s.date_to == null) {
    return {
      ...base,
      date: today,
      date_kind: "on",
      date_certainty: "estimated",
      status: statusOfDate(today, today),
      detail: { ...carrierDetail(s), kind: "delivery", label: s.label, previous_date: null, status: s.status, dated: false },
      range_to: today,
    };
  }
  const certainty: CalendarCertainty = s.source === "hand" ? "fixed" : s.precision === "day" ? "expected" : "estimated";
  return {
    ...base,
    date: s.date_from,
    date_kind: s.precision === "range" ? "by" : "on",
    date_certainty: certainty,
    // Past its last informed day with nothing closing it: late (a range is due through its last day).
    status: s.date_to < today ? "late" : statusOfDate(s.date_from < today ? today : s.date_from, today),
    detail: { ...carrierDetail(s), kind: "delivery", label: s.label, previous_date: s.previous_date, status: s.status, dated: true },
    range_to: s.date_to,
  };
}

type PromotionRow = {
  id: number;
  issuer: "santander";
  source_url: string;
  title: string;
  installments: number;
  valid_from: string | null;
  valid_until: string;
  first_seen_at: string;
};

const promotionRowsStmt = db.prepare<[], PromotionRow>(
  `SELECT id, issuer, source_url, title, installments, valid_from, valid_until, first_seen_at FROM card_promotions ORDER BY id DESC`
);

/**
 * The bank's promotions overlapping the range (`card_promotions`, docs/history/santander-promos-calendar-plan.md
 * §3–4), kind `promotion`: a range from its first day (`valid_from`, else the Chile day it was first
 * seen) through `valid_until`, direction none, no amount, in no total, linking to the bank's page.
 * Rows of one page whose ranges overlap are one promotion (an extension read in place is a second
 * row): only the newest by id shows. A running or coming promotion reads `upcoming`/`today`/`tomorrow`
 * (an ongoing one `today`), an ended one `done` (it stays in the month in progress). The date is
 * `fixed` when the page stated the first day, `estimated` when it is the day it was first seen.
 */
export function promotionEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const rows = promotionRowsStmt.all().map((r) => ({
    r,
    from: r.valid_from ?? chileWallClockAt(new Date(r.first_seen_at)).ymd,
  }));
  const kept: typeof rows = [];
  for (const row of rows) {
    if (row.from > row.r.valid_until) {
      throw new Error(`calendar: promotion ${row.r.id} was first seen on ${row.from}, after it ended on ${row.r.valid_until}`);
    }
    // Newest first: an older row of the same page overlapping a kept one is the same promotion.
    const overlaps = kept.some((k) => k.r.source_url === row.r.source_url && k.from <= row.r.valid_until && row.from <= k.r.valid_until);
    if (!overlaps) kept.push(row);
  }
  return kept
    .filter((k) => k.from <= range.to && k.r.valid_until >= range.from)
    .map(({ r, from }) => ({
      key: `promotion:${r.id}`,
      kind: "promotion" as const,
      date: from,
      range_to: r.valid_until,
      date_kind: "on" as const,
      date_certainty: r.valid_from == null ? ("estimated" as const) : ("fixed" as const),
      direction: "none" as const,
      amount: null,
      owed_by_currency: null,
      amount_certainty: null,
      counts_in_totals: false,
      status: r.valid_until < today ? ("done" as const) : statusOfDate(from < today ? today : from, today),
      name: r.title,
      detail: { kind: "promotion" as const, issuer: r.issuer, installments: r.installments },
      route_path: r.source_url,
      color_rgb: null,
      source: { type: "card_promotion" as const, ref: String(r.id) },
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || compareEventsAsStated(a, b));
}

/** A payment made, on its day: money that left, stated by a document, never in the totals still to pay. */
function paidEvent(
  e: Pick<CalendarEvent, "key" | "kind" | "date" | "amount" | "name" | "detail" | "route_path" | "color_rgb">,
  ref: string
): CalendarEvent {
  return {
    ...e,
    date_kind: "on",
    date_certainty: "fixed",
    direction: "out",
    owed_by_currency: null,
    amount_certainty: "fixed",
    counts_in_totals: false,
    status: "paid",
    source: { type: "payment_made", ref },
  };
}

/** A declared payment a line has paid, on that line's day, when it falls in the window. */
function recurringPaidEvent(o: AutomaticRecurringOccurrence, kind: CalendarEventKind, from: string, to: string): CalendarEvent | null {
  if (o.status !== "paid" || o.matched_line == null) return null;
  const on = o.matched_line.purchase_on;
  if (on < from || on > to) return null;
  return paidEvent(
    {
      key: `paid|${o.key}`,
      kind,
      date: on,
      amount: { value: o.matched_line.amount_clp, currency: HOME_CURRENCY },
      name: o.name,
      detail: o.detail == null ? null : { kind: "text", text: o.detail },
      route_path: null,
      color_rgb: recurringPaymentColorRgb(o.recurring_payment_id),
    },
    o.key
  );
}

/**
 * The payments made in the month in progress, from its first day through `today`, each on the day
 * it was made, from the record that states it: a card's dated payments (`listCcPaymentEvidenceRows`,
 * one per payment key, in the currency of the debt paid), a loan's ledger rows, a place's gastos
 * comunes and contribuciones bills on the day of the purchase that backs them, and the declared
 * payments' paying lines (`collected`). Nothing for a window that does not hold the month in progress.
 */
export function paidEvents(
  today: string,
  range: CalendarRange,
  collected: Pick<ReturnType<typeof collectUpcomingPaymentItems>, "automatic" | "manual_recurring_paid">
): CalendarEvent[] {
  const from = `${today.slice(0, 7)}-01`;
  if (range.from > today || range.to < from) return [];
  const inWindow = (day: string | null): day is string => day != null && day >= from && day <= today;
  const out: CalendarEvent[] = [];

  for (const accountId of listCreditCardMasterAccountIds()) {
    const seen = new Set<string>();
    for (const row of listCcPaymentEvidenceRows(accountId)) {
      // Lines come before headers: the first row of a key is the payment.
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      if (!inWindow(row.pago_iso)) continue;
      out.push(
        paidEvent(
          {
            key: `paid|card|${accountId}|${row.key}`,
            kind: "card_payment",
            date: row.pago_iso,
            amount: { value: row.amount, currency: row.currency },
            name: accountName(accountId),
            detail: null,
            route_path: accountRoutePath(accountId),
            color_rgb: getAccountColorRgb(accountId),
          },
          row.key
        )
      );
    }
  }

  for (const { propertyAccountId, loanAccountId, rows } of loadAllDeptoLedgers()) {
    if (loanAccountId == null) continue;
    for (const row of rows) {
      if (!inWindow(row.occurred_on) || !(row.pago_clp > 0)) continue;
      const cuota = numericCuota(row.cuota);
      out.push(
        paidEvent(
          {
            key: `paid|mortgage|${loanAccountId}|${row.cuota}|${row.occurred_on}`,
            kind: "mortgage",
            date: row.occurred_on,
            amount: { value: row.pago_clp, currency: row.payment_currency },
            name: mortgagePaymentName(propertyAccountId, loanAccountId),
            detail: cuota == null ? { kind: "text", text: row.cuota } : { kind: "cuota", n: cuota, count: null },
            route_path: accountRoutePath(loanAccountId),
            color_rgb: getAccountColorRgb(loanAccountId),
          },
          `${loanAccountId}|${row.cuota}`
        )
      );
    }
  }

  const { places, slots } = realEstateBillSlotsReadOnly();
  const placeBySlug = new Map(places.map((p) => [p.slug, p]));
  for (const slot of slots) {
    if (slot.expense_entry_id == null || (slot.kind !== "gastos_comunes" && slot.kind !== "contribuciones")) continue;
    const on = slot.link?.purchase_on ?? null;
    if (!inWindow(on)) continue;
    const place = placeBySlug.get(slot.account_slug);
    if (!place) throw new Error(`calendar: bill ${slot.expense_entry_id} names no tracked place (${slot.account_slug})`);
    const cuota = (CONTRIBUCIONES_DUE_MONTHS as readonly number[]).indexOf(Number(slot.bill_month.slice(5, 7)));
    out.push(
      paidEvent(
        {
          key: `paid|bill|${slot.expense_entry_id}`,
          kind: "bill",
          date: on,
          amount: { value: slot.display_amount, currency: slot.currency },
          name: place.label,
          detail:
            slot.kind === "gastos_comunes"
              ? { kind: "bill_month", month: slot.bill_month }
              : cuota < 0
                ? null
                : { kind: "cuota", n: cuota + 1, count: CONTRIBUCIONES_DUE_MONTHS.length },
          route_path: realEstatePlaceRoutePath(place.slug),
          color_rgb: placeColorRgb(place.id, place.property_account_id),
        },
        String(slot.expense_entry_id)
      )
    );
  }

  for (const o of collected.manual_recurring_paid) {
    const e = recurringPaidEvent(o, "declared_payment", from, today);
    if (e) out.push(e);
  }
  for (const o of collected.automatic) {
    const e = recurringPaidEvent(o, "automatic_charge", from, today);
    if (e) out.push(e);
  }
  return out;
}

/**
 * The days whose happenings the calendar shows: the month in progress from its first day through
 * today, inside the window; null when the window holds none of them (docs/calendar-plan.md §2.8).
 */
function happenedWindow(today: string, range: CalendarRange): CalendarRange | null {
  const monthStart = `${today.slice(0, 7)}-01`;
  const from = range.from > monthStart ? range.from : monthStart;
  const to = range.to < today ? range.to : today;
  return from <= to ? { from, to } : null;
}

/** Something that happened, on its day: stated by its record, never in the totals still to come. */
function doneEvent(
  e: Pick<
    CalendarEvent,
    "key" | "kind" | "date" | "date_certainty" | "direction" | "amount" | "amount_certainty" | "name" | "detail" | "route_path" | "color_rgb" | "source"
  >
): CalendarEvent {
  return { ...e, date_kind: "on", owed_by_currency: null, counts_in_totals: false, status: "done" };
}

/**
 * Each shipment delivered in the month in progress, on the day it arrived (`listDeliveredShipments`):
 * that day is `fixed` from the carrier or by hand, `expected` from a mail (the mail's day).
 */
export function deliveredEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const w = happenedWindow(today, range);
  if (!w) return [];
  return listDeliveredShipments(w.from, w.to).map((s) =>
    doneEvent({
      key: deliveryKey(s),
      kind: "delivery",
      date: s.delivered_on,
      date_certainty: s.closed_by === "mail" ? "expected" : "fixed",
      direction: "none",
      amount: null,
      amount_certainty: null,
      name: s.store_name,
      detail: {
        kind: "delivery",
        label: s.label,
        previous_date: s.previous_date,
        status: "delivered",
        dated: true,
        stage: "delivered",
        last_event: null,
        stale: false,
        tracking: null,
      },
      route_path: null,
      color_rgb: null,
      source: { type: "shipment", ref: String(s.id) },
    })
  );
}

/**
 * Each card close of the month in progress before today, from the cached billing detail's closed
 * facturaciones (never the open one, which `cardCloseEvents` places from today on): on its close
 * day, its billed total as an informational amount — `estimated` for a provisional close the bank
 * has not stated a total for. A card that stopped billing is skipped, as the forward builders skip
 * it: its last month on file is two cycles back or more (`cardStoppedBilling`), so it closed
 * nothing this month, and building its billing detail would find nothing.
 */
export function closedFacturacionEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const w = happenedWindow(today, range);
  if (!w) return [];
  const out: CalendarEvent[] = [];
  for (const accountId of listCreditCardMasterAccountIds()) {
    if (cardStoppedBilling(accountId)) continue;
    const frame = cardBillingCurrency(accountId);
    for (const f of billingDetailCacheForAccount(accountId).facturaciones) {
      if (f.is_open_month || f.is_next_cycle) continue;
      const date = f.close_date_iso;
      if (date >= today || date < w.from || date > w.to) continue;
      out.push(
        doneEvent({
          key: `card_close|${accountId}|${f.billing_month}`,
          kind: "card_close",
          date,
          date_certainty: CLOSE_CERTAINTY[f.close_date_source],
          direction: "none",
          amount: f.facturado_total == null ? null : { value: f.facturado_total, currency: frame },
          amount_certainty:
            f.facturado_total == null ? null : f.is_provisional_close && f.provisional_estimate_total == null ? "estimated" : "fixed",
          name: accountName(accountId),
          detail: { kind: "billing_month", month: f.billing_month },
          route_path: accountRoutePath(accountId),
          color_rgb: getAccountColorRgb(accountId),
          source: { type: "card_facturacion", ref: `${accountId}|${f.billing_month}` },
        })
      );
    }
  }
  return out;
}

const receivedPayslipsStmt = db.prepare<
  [string, string],
  { id: number; employer_name: string; liquido: number; liquido_currency: string; paid_on: string }
>(
  `SELECT p.id, p.employer_name, ${minorAmountSql("p.liquido_minor", "p.liquido_currency")} AS liquido, p.liquido_currency, COALESCE(m.occurred_on, p.wire_received_on) AS paid_on
     FROM payroll_work_earnings p LEFT JOIN movements m ON m.id = p.movement_id
    WHERE p.earning_type = 'salary' AND COALESCE(m.occurred_on, p.wire_received_on) BETWEEN ? AND ?
    ORDER BY paid_on, p.id`
);

const payslipOfMovementStmt = db.prepare<[number], { id: number }>(`SELECT id FROM payroll_work_earnings WHERE movement_id = ?`);

/**
 * Each salary of the month in progress on the day its net landed: a payslip on file by the credit
 * linked to it (its wire's day for a dollar pay), its net as printed; before the payslip is filed,
 * the projection's own match (`income_projection.salaries[].received`: the credit, its day and its
 * own amount), under the expected salary's key. Never re-matched here. A projected salary whose
 * credit a payslip already claims is that payslip's (with several employers in a month the
 * projection may not see that payslip as the regime's: another printed name, no RUT), so the money
 * shows once, as the payslip states it.
 */
export function receivedSalaryEvents(today: string, range: CalendarRange): CalendarEvent[] {
  const w = happenedWindow(today, range);
  if (!w) return [];
  const out: CalendarEvent[] = [];
  for (const p of receivedPayslipsStmt.all(w.from, w.to)) {
    out.push(
      doneEvent({
        key: `salary|payslip|${p.id}`,
        kind: "salary",
        date: p.paid_on,
        date_certainty: "fixed",
        direction: "in",
        amount: { value: p.liquido, currency: p.liquido_currency },
        amount_certainty: "fixed",
        name: p.employer_name,
        detail: null,
        route_path: null,
        color_rgb: null,
        source: { type: "payslip", ref: String(p.id) },
      })
    );
  }
  const projection = buildFlowsOverviewPayload(SALARY_OVERVIEW_UNIT, "split", null).income_projection;
  for (const s of projection?.salaries ?? []) {
    const r = s.received;
    if (r == null || r.on < w.from || r.on > w.to) continue;
    if (payslipOfMovementStmt.get(r.movement_id)) continue;
    const key = `salary|${s.regime_ids.join(",")}|${s.jurisdiction === "us" ? s.expected_on : projection!.period_month}`;
    out.push(
      doneEvent({
        key,
        kind: "salary",
        date: r.on,
        date_certainty: "fixed",
        direction: "in",
        amount: r.amount,
        amount_certainty: "fixed",
        name: s.display_name,
        detail: null,
        route_path: null,
        color_rgb: null,
        source: { type: "income_projection", ref: key },
      })
    );
  }
  return out;
}

/**
 * Each arrival of the month in progress on the day its movement landed (`listLandedArrivals`),
 * with what landed; and how many landed rows of those days have no movement to date them.
 */
export function landedArrivalEvents(today: string, range: CalendarRange): { events: CalendarEvent[]; without_movement: number } {
  const w = happenedWindow(today, range);
  if (!w) return { events: [], without_movement: 0 };
  const { arrivals, without_movement } = listLandedArrivals(w.from, w.to);
  return {
    events: arrivals.map((a) =>
      doneEvent({
        key: `arrival|${a.id}`,
        kind: "arrival",
        date: a.landed_on,
        date_certainty: "fixed",
        direction: "in",
        amount: a.landed_amount,
        amount_certainty: "fixed",
        ...arrivalNaming(a),
        source: { type: "pending_arrival", ref: String(a.id) },
      })
    ),
    without_movement,
  };
}

export type CalendarEvents = {
  events: CalendarEvent[];
  /** Salaries of the month in progress the server could not simulate. */
  income_projection_errors: number;
  /** Landed arrivals of the window's past days with no movement to date them (not in `events`). */
  landed_without_movement: number;
  /** `not_synced`: no UF on file, so the payments priced in UF are not among the events. */
  uf_status: "ok" | "not_synced";
};

/**
 * Every event from `today` through `range.to`: payments due, card
 * closes, salaries and arrivals; and, before today, what happened in the month in
 * progress: the payments made, deliveries, closes, salaries and arrivals that landed. A payment due before the range is kept only when overdue.
 */
export function buildCalendarEvents(today: string, range: CalendarRange): CalendarEvents {
  const collected = collectUpcomingPaymentItems(today, range.to.slice(0, 7), ufProjectorIfSynced());
  const events: CalendarEvent[] = [];
  for (const it of collected.items) events.push(upcomingItemEvent(it, today));
  for (const o of collected.automatic) {
    const e = automaticChargeEvent(o, today);
    if (e) events.push(e);
  }
  events.push(...paidEvents(today, range, collected));
  events.push(...cardCloseEvents(today, range));
  events.push(...laterCuotaEvents(today, range));
  const salary = salaryEvents(today, range);
  events.push(...salary.events);
  events.push(...pendingArrivalEvents(today, range));
  events.push(...deliveryEvents(today, range));
  events.push(...promotionEvents(today, range));
  events.push(...deliveredEvents(today, range));
  events.push(...closedFacturacionEvents(today, range));
  events.push(...receivedSalaryEvents(today, range));
  const landed = landedArrivalEvents(today, range);
  events.push(...landed.events);
  return { events, income_projection_errors: salary.errors, landed_without_movement: landed.without_movement, uf_status: collected.uf_status };
}
