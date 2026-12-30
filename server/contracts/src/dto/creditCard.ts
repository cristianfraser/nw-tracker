import type { DTO_SCHEMA_VERSIONS } from "./schemaVersions.js";
import type { CalendarEventDto, UpcomingPaymentDetailDto } from "./calendar.js";
import type { AccountMortgageLedgerResponse } from "./mortgage.js";

import type { DataOrigin, DisplayUnitCode } from "./core.js";
import type { HolidayDisplayCalendar } from "../holidayNames.js";
import type { CcCuotaPurchaseKind, ExpenseLinkLabel, Money, PaymentReceipt, ShownName, ShownNameDetail } from "./flows.js";

/**
 * Days of a chart no card statement answers for (server `cards/cardStatementGaps.ts`): what the card owes is on no
 * document from `from` through `to`, so the chart hatches them. Spans of one list never touch.
 */
export interface StatementGapSpanDto {
  from: string;
  to: string;
}

/**
 * Why a card's debt is not known: after `after`, the card that may have replaced it, or the months with no statement; on
 * every day, no statement of the card at all.
 */
export type CardOwedUnknownDto = ({ after: string } & ({ newer_last4: string } | { first_missing_month: string; last_missing_month: string })) | { no_statement: true };

/**
 * What a person said of a card whose statements stopped while it owed (`cards/cardClosedByHand.ts`): the day it was closed,
 * null while nobody did and it may be said; and the day of a later document that says it went on, which counts instead.
 */
export type CardClosingDto = { closed_on: string | null; contradicted_on: string | null };

export interface CcBillingDetailMonthDto {
  billing_month: string;
  as_of_date: string;
  as_of_kind: "statement" | "manual";
  total_facturado_actual: number | null;
  total_facturado: number | null;
  /**
   * Month frame: the historial chart's month-end «deuda en cuotas» (today for the current month),
   * so the detalle shows the chart's number; null when the month has no point.
   */
  cupo_en_cuotas: number | null;
  cuota_a_pagar_next_mes: number;
  /** Month frame: the chart's month-end «saldo total» (the owed walk); null when it has no point. */
  balance_total: number | null;
  /** Statement frame («cupo en cuotas» as the statement prints it) — carried, not displayed. */
  cupo_statement: number;
  /** Statement frame (facturado + cupo = balance) — carried, not displayed. */
  balance_statement: number;
  /** Plan-only future month (no statement or balance evidence yet). */
  projected?: boolean;
  /** Closed at the bank, statement not imported yet (server `isProvisionallyClosedBillingMonth`). */
  provisional?: boolean;
  /** Closed, and its statement in the card's billing currency is not on file: `total_facturado` is the part known. */
  facturado_incomplete?: true;
}

/** Where a facturación's close date comes from (server `ccBillingCloses.ts`). */
export type CcCloseSource = "statement" | "feed" | "announced" | "estimated";

/** One facturación in the cards' rows of the home «Upcoming» tile (server-built). */
export type CcUpcomingPaymentRowDto = {
  billing_month: string;
  close_date_iso: string;
  /** Close from the bank's own evidence (statement or feed); false = announced or estimated. */
  close_observed: boolean;
  close_date_source: CcCloseSource;
  pay_by_iso: string;
  pay_by_source: "statement" | "derived";
  /** What is still owed, in the card's billing frame (each non-frame part left at today's mid). */
  amount: Money;
  /** What is still owed per currency the facturación bills in (each to its smallest coin): what the display unit converts. */
  owed: Record<string, number>;
  /** The facturación's total in the card's billing frame (its non-frame parts at the facturación's rate). */
  billed: Money;
  /** Its statement in the billing frame is not on file: `amount`, `owed` and `billed` are the part known. */
  incomplete?: true;
  /** Its pay-by has passed with something still owed. */
  overdue: boolean;
  is_open_month: boolean;
  is_provisional_close: boolean;
};

export type UpcomingPaymentKind = "card" | "mortgage" | "hoa" | "contribuciones" | "recurring";

export type { UpcomingPaymentDetailDto } from "./calendar.js";

/** One payment due (server `upcomingPayments.ts`). */
export type UpcomingPaymentItemDto = {
  key: string;
  kind: UpcomingPaymentKind;
  name: string;
  due_iso: string;
  due_kind: "by" | "on";
  /** What the row shows and the month's total counts (the mortgage: its cuota at the usual pace, else its minimum); null while the loan's page still asks for data the amount needs. */
  amount: Money | null;
  /** `amount` in the block's `unit`, at today's mid rate, to the unit's smallest coin. */
  amount_in_unit: number | null;
  /**
   * The mortgage cuota's minimum and maximum (each also in the block's `unit`), for the hover only:
   * never drawn as a range nor summed. Null for everything else.
   */
  bounds: { min: Money; max: Money; min_in_unit: number; max_in_unit: number } | null;
  /** No document states the amount yet. */
  estimated: boolean;
  overdue: boolean;
  /** Its last day is today or tomorrow (Chile day); null otherwise, an overdue one included. */
  due_soon: "today" | "tomorrow" | null;
  cuota: number | null;
  cuota_count: number | null;
  /** Gastos comunes: the month billed (YYYY-MM). */
  bill_month: string | null;
  card: CcUpcomingPaymentRowDto | null;
  /** What the occurrence is beyond its name, shown on hover (server `UpcomingPaymentDetail`). */
  detail: UpcomingPaymentDetailDto | null;
  /** A declared payment (work in progress). */
  wip: boolean;
  /** Where the label links (the account page, the place's real-estate expenses); null = plain text. */
  route_path: string | null;
};

/** An automatic declared payment's occurrence (server `AutomaticRecurringOccurrence`); not drawn by the panel. */
export type AutomaticRecurringDto = {
  key: string;
  recurring_payment_id: number;
  name: string;
  detail: string | null;
  frequency: "yearly" | "monthly";
  due_iso: string;
  status: "paid" | "covered" | "overdue" | "upcoming";
  amount: Money;
  estimated: boolean;
  matched_line: { ref: string; purchase_on: string; merchant: string | null; amount: Money; covers_through: string | null } | null;
};

/**
 * `upcoming_payments` on the dashboard page bundle: each bill as a money value in the currency it
 * is stated in (`amount`) and in the bundle's display unit (`*_in_unit`, at today's mid rate); a
 * month's `total` sums its bills in the display unit.
 */
/**
 * Money expected in, beside «Upcoming»'s payments (server `calendar/upcomingIncoming.ts`): a
 * calendar event of kind `arrival` or `salary` (the same key, day and amount as on the calendar).
 */
export interface UpcomingIncomingDto {
  key: string;
  kind: "arrival" | "salary";
  /** The day it is expected (ISO). */
  date: string;
  /** `late`: past its day and not arrived. */
  status: "upcoming" | "today" | "tomorrow" | "late";
  /** Where it comes from: the source account as the app names it (a dollar request or a sourceless one as it printed itself), or the employer. */
  name: string;
  amount: Money;
  amount_in_unit: number;
  /** `estimated`: the amount may still vary (a simulated salary, a retiro to the broker balance). */
  amount_certainty: "fixed" | "expected" | "estimated";
  date_certainty: "fixed" | "expected" | "estimated";
  route_path: string | null;
}

/**
 * What else the calendar has in a month that the tile shows beside its payments (server
 * `calendar/upcomingIncoming.ts`): a card's close (the bill so far, never in the month's total) and
 * goods on their way — the calendar's own events, with the same key and amount. A late delivery
 * (`status` «late», past its last informed day) keeps that day as its `date`; a range still running
 * reads on today.
 */
export type UpcomingNoteDto = CalendarEventDto & { kind: "card_close" | "delivery" };

/**
 * One mark on the tile's ruler (server `calendar/upcomingTimeline.ts`): what a day holds of one
 * kind, standing for the list rows (`row_keys`) the month lists draw for it. Positions are
 * fractions (0–1) of the ruler's width.
 */
export interface UpcomingTimelineTickDto {
  date: string;
  kind: "payment" | "incoming" | "close" | "delivery";
  /** The day's centre on the ruler. */
  at: number;
  /** A payment tick's height: the day's payments in the unit over the busiest day's (max = 1); null for any other kind. */
  ratio: number | null;
  /** Σ of the day's payments in the unit (payment ticks; null when one is not known), the day's money coming in (incoming ticks); null for a close and a delivery. */
  amount_in_unit: number | null;
  /** The keys of the month lists' rows this tick stands for (`items`, `incoming` and `notes` keys). */
  row_keys: string[];
  /** The tick of another kind on the same day sits beside it: 0 for the first, 1 for the second, … */
  stack: number;
  /** A row of the tick is due today or tomorrow (breathing dot), or null. */
  soon: "today" | "tomorrow" | null;
  /** A row of the tick is overdue or a delivery past its last day (reads in red). */
  late: boolean;
}

/** A range on the ruler: a promotion, or a delivery window of more than one day that is not late. */
export interface UpcomingTimelineLaneDto {
  /** The calendar event's key (a delivery's is its list row's key too). */
  key: string;
  kind: "promotion" | "delivery";
  name: string;
  /** `ongoing`: started before today, still valid; `future`: starts later. */
  state: "ongoing" | "future";
  /** The range's own first and last day (never clipped). */
  date: string;
  date_to: string;
  /** The bar, clipped to the ruler, as fractions of its width. */
  left: number;
  width: number;
  /** The range started before the ruler's first day. */
  clipped_start: boolean;
  /** The range goes on past the ruler's last day. */
  clipped_end: boolean;
  /** Which lane row (0-based) the bar sits on. */
  row: number;
  /** Days from today to the last day (0 = it ends today); the hover's «quedan N d». */
  days_left: number;
  /** Days from today to the first day for a `future` range; null when it is ongoing. */
  starts_in_days: number | null;
  /** A promotion's bank page (opens in a new tab), a delivery's route; null when there is none. */
  route_path: string | null;
  /** `route_path` is an address outside the app. */
  external: boolean;
}

/**
 * The tile's ruler over the two months its lists show (server `calendar/upcomingTimeline.ts`), every
 * position and height already computed: the client only draws. `lanes` are at most three (the
 * ongoing ones first); `more_lanes` counts the rest, which the calendar page shows.
 */
export interface UpcomingTimelineWindowDto {
  /** First and last day of the ruler (ISO), and how many days it has. */
  first: string;
  last: string;
  days: number;
  /** Chile today and its centre on the ruler; null when today is before the ruler. */
  today: string;
  today_at: number | null;
  /** The month blocks: where each starts and how wide it is. */
  months: { month: string; left: number; width: number }[];
  /** The weekend runs to tint. */
  weekends: { left: number; width: number }[];
  /**
   * The holidays on the ruler, one entry per day: its centre and, in the calendar order (Chile, NYSE,
   * US banks), each of the person's calendars closed that day with its name key (`calendar.holidays.<key>`).
   */
  holidays: { date: string; at: number; calendars: { calendar: HolidayDisplayCalendar; key: string }[] }[];
  /** Day-of-month marks (the 1st, 8th, 15th and 22nd of each month). */
  axis: { date: string; at: number }[];
  ticks: UpcomingTimelineTickDto[];
  lanes: UpcomingTimelineLaneDto[];
  /** How many lane rows the lanes use (0 when no range is on the ruler). */
  lane_rows: number;
  /** Ranges beyond the three drawn. */
  more_lanes: number;
}

export interface UpcomingTimelineDto extends UpcomingTimelineWindowDto {
  /**
   * How many of the block's `months`, from the first, the home tile lists under the ruler: every
   * month the ruler reaches (so each tick names a listed row), and at least the first two.
   */
  list_months: number;
  /**
   * The same ruler run some days longer, its positions fractions of that longer width: the grid
   * (`--ruler-style: grid`) draws as many of its days as fit, never fewer than `days`.
   */
  extended: UpcomingTimelineWindowDto;
}

export type UpcomingPaymentsDto = {
  /** `DTO_SCHEMA_VERSIONS.upcoming_payments`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["upcoming_payments"];
  /** The display unit of the `*_in_unit` figures and of each month's `total`. */
  unit: DisplayUnitCode;
  /** `not_synced` while no UF is on file: what is priced in UF (mortgage cuotas, contribuciones, payments declared in UF) is not listed. */
  uf_status: "ok" | "not_synced";
  /**
   * Pay months with something due within the server's horizon, oldest first; empty = nothing to
   * show. `total`: Σ of the items' `amount_in_unit`, in `unit` (what is due; `incoming` is never in it); null when one of them is not known.
   * `incoming`: money expected in that month (arrivals still pending, the month in progress'
   * expected salary), as the calendar builds them; a late one sits in the current month.
   */
  months: {
    pay_month: string;
    total: number | null;
    items: UpcomingPaymentItemDto[];
    incoming: UpcomingIncomingDto[];
    /** The month's card closes and deliveries (a late delivery sits in the current month, first). */
    notes: UpcomingNoteDto[];
    /**
     * Every row of the month in the order to draw them, payments, money coming in and notes
     * together: an overdue payment or a late arrival first, then by day — money in, then payments,
     * then notes on one day. Each names its row in `items`, `incoming` or `notes` by key.
     */
    order: { kind: "payment" | "incoming" | "note"; key: string }[];
  }[];
  /**
   * Open deliveries nobody dated yet (a shipping mail with no day): listed apart, above the months,
   * in no month, on no day and not on the ruler; never money.
   */
  undated: UpcomingNoteDto[];
  /** Automatic declared payments and their occurrences in the window (never in `months`). */
  automatic_recurring: AutomaticRecurringDto[];
  /** The ruler above the month lists: its days' rows as ticks, the ranges as lanes, and how many months the tile lists. */
  timeline: UpcomingTimelineDto;
};

/** A feed-typed cuota purchase still waiting for its count (server `pendingCuotaPurchaseLines`). */
export interface CcPendingCuotaPurchaseDto {
  statement_line_id: number;
  merchant: string | null;
  /** Purchase date (ISO). */
  purchase_date: string;
  /** Full principal, in the card's billing currency. */
  amount: number;
  kind: CcCuotaPurchaseKind;
  /** Facturación whose open bucket holds the line (`YYYY-MM`). */
  billing_month: string;
}

export interface CcFacturacionDto {
  billing_month: string;
  /** On a group's row (several cards), the last of its cards' closes of the month; `pay_by` the first of their pay-bys. */
  close_date: string;
  close_date_iso: string;
  pay_by: string | null;
  pay_by_iso: string | null;
  /** The statement's printed PAGAR HASTA, or derived from the close while no statement prints it. */
  pay_by_source: "statement" | "derived" | null;
  /**
   * What the facturación billed per stream of the card (docs/history/card-statement-streams-plan.md §B), the
   * frame stream (`billing_currency`) first and always present, then every other stream that has
   * anything in this row (a figure, or the rate the row shows it at). Σ `billing_amount` = `facturado_total`; Σ each stream's `cuota_a_pagar` in
   * the frame (at its `rate`) = `cuota_a_pagar`. In a group payload the first stream is every member's
   * frame stream converted into the group's unit (a member's stream in that unit is part of it, at its
   * own figures), and each member's totals in the unit are the sum of its streams' amounts in the unit,
   * so Σ `billing_amount` = `facturado_total` there too.
   */
  streams: CcFacturacionStreamDto[];
  /** Every stream's facturado in the frame (Σ `streams[].billing_amount`). */
  facturado_total: number | null;
  /** Closed, and its statement in the frame (a group: a member's) is not on file: the figures are the part known. */
  facturado_incomplete?: true;
  /** Every stream's billed cuotas in the frame. */
  cuota_a_pagar: number | null;
  /**
   * Statement-frame installment debt of this facturación: cuotas not yet billed after its close,
   * what the statement prints as «saldo capital cuotas».
   */
  deuda_en_cuotas: number | null;
  /** True before PDF close — facturado includes únicos + cuota a pagar. */
  is_open_month: boolean;
  /** Closed at the bank, statement pending: facturado is the bank's total or the app's estimate. */
  is_provisional_close: boolean;
  /**
   * A cycle after the open facturación that already holds purchases: on a Santander close day the
   * closing facturación is still the open one while a purchase dated that day bills the next. Not
   * open and not closed; from the day after the close it is the open facturación.
   */
  is_next_cycle: boolean;
  close_date_source: CcCloseSource;
  /** Provisional month with the bank's total: what the app had estimated for it. */
  provisional_estimate_total: number | null;
}

/**
 * One stream of a facturación (a card currency, docs/history/card-statement-streams-plan.md §B): every stream,
 * the frame's included, is this object. `facturado`, `cuota_a_pagar` and `deuda_en_cuotas` are in the
 * stream's `currency`; `billing_amount` is its facturado in the payload's `billing_currency`.
 */
export interface CcFacturacionStreamDto {
  currency: string;
  /** What it billed (its cuotas included). Null on a closed month with no statement in the currency; an open cycle that billed none reads 0. */
  facturado: number | null;
  /** The plan cuotas this facturación bills in the stream; null when it bills none. */
  cuota_a_pagar: number | null;
  /** The stream's plan cuotas not yet billed after this facturación's close; null on a stream without plans (or a card without a plan ledger). */
  deuda_en_cuotas: number | null;
  /** `facturado` in the billing currency, as the row counts it (the frame stream: `facturado` itself). */
  billing_amount: number | null;
  /**
   * Billing-currency units per unit of the stream at which its figures show: the rate paid, today's
   * while unpaid, else the pay-by − 1 debt rate. Null on the frame stream (never converted) and on a
   * stream no rate applies to.
   */
  rate: number | null;
  rate_source: "paid" | "pay_by" | "live" | null;
}

export interface CreditCardBillingConfigDto {
  billing_cycle_start_day: number;
  billing_cycle_end_day: number | null;
}

export interface CcInstallmentPurchaseComputed {
  purchase_id: string;
  purchase_db_id?: number;
  /** The user may delete the plan: one typed or converted by hand, never one a statement or the card feed states. */
  can_delete?: boolean;
  origin: DataOrigin;
  /** @deprecated Use `origin`. */
  purchase_source?: "pdf" | "manual";
  label: string;
  /** The plan's currency (its statement's): `principal`, `cuota`, `remaining_principal`, `upcoming_cuota` and its cuota progress are in it. */
  currency: string;
  principal: number;
  installment_count: number;
  installments_paid: number;
  cuota: number;
  first_due_month: string;
  purchase_month: string | null;
  /** Purchase date (YYYY-MM-DD; DB ledger only). */
  purchase_date?: string;
  /** Facturación month the purchase falls into: the bank's cycle containing the purchase date. */
  purchase_billing_month?: string | null;
  remaining_installments: number;
  remaining_principal: number;
  next_due_month: string | null;
  next_installment_index: number | null;
  /** YYYY-MM from last payment row (DB) or schedule (CSV). */
  last_paid_month: string | null;
  upcoming_cuota: number;
  /** The plan cuota by cuota for the progress bar (DB source only; null without a schedule). */
  cuota_progress?: CcCuotaProgress | null;
  /** «Compras activas» money bar (active plans with a schedule only; null otherwise). */
  money_bar?: CcMoneyBar | null;
  /** The `installment-h:` key the plan's expense lines carry; its note is written under it (card page only). */
  expense_purchase_key?: string;
  purchase_notes?: string;
  /** The receipt link its expense lines show. */
  payment_receipt?: PaymentReceipt;
  /** The name its expense lines show (the plan's label when it has none), and the bank's text behind it (ⓘ only). */
  name: ShownName;
  name_detail?: ShownNameDetail;
  link_label?: ExpenseLinkLabel;
}

export interface CcCuotaProgressCuota {
  /** 1-based cuota number. */
  index: number;
  /** Facturación that billed it, or will. */
  billing_month: string;
  /** ISO pay-by of the statement that billed it; null until one prints it. */
  pay_by_date: string | null;
  /** ISO close of the statement that billed it; null until one prints it. */
  statement_date: string | null;
  amount: number;
  status: "paid" | "billed" | "pending";
}

/**
 * An active plan's money bar: its printed total as a share of the list's largest plan (that plan
 * fills the bar), and the share of its own total already paid (the bar's fill).
 */
export interface CcMoneyBar {
  share_of_largest: number;
  /** Shares of the plan's own total: paid cuotas, then billed (facturado) but unpaid ones. */
  paid_share: number;
  billed_share: number;
}

export interface CcCuotaProgress {
  /** Σ printed cuotas = paid + billed + pending. */
  total: number;
  paid: number;
  billed: number;
  pending: number;
  paid_count: number;
  cuotas: CcCuotaProgressCuota[];
}

export interface CcInstallmentMonthBreakdown {
  purchase_id: string;
  label: string;
  installment_index: number;
  installment_count: number;
  amount: number;
}

export interface CcInstallmentMonthRow {
  /** Facturación (statement) month — the close that bills these cuotas. */
  month: string;
  total: number;
  breakdown: CcInstallmentMonthBreakdown[];
  /** Statement PAGAR HASTA when closed; derived from the close by the issuer's rule for open/projected. */
  pay_by_date: string;
  /** Plan debt remaining after this facturación's cuotas are paid (last row = 0), in the payload's `billing_currency`. */
  debt_after: number;
}

/**
 * Server-chosen explanatory copy for the installments meta, resolved via t() at render.
 * The literal union doubles as the key registration for i18n/keyIntegrity.test.ts.
 */
export type CcPayByRuleI18nKey =
  | "account.creditCard.payByRule.ledger"
  | "account.creditCard.payByRule.statementsOnly";

export interface AccountCcInstallmentsMeta {
  installment_purchase_count?: number;
  installment_payment_count?: number;
  pay_by_rule_i18n_key?: CcPayByRuleI18nKey;
}

export interface CcInstallmentHistoryMonthPoint {
  month: string;
  remaining_balance: number;
  installment_payments: number;
  /** Ledger historial only when `has_installment_ledger`. */
  ledger_remaining_installments?: number;
}

/**
 * One facturación's stacked bar (server-built), in the card's billing currency (a group's: its
 * display unit): every stream's cuotas, the rest of the frame stream's facturado and the other
 * streams' facturado less their cuotas (each also in its own currency, for the tooltip); the three
 * add up to `facturado_total`.
 */
export type CcFacturadoBarSegments = {
  /** «Billed (cuotas)»: every stream's cuotas in the billing currency — a future month's: what the plans will bill. */
  facturado_cuotas: number | null;
  /** «Billed»: the frame stream's facturado minus its own cuotas (negative when credits outweigh it). */
  facturado_rest: number | null;
  /** «Billed in other currencies»: the other streams' facturado less their cuotas, in the billing currency… */
  other_streams_total: number | null;
  /** …and each stream's amount in its currency, for the tooltip (null: nothing billed in another stream). */
  other_streams: { currency: string; amount: number }[] | null;
  facturado_total: number | null;
  /** A statement of the month is not on file: the figures are the part known. */
  facturado_incomplete?: true;
};

/**
 * One point in the server-built dense Historial chart series (day mode: `month` = ISO date), in the
 * payload's `billing_currency`: «deuda en cuotas» (`cupo_en_cuotas`, the plan-debt walk) and
 * «saldo total» (`balance_total`, the owed walk valued in that currency) on the month's last day.
 */
export type CcHistorialChartPoint = CcFacturadoBarSegments & {
  month: string;
  cupo_en_cuotas: number | null;
  balance_total: number | null;
};

export interface CcProxyFacturacionAggregate {
  billing_month: string;
  by_ticker: Record<string, {
    total_gain: number;
    /** Null when the facturación floated no money: a gain of 0 with no base (the open cycle before its first purchase). */
    blended_return_pct: number | null;
    projected: boolean;
  }>;
}

export interface CcCupoSnapshotDto {
  total: number | null;
  used: number | null;
  /** `total − used` when both are known, else null (an unconfigured cupo is not 0). */
  available: number | null;
  /** Billing month whose balance is `used` (open month, else latest closed statement). */
  billing_month: string | null;
}

/**
 * A card's billing frame. Every money figure of the response and of the types it carries
 * (facturaciones, the month detail, cuota plans, the historial chart, the cupo) is in
 * `billing_currency` — the currency the card's statements total in — unless the field names
 * its own currency (`facturaciones[].streams[]`, `by_currency[]`, a purchase's `currency`).
 */
export interface AccountCcInstallmentsResponse {
  account_id: number;
  /** The currency of the card's billing frame (lowercase code). */
  billing_currency: string;
  has_installment_ledger: boolean;
  has_imported_statements: boolean;
  meta: AccountCcInstallmentsMeta | null;
  purchases: CcInstallmentPurchaseComputed[];
  /** The largest cuota count among `purchases`: every cuota bar of the list shares its segment width (0: none). */
  active_purchases_max_installments: number;
  /** Compras en cuotas ya liquidadas (restan 0 y saldo 0). */
  purchases_completed: CcInstallmentPurchaseComputed[];
  /** Hidden from cuotas tables because they were cancelled/reimbursed by later credit notes. */
  hidden_cancelled_purchases?: CcInstallmentPurchaseComputed[];
  months: CcInstallmentMonthRow[];
  /**
   * «Cuotas por facturación» per stream, each natively in its `currency` (docs/history/card-statement-streams-plan.md §B):
   * the frame stream first, then every other stream with cuotas ahead; `months` is their sum in the frame.
   * Empty with no cuotas ahead.
   */
  by_currency: { currency: string; months: CcInstallmentMonthRow[] }[];
  totals: {
    /** Null while the card's debt is not known (`DashboardAccountRow.owed_unknown`). */
    total_remaining_principal: number | null;
    next_calendar_month_total: number | null;
    next_calendar_month: string | null;
  };
  /** End-of-month outstanding installment principal vs cuotas pagadas (ledger import). */
  installment_history_months?: CcInstallmentHistoryMonthPoint[];
  billing_detail_by_month?: CcBillingDetailMonthDto[];
  facturaciones?: CcFacturacionDto[];
  billing_config?: CreditCardBillingConfigDto;
  /** Credit line snapshot for the summary cards (server-computed: config cupo, open-month balance, difference). */
  cupo?: CcCupoSnapshotDto;
  /** Feed-typed cuota purchases still waiting for their count — the card page asks for it. */
  pending_cuota_purchases?: CcPendingCuotaPurchaseDto[];
  /** Open facturación month for manual / web-paste (`YYYY-MM`). */
  open_billing_month?: string | null;
  /** Distinct physical card numbers billed on this master (titular first). */
  associated_card_last4s?: string[];
  /** Dense Historial chart series — interior month gaps filled with nulls. Built server-side. */
  historial_chart?: CcHistorialChartPoint[];
  /** The days no statement of the card (or of one of the group's) answers for; absent when there is none. */
  statement_gaps?: StatementGapSpanDto[];
  /** Tracked tickers for proxy earnings computation. */
  proxy_tickers?: string[];
  /** Per-facturación aggregated proxy earnings (installments + normal purchases). */
  facturacion_proxy?: CcProxyFacturacionAggregate[];
  /**
   * The card page's «at a glance» block (server `ccGlance.ts`), card page only: null when the card
   * has no open facturación (it stopped billing).
   */
  glance?: CcGlanceDto | null;
}

/** An amount in its own currency (`currency`: lowercase code). */
export type CcGlanceAmountDto = { currency: string; amount: number };

/** One segment of the billing currency's cupo bar, left to right. */
export type CcGlanceSegmentDto = {
  /**
   * `previous`: the previous facturación's unpaid part; `purchases`: the open cycle's (on a close day
   * also the next cycle's, its own month); `cuotas`: one billing month's plan cuotas.
   */
  kind: "previous" | "purchases" | "cuotas";
  /** The facturación it belongs to (`YYYY-MM`). */
  billing_month: string;
  amount: number;
  /** Its width on the bar (fraction of the bar). */
  share: number;
};

/** One currency side of the card's cupo. */
export type CcGlanceSideDto = {
  currency: string;
  /** What the card uses of its cupo in this currency. */
  used: number;
  /** The configured cupo; null when none is configured. */
  total: number | null;
  /** `total − used`; null without a configured cupo. */
  free: number | null;
  /** `used` as a fraction of the bar. */
  used_share: number;
  /** The side's segments in its currency (they add up to `used`); null on a side with neither cuotas nor purchases of its own. */
  segments: CcGlanceSegmentDto[] | null;
  /** Billing currency only: the bracket over the open facturación's segments; `amount` null on a single-currency card. */
  bracket: { start_share: number; share: number; amount: number | null } | null;
};

/** The credit-card page's «at a glance» block: everything in it decided by the server. */
export type CcGlanceDto = {
  billing_currency: string;
  open: {
    billing_month: string;
    /** In the billing currency, non-frame amounts at their rate. */
    total: number;
    /** Per currency side, billing currency first. */
    amounts: CcGlanceAmountDto[];
    close_iso: string;
    /** Calendar days from today (Chile) to the close. */
    days_to_close: number;
  };
  /** The last closed facturación; null when none has closed. */
  previous: {
    billing_month: string;
    /** In the billing currency. */
    total: number;
    /** Its statement in the billing currency is not on file: `total` and `owed` are the part known, and `paid` is about that part. */
    incomplete?: true;
    paid: boolean;
    /** What it still owes per currency (owed currencies only, billing first); empty when paid. */
    owed: CcGlanceAmountDto[];
    pay_by_iso: string;
    /** Calendar days from today (Chile) to the pay-by; negative when overdue. */
    days_to_pay_by: number;
    is_provisional_close: boolean;
  } | null;
  /** Billing currency first. */
  sides: CcGlanceSideDto[];
  /** Σ of the sides' used in the billing currency at today's rate; null on a single-currency card. */
  total_owed: number | null;
};

/** A dated event on a card's lane: the open facturación's close, or a pay-by. */
export type CcGroupLaneEventDto = {
  kind: "close" | "pay_by";
  /** The facturación it belongs to (`YYYY-MM`). */
  billing_month: string;
  iso: string;
  /** Calendar days from today (Chile); negative when a pay-by is overdue. */
  days: number;
  /** Where it sits on the lanes' shared date axis (0 = axis start, 1 = axis end). */
  share: number;
  /**
   * In the card's billing currency: a close, the bill so far; a pay-by, what that facturación still
   * owes («Upcoming»'s row: the open bill net of the credits and overpayment the closed one carries).
   */
  amount: number;
  /** An open bill's pay-by: the amount is what it holds so far, not yet billed. */
  estimate: boolean;
};

/**
 * The next payment of a card or of the group: the earliest pay-by still owing (an overdue one
 * first). Its `amount` is in the card's billing currency on a lane, in the response's `unit` on
 * the total row (today's mid rate).
 */
export type CcGroupNextPaymentDto = {
  account_id: number;
  billing_month: string;
  pay_by_iso: string;
  days: number;
  /** What it still owes («Upcoming»'s row). */
  amount: number;
  /** The open bill's estimate (the last closed one is paid). */
  estimate: boolean;
};

/**
 * One card's lane on the credit-card group page. Every figure is in the card's own
 * `billing_currency` (the same in every display unit), except `owed_in_unit`.
 */
export type CcGroupLaneCardDto = {
  account_id: number;
  name: string;
  color_rgb: string;
  /** The card's billing frame (its payload's `billing_currency`). */
  billing_currency: string;
  /**
   * What the card owes per currency, billing currency first, another currency only when it owes
   * something in it (the card page's cupo used per side).
   */
  owed: CcGlanceAmountDto[];
  /** `owed` in the billing currency, other currencies at today's debt rate. */
  owed_total: number;
  /**
   * The lane's `owed` sides each converted into the response's `unit` at today's debt-side rate
   * (asset side for a side in credit) and summed, rounded to the unit's coin (the figure the
   * Liabilities glance totals the cards with); null when the unit is the billing currency
   * (`owed_total` says it).
   */
  owed_in_unit: number | null;
  /** The last closed facturación: its month and whether it is paid; null when none has closed. */
  previous: { billing_month: string; paid: boolean } | null;
  /** Plan cuotas not yet billed by a closed facturación (the cupo bar's cuota segments). */
  cuotas_ahead: number;
  /** Billing currency cupo: used over the configured total; null without one. */
  cupo: { used: number; total: number; used_share: number } | null;
  /** Null when the card owes nothing on any facturación (an idle card). */
  next_payment: CcGroupNextPaymentDto | null;
  /** Events inside the axis window, by date. */
  events: CcGroupLaneEventDto[];
};

/** One pay month of «Upcoming payments»: what each card pays in it. */
export type CcGroupUpcomingMonthDto = {
  /** The month the payment falls due (`YYYY-MM`); an overdue bill is due now, in the current month. */
  month: string;
  /** Σ of `by_card[].amount_in_unit`, in the response's `unit`. */
  total: number;
  /**
   * `billed`: a closed facturación still owing; `open`: what the open bill owes so far (a next-cycle
   * bill on a close day: its purchases); `cuotas`: the full cuotas (interest included) a later
   * facturación will bill, the card's «Cuotas por facturación» row. `amount` in the card's
   * `currency` (its billing currency), `amount_in_unit` in the response's `unit` (today's mid rate).
   */
  parts: { account_id: number; kind: "billed" | "open" | "cuotas"; amount: number; currency: string; amount_in_unit: number }[];
  /**
   * Each card's amount in the month (its parts summed), in the parts' card order, in its own
   * `currency` and in the response's `unit` (today's mid rate); `estimate` when it holds an open bill.
   */
  by_card: { account_id: number; amount: number; currency: string; amount_in_unit: number; estimate: boolean }[];
};

/**
 * `GET /api/portfolio-groups/:slug/cc-lanes?unit=` — the credit-card group page's lanes and its
 * upcoming payments chart (server `ccGroupLanes.ts`), every card figure from the card's glance in
 * that card's billing currency; what sums across cards (the total row, each month's total) is in
 * `unit`.
 */
export type CcGroupLanesResponse = {
  /** The display unit of the total row and the month totals. */
  unit: string;
  today_iso: string;
  /** The shared date axis: today to `end_iso`; `ticks` every two weeks from today. */
  axis: { start_iso: string; end_iso: string; days: number; today_share: number; ticks: { iso: string; share: number }[] };
  total: {
    /** What the cards owe per currency, summed natively (billing currencies first). */
    owed: CcGlanceAmountDto[];
    /** In `unit`: each card's `owed_total` when its billing currency is the unit, else its `owed_in_unit`. */
    owed_total: number;
    /** In `unit`: each card's `cuotas_ahead` at today's mid rate. */
    cuotas_ahead: number;
    /** In `unit` (each card's at today's mid rate); null when a card has none configured. */
    cupo: { used: number; total: number; used_share: number } | null;
    /** The earliest card's next payment, its amount in `unit`. */
    next_payment: CcGroupNextPaymentDto | null;
  };
  /** Cards by their next payment's date (idle cards last). */
  cards: CcGroupLaneCardDto[];
  upcoming_months: CcGroupUpcomingMonthDto[];
  /** Cards whose debt is not known (`DashboardAccountRow.owed_unknown`), in no sum. Absent when there is none. */
  owed_unknown?: ({ account_id: number; name: string } & CardOwedUnknownDto)[];
};

/** A card's cupo in one currency (`currency`: a `currencies` code); null when none is configured. */
export type CcCupoEntry = { currency: string; value: number | null };

/** `GET /api/accounts/:id/credit-card-config` — editable `credit_card_account_config` row. */
export type CreditCardAccountConfigDto = {
  account_id: number;
  card_last4: string | null;
  billing_cycle_start_day: number;
  /** Raw column value; billing math treats null as day 20. */
  billing_cycle_end_day: number | null;
  cupo: CcCupoEntry[];
};

export type CreditCardConfigPatchBody = {
  billing_cycle_start_day?: number;
  billing_cycle_end_day?: number | null;
  cupo?: CcCupoEntry[];
};

/**
 * `GET /api/portfolio-groups/:slug/cc-ledger?unit=` — the CC masters of a Pasivos group merged:
 * each member's figures converted from its billing currency into `unit` before they are summed,
 * so `billing_currency` (the currency every figure is in) equals `unit`.
 */
export type PortfolioGroupCcLedgerResponse = AccountCcInstallmentsResponse & {
  /** The display unit the figures were converted into (= `billing_currency`). */
  unit: string;
};

/** `GET /api/portfolio-groups/:slug/mortgage-ledger` — mortgage sheet for liabilities groups. */
export type PortfolioGroupMortgageLedgerResponse = AccountMortgageLedgerResponse;

/** Why no check verified a card statement on file (`cc_statement_verifications.unverified_kind`). */
export type StatementUnverifiedKind = "no_printed_total" | "scan_misses_figure" | "figures_not_reproduced" | "successor_differs";

/** A card statement on file no check verified, and the person's acceptance of it (server `cards/statementAcceptance.ts`). */
export type CardUnverifiedStatementDto = {
  statement_id: number;
  account_id: number;
  /** The statement's document (file name or source). */
  statement: string;
  card_last4: string | null;
  currency: string;
  billing_month: string;
  kind: StatementUnverifiedKind;
  /** Whether a person may accept it: only one nothing contradicts, not one whose figures disagree. */
  can_accept: boolean;
  /** The reading left out a figure or lines, by its own figures: not acceptable until a person completes the lines. */
  reading_incomplete: boolean;
  /** The check's own words, printed figure against parsed one where it has them. */
  reason: string;
  /** What the reading found printed, in the statement's currency; null for a figure it did not find. */
  printed_opening: number | null;
  printed_billed: number | null;
  /** The net of its lines on file, payments and credits subtracted (not the billed total), and how many are on file. */
  parsed_net: number;
  parsed_lines: number;
  /** Names what is shown here: an acceptance sends it back, and is refused when the statement changed since. */
  basis: string;
  /** `stands` false: the statement changed after it was accepted, so it is listed again. */
  acceptance: { accepted_at: string; stands: boolean } | null;
};

/** `GET /api/accounts/:id/cc-unverified-statements`, and what accepting one or taking it back answers. */
export type CardUnverifiedStatementsResponse = { statements: CardUnverifiedStatementDto[] };
