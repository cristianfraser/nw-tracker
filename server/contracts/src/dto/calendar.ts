import type { DTO_SCHEMA_VERSIONS } from "./schemaVersions.js";
import type { DisplayUnitCode } from "./core.js";
import type { HolidayDisplayCalendar } from "../holidayNames.js";
import type { Money } from "./flows.js";
import type { ShipmentStage } from "../kinds/shipmentTracking.js";
import type { CarrierSlug, TrackingReader } from "../kinds/purchaseShipments.js";

/**
 * What an upcoming payment is beyond its name, as «Upcoming» and the calendar read it (the
 * facturación month, a cuota, a bill's month, a declared payment's text). Here, not with the card
 * DTOs (which re-export it), so the tile's DTO can name calendar events without an import cycle.
 */
export type UpcomingPaymentDetailDto =
  | { kind: "billing_month"; month: string }
  | { kind: "cuota"; n: number; count: number | null }
  | { kind: "bill_month"; month: string }
  | { kind: "text"; text: string };

/**
 * What a calendar event is (server `calendar/calendarEvents.ts`, the only place events are made;
 * docs/calendar-plan.md §2.1). `document` is reserved for a later phase.
 */
export type CalendarEventKind =
  /** A facturación's pay-by, what it still owes. */
  | "card_payment"
  /** A facturación's close; amount = the bill so far (a later one: its scheduled cuotas, detail `cuotas_only`), not a payment. */
  | "card_close"
  | "mortgage"
  /** Gastos comunes, contribuciones (a utility bill later). */
  | "bill"
  /** A declared payment listed until a line pays it (`recurring_payments`, manual). */
  | "declared_payment"
  /** A declared payment the card charges by itself (inside the card's bill already). */
  | "automatic_charge"
  /** An income regime's expected pay. */
  | "salary"
  /** Money requested and not landed yet. */
  | "arrival"
  /** Goods bought online expected that day (a shipment; never money). */
  | "delivery"
  /** A bank's «N cuotas sin interés en todo» promotion: a range, never money (`card_promotions`). */
  | "promotion"
  | "document";

/**
 * How sure a date or an amount is: `fixed` a document states it; `expected` someone promised it
 * or a rule the app holds says it; `estimated` the app worked it out.
 */
export type CalendarCertainty = "fixed" | "expected" | "estimated";

/**
 * `overdue`: a payment unpaid past its date; `late`: money expected in that has not arrived;
 * `paid`: a payment made, on the day it was made; `done`: something else that happened on its day —
 * a salary or an arrival that landed (`direction: "in"`), a card close, a delivery (`"none"`). Both
 * the month in progress only (docs/calendar-plan.md §2.8).
 */
export type CalendarEventStatus = "upcoming" | "today" | "tomorrow" | "overdue" | "late" | "paid" | "done";

/** What an event is beyond its name: «Upcoming»'s details, plus the salary's and an arrival's. */
export type CalendarEventDetail =
  | UpcomingPaymentDetailDto
  /** The pay day of a later month: its amount is not projected. */
  | { kind: "pay_day" }
  /**
   * A later facturación (after the open one) of a card, on its pay-by (`card_payment`) or its close
   * (`card_close`): the amount is only the cuotas already scheduled to bill in it (`month`, its
   * billing month), a floor, since its purchases are not known yet.
   */
  | { kind: "cuotas_only"; month: string }
  /** The month in progress' simulated salary: the days of the month it pays (30 = a full month). */
  | { kind: "salary"; /** The days a Chilean payslip pays (30 = a full month); null for a US biweekly pay. */ days_paid: number | null }
  /** `from_label`: the source account by its app name; the label the source printed for a broker cash account or no source account. */
  | { kind: "arrival"; from_label: string }
  /**
   * A shipment: what is in it, the day before its date last moved (`previous_date`, «was …»), and
   * where it stands —
   * `unconfirmed` two days past its last day with no delivered signal (muted, listed until closed),
   * `delivered` on the day it arrived (`previous_date`: the day it was last expected, when another).
   * `dated` false: nobody stated a day yet — the event is listed in the payload's `undated`, on no
   * day (its `date` is the day it was listed, today).
   * What the carrier says: `stage` where the goods stand (null: no carrier said; `delivered` on a
   * delivered day), `last_event` its latest event (instant ISO UTC, city or null; the row prints its
   * age at render), `stale` when that event is 4 Chile days old or more (the carrier went quiet).
   */
  | {
      kind: "delivery";
      label: string;
      previous_date: string | null;
      status: "expected" | "in_transit" | "unconfirmed" | "delivered";
      dated: boolean;
      stage: ShipmentStage | null;
      last_event: { at: string; place: string | null } | null;
      stale: boolean;
      /** Who reads it: its carrier and number as stored, and whether the app tracks it; null once delivered. */
      tracking: ShipmentTrackingDto | null;
    }
  /** A promotion: the bank (named by the client's i18n) and the number of cuotas; the event's name is the title as the page printed it. */
  | { kind: "promotion"; issuer: "santander"; installments: number };

export type CalendarEventSourceType =
  | "upcoming_payment"
  | "card_facturacion"
  /** A later facturación's scheduled cuotas («Cuotas por facturación»). */
  | "card_cuota_schedule"
  | "income_projection"
  /** A payslip on file linked to the credit that paid it. */
  | "payslip"
  | "income_regime"
  | "pending_arrival"
  | "shipment"
  /** `card_promotions.id`. */
  | "card_promotion"
  | "document_coverage"
  /** A payment on file: a card's payment line or header, a loan payment, a place's bill, a declared payment's line. */
  | "payment_made";

export interface CalendarEventDto {
  /** Stable: «Upcoming»'s key for a payment, else `<kind>|<source ids>`. */
  key: string;
  kind: CalendarEventKind;
  /** The ISO day the event is for (an overdue payment keeps its own day; the payload places it on today). A range's true first day, never clipped. */
  date: string;
  /** The last ISO day of a range (a delivery window, a promotion); = `date` for a one-day event. */
  date_to: string;
  /** A range that started before today (Chile) and is still valid today; false for a one-day event. */
  ongoing: boolean;
  /** A day it happens, or a deadline. */
  date_kind: "on" | "by";
  date_certainty: CalendarCertainty;
  /** Money leaving, arriving, or neither. */
  direction: "out" | "in" | "none";
  /** In its own currency (a card's: its billing frame); null for a holiday or a pay day alone. */
  amount: Money | null;
  /** `amount` in the payload's unit at today's mid, each currency a card owes converted on its own, to the unit's coin. */
  amount_in_unit: number | null;
  amount_certainty: CalendarCertainty | null;
  /** False: a card close, an automatic charge, a holiday, an amountless pay day, a payment made. */
  counts_in_totals: boolean;
  status: CalendarEventStatus;
  /** The card, place, employer or declared payment; a holiday's name key (`calendar.holidays.<name>`). */
  name: string;
  detail: CalendarEventDetail | null;
  route_path: string | null;
  /**
   * The colour that marks the event on the month grid and its line («r, g, b»): its account's — the
   * card, the loan, the account an arrival lands in —, a bill's place's (its property account's
   * when owned, else a stable one), a declared payment's own stable one; null for a salary (the
   * client's income-kind colour) and a delivery (neutral).
   */
  color_rgb: string | null;
  source: { type: CalendarEventSourceType; ref: string };
}

/**
 * An event that spans days (`date_to` after `date`): carried once by its month, clipped to it, and
 * drawn as a band on each day it covers (`CalendarDayDto.range_keys`). A promotion is only here;
 * a delivery window keeps its list row on the days too.
 */
export interface CalendarRangeDto {
  /** The event's key. */
  key: string;
  event: CalendarEventDto;
  /** The first and last day of the range inside the month (YYYY-MM-DD). */
  shown_from: string;
  shown_to: string;
}

export interface CalendarDayDto {
  date: string;
  /** ISO weekday, Monday first. */
  weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  /** A Chile bank day (not a weekend, not a Chilean holiday): whatever calendars `holidays` lists. */
  bank_day: boolean;
  /** The holidays of the day, one per calendar the person shows (Chile, NYSE, US banks, in that order), each with its name key (`calendar.holidays.<key>`); empty on any other day. */
  holidays: { calendar: HolidayDisplayCalendar; key: string }[];
  /** Σ `amount_in_unit` of the day's events that count, money out and money in, in the unit; money out is null when a payment's amount is not known. */
  out_total: number | null;
  in_total: number;
  /** The keys of the month's `ranges` covering this day. */
  range_keys: string[];
  /** Overdue and late first, then money in, then by kind and name, payments made last. A holiday is the day's `holiday`, not an event here. */
  events: CalendarEventDto[];
}

export interface CalendarMonthDto {
  /** YYYY-MM. */
  month: string;
  out_total: number | null;
  in_total: number;
  /** Σ `amount_in_unit` of the month's payments made (status `paid`); 0 for every month but the one in progress. */
  paid_total: number;
  /** Every day of the month (the grid needs no date maths). */
  days: CalendarDayDto[];
  /** The ranges overlapping the month (by date, then key), each clipped to it. */
  ranges: CalendarRangeDto[];
}

/**
 * `GET /api/calendar?unit=&from=YYYY-MM&months=1..12` (default: the current month, 6 months, the
 * «Upcoming» horizon): what is coming up, by date. A past day carries its holiday, the
 * payments made on it and what else happened on it (the month in progress: a paid item leaves
 * «Upcoming», not the calendar); an overdue payment and a late arrival sit on today.
 */
export interface CalendarDto {
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["calendar"];
  unit: DisplayUnitCode;
  /** Chile today (YYYY-MM-DD). */
  today: string;
  months: CalendarMonthDto[];
  /** The holiday calendars the person shows, in the display order (the legend lists them; every day's `holidays` is among them). */
  holiday_calendars: HolidayDisplayCalendar[];
  /** Today and the six days after it (within the window): Σ of those days' totals, in the unit. */
  next_seven_days: { out_total: number | null; in_total: number };
  /** Unpaid past their date (also on today's day). */
  overdue: CalendarEventDto[];
  /** Open deliveries nobody dated yet: on no day, listed apart above the months (never money). */
  undated: CalendarEventDto[];
  /** Salaries of the month in progress the server could not simulate (> 0: point to the income page). */
  income_projection_errors: number;
  /**
   * Arrivals of the window's past days marked landed with no movement on file (landed without one,
   * or its movement re-imported away): not shown, since nothing states the day they landed.
   */
  landed_without_movement: number;
  /** `not_synced` while no UF is on file: the payments priced in UF are not on the calendar. */
  uf_status: "ok" | "not_synced";
}

/**
 * A shipment's tracking as stored: its carrier (null = none the app reads), the carrier the mail
 * printed, its number, whether it is read, and `page` the public page that tracks the number: its
 * carrier's own, else 17TRACK's (`site` names which; null with no number). `unread`: why the app reads
 * nowhere a number it should track — no carrier of its own while 17TRACK is off, or no news for so
 * long that carriers no longer keep it — else null.
 */
export type ShipmentTrackingDto = {
  carrier: CarrierSlug | null;
  carrier_printed: string | null;
  ref: string | null;
  enabled: boolean;
  page: { site: TrackingReader; url: string } | null;
  unread: "track17_off" | "window_passed" | null;
};

/** `GET /api/shipments/carriers`: the carriers a shipment can be set to, and whether 17TRACK reads a number with none. */
export type ShipmentCarriersDto = {
  carriers: { slug: CarrierSlug; name: string }[];
  track17: boolean;
};
