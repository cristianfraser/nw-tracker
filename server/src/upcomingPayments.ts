/**
 * «Upcoming» (es «Calendario») on the home dashboard: everything due in the coming months, grouped by the
 * month it is due — the credit cards' facturaciones (`dashboardCcUpcomingPayments.ts`), the
 * mortgage cuota, each place's gastos comunes, each owned property's contribuciones and the
 * payments the user declared (`recurring_payments`, matched in `recurringPaymentMatch.ts`; the
 * automatic ones are listed apart in `automatic_recurring`). An item leaves the list once it is
 * paid; an unpaid one past its due date is overdue and counts in the current month.
 *
 * The server sends `UPCOMING_PAYMENTS_HORIZON_MONTHS` months from the current one; the panel shows
 * the first two and the rest on «Show more». Amounts a document does not state yet are estimates
 * (`estimated`, «≈»), future UF at the last twelve months' growth (`projectedUfClp`).
 */
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import type { Money, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { holidaysOn } from "./calendar/holidaysOn.js";
import { db } from "./db.js";
import { placeColorRgb, recurringPaymentColorRgb } from "./chartColorRgb.js";
import { placeBillPesosSql, requirePlaceBillPesos } from "./placeBillAmount.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { convertCurrency, type CurrencyCode } from "./rates.js";
import { HOME_CURRENCY, isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import { mortgageCuotaDueOn, mortgageCuotaWindow } from "./mortgageCuotaDay.js";
import { buildDashboardCcUpcomingPayments, type CcUpcomingPaymentRow } from "./dashboardCcUpcomingPayments.js";
import { loadAllDeptoLedgers } from "./deptoLedgerFromMovements.js";
import { DEPTO_LOAN_CURRENCY as UF_CURRENCY, loanCurrencyClpRate, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { loanTerms } from "./loanTerms.js";
import {
  buildDeptoPaymentScenarioRows,
  nextAgreedCuota,
} from "./mortgageScenarioPayments.js";
import { buildUpcomingTimeline } from "./calendar/upcomingTimeline.js";
import { mortgageUfReminderOfLoan } from "./mortgageUfReminder.js";
import { nextCuotaQuoteForLoan } from "./mortgageLenderQuotes.js";
import { lastCuotaNumber, numericCuota } from "./loanSchedule.js";
import { mortgageLedgerRowDto } from "./mortgageLedgerDto.js";
import { mortgageUsualPaceForUpcoming, usualPacePaymentsLoan } from "./mortgageUsualPace.js";
import { utilityBillMonth } from "./utilityBillsApply.js";
import { linePesos, loadGastosLinesForRealEstateMatching } from "./realEstateExpenseMatching.js";
import { CONTRIBUCIONES_DUE_MONTHS } from "./realEstateExpenseMerchants.js";
import { listRecurringPayments } from "./recurringPaymentsStore.js";
import { projectedUfClp, ufProjector, ufProjectorIfSynced, type UfProjector } from "./ufProjection.js";
import { SeriesNotSyncedError } from "./seriesNotSynced.js";
import {
  automaticRecurringMatchForLine,
  dayInMonth,
  matchRecurringPayments,
  type RecurringEntry,
  type RecurringFrequency,
  type RecurringLine,
  toRecurringLine,
  type RecurringOccurrence,
  type RecurringStatus,
} from "./recurringPaymentMatch.js";
import { addCalendarMonths, addDaysIso, normalizeCheckDigitId } from "nw-tracker-contracts";

export { automaticRecurringMatchForLine, dayInMonth, listRecurringPayments, matchRecurringPayments, projectedUfClp };
export type { RecurringEntry, RecurringLine } from "./recurringPaymentMatch.js";

/** Months the block covers, the current one included («Show more» shows them all). */
export const UPCOMING_PAYMENTS_HORIZON_MONTHS = 6;


export { CONTRIBUCIONES_DUE_MONTHS };

export type UpcomingPaymentKind = "card" | "mortgage" | "hoa" | "contribuciones" | "recurring";

/**
 * The detail of one occurrence, apart from its name: a card's facturación, a mortgage or
 * contribuciones cuota, the month a gastos comunes statement bills, a declared payment's own text.
 */
export type UpcomingPaymentDetail =
  | { kind: "billing_month"; month: string }
  | { kind: "cuota"; n: number; count: number | null }
  | { kind: "bill_month"; month: string }
  | { kind: "text"; text: string };

export type UpcomingPaymentItem = {
  key: string;
  kind: UpcomingPaymentKind;
  /** What the row names: the card, the place a mortgage or bill is for, or the declared payment's name. */
  name: string;
  due_iso: string;
  /** «by» a deadline, or «on» the day to pay (the mortgage: its best day for the UF). */
  due_kind: "by" | "on";
  /**
   * What the row shows (the mortgage: its cuota at the usual pace), in the currency it is stated
   * in: pesos for a bill, the mortgage and a declared payment; a card's in the card's billing frame
   * (`card.currency`). Amounts in different currencies add up only in a display unit
   * (`upcomingMonthsInUnit`). Null for a cuota whose amount waits for data of its loan: it is listed on
   * its day all the same, and no total that holds it is known.
   */
  amount: number | null;
  /** The mortgage cuota's minimum and maximum (the lender accepts nothing outside them), for the hover only; null for everything else. */
  bounds_clp: { min: number; max: number } | null;
  /** No document states the amount yet (projected, last period's, or declared). */
  estimated: boolean;
  overdue: boolean;
  /** Mortgage cuota number; contribuciones cuota 1–4. */
  cuota: number | null;
  /** Contribuciones: 4; null otherwise. */
  cuota_count: number | null;
  /** Gastos comunes: the month the statement bills (YYYY-MM). */
  bill_month: string | null;
  /** A card's facturación, as the card panel showed it. */
  card: CcUpcomingPaymentRow | null;
  /** What the occurrence is beyond its name, shown on hover; null = nothing more to say. */
  detail: UpcomingPaymentDetail | null;
  /** A declared payment (`recurring_payments`, manual). */
  wip: boolean;
  /** Where the payment's label links: the card's or mortgage's account page, the place's real-estate expenses; null for a declared payment. */
  route_path: string | null;
  /** The account the payment is of (a card, a loan), whose colour marks it on the calendar; null for a place's bill and a declared payment. */
  account_id: number | null;
  /** The colour of a payment of no account: its place's (`placeColorRgb`), its declared payment's (`recurringPaymentColorRgb`); null with `account_id`. */
  color_rgb: string | null;
};

/**
 * How close a payment's last day is: «today» on its due day, «tomorrow» the day before (Chile
 * day); null otherwise, an overdue one included (it reads in red already).
 */
export type UpcomingPaymentDueSoon = "today" | "tomorrow" | null;

export function upcomingPaymentDueSoon(item: Pick<UpcomingPaymentItem, "due_iso" | "overdue">, todayYmd: string): UpcomingPaymentDueSoon {
  if (item.overdue) return null;
  if (item.due_iso === todayYmd) return "today";
  if (item.due_iso === addDaysIso(todayYmd, 1)) return "tomorrow";
  return null;
}

export type UpcomingPaymentsMonth = {
  pay_month: string;
  /** Overdue first, then by due date. */
  items: (UpcomingPaymentItem & { due_soon: UpcomingPaymentDueSoon })[];
};

/** A month and its items with each `amount` also in the block's display unit, and the month's total there. */
export type UpcomingPaymentsMonthInUnit = Omit<UpcomingPaymentsMonth, "items"> & {
  /** The month's total in the block's `unit` (Σ of the items' `amount_in_unit`); null when one is not known. */
  total_in_unit: number | null;
  items: (UpcomingPaymentsMonth["items"][number] & {
    /** `amount` in the block's `unit`, at today's mid rate (what paying it costs now). */
    amount_in_unit: number | null;
    /** `bounds_clp` in the block's `unit`; null with no bounds. */
    bounds_in_unit: { min: number; max: number } | null;
  })[];
};

/** An automatic declared payment's occurrence (charged to the card; never listed in `months`). */
export type AutomaticRecurringOccurrence = {
  key: string;
  recurring_payment_id: number;
  name: string;
  detail: string | null;
  frequency: RecurringFrequency;
  due_iso: string;
  status: RecurringStatus;
  amount_clp: number;
  estimated: boolean;
  /** The line that paid it; null while unpaid. */
  matched_line: { ref: string; purchase_on: string; merchant: string | null; amount_clp: number; covers_through: string | null } | null;
};

/**
 * The served block (`UpcomingPaymentsDto`): every bill as a money value in the currency it is
 * stated in (`amount`), and each one in the display unit (`*_in_unit`); a month's `total` in the
 * display unit.
 */
export type UpcomingPaymentsBlock = UpcomingPaymentsDto;

type ItemDraft = Omit<UpcomingPaymentItem, "bounds_clp" | "cuota" | "cuota_count" | "bill_month" | "card" | "detail" | "wip" | "route_path" | "account_id" | "color_rgb"> &
  Partial<Pick<UpcomingPaymentItem, "bounds_clp" | "cuota" | "cuota_count" | "bill_month" | "card" | "detail" | "wip" | "route_path" | "account_id" | "color_rgb">>;

function item(d: ItemDraft): UpcomingPaymentItem {
  return {
    bounds_clp: null,
    cuota: null,
    cuota_count: null,
    bill_month: null,
    card: null,
    detail: null,
    wip: false,
    route_path: null,
    account_id: null,
    color_rgb: null,
    ...d,
  };
}


// ---------------------------------------------------------------------------------------------
// Grouping

/** Overdue items fall in the current month; the rest by their due month; outside the horizon dropped. */
export function groupUpcomingByMonth(
  items: readonly UpcomingPaymentItem[],
  todayYmd: string,
  horizonMonths: number = UPCOMING_PAYMENTS_HORIZON_MONTHS
): UpcomingPaymentsMonth[] {
  const first = todayYmd.slice(0, 7);
  const last = addCalendarMonths(first, horizonMonths - 1);
  const byMonth = new Map<string, UpcomingPaymentsMonth>();
  for (const it of items) {
    const payMonth = it.overdue ? first : it.due_iso.slice(0, 7);
    if (payMonth < first || payMonth > last) continue;
    const month = byMonth.get(payMonth) ?? { pay_month: payMonth, items: [] };
    month.items.push({ ...it, due_soon: upcomingPaymentDueSoon(it, todayYmd) });
    byMonth.set(payMonth, month);
  }
  const months = [...byMonth.values()].sort((a, b) => a.pay_month.localeCompare(b.pay_month));
  for (const m of months) {
    m.items.sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.due_iso.localeCompare(b.due_iso));
  }
  return months;
}

// ---------------------------------------------------------------------------------------------
// Mortgage

export type MortgageUpcomingInput = {
  /** The loan the cuotas are of (keys its items: two loans number their cuotas alike). */
  loanAccountId: number;
  /** The tracked place whose property the mortgage pays for, else the mortgage account's name. */
  name: string;
  /** The mortgage account's page. */
  route_path: string;
  /** The next cuota to pay (the last one in the ledger + 1), its schedule day, and the loan's day of the month (`loan.cuota_day`). */
  nextCuota: number;
  nextScheduleYmd: string;
  cuotaDay: number;
  /**
   * A loan with a fixed payment: the agreed payment. Every other figure here but `lastCuota`
   * is then null, and the cuota is due on its day. `outdated`: it is
   * the payment from before a prepayment, the last one known, so what it lists is an estimate.
   */
  agreed: { paymentUf: number; outdated: boolean } | null;
  /** The currency the loan is stated in: what every `…Uf` figure here is in (the UF, for the first loans). */
  loanCurrency: string;
  /**
   * Projected minimum (amortization at the remaining balance) and the bank's posted máxima, in the
   * loan's currency. The maximum is null for a loan whose cuotas state none (the form does not ask
   * for it): the figure shown is then bounded only from below. The minimum is null for a loan whose rate or term
   * nobody stated: its cuotas are listed at the usual pace with no bounds, and not at all past it; with no pace
   * either, with no amount.
   */
  minUf: number | null;
  maxUf: number | null;
  /** The number of the term's last cuota; null while the loan's data does not say. */
  lastCuota: number | null;
  /** The lender's quote of `nextCuota` (`mortgage_lender_quotes`): its figures replace the projection for that cuota only. */
  quote: { minUf: number; maxUf: number } | null;
  /**
   * The payments along the loan's usual pace, in UF, from `nextCuota` on (`usualPacePaymentsLoan`,
   * the mortgage page's usual payment first; shorter when the pace pays the loan off within the
   * horizon, the minimum is shown after it); null while the loan has no usable pace
   * (`mortgageUsualPaceForUpcoming`: the minimum is shown).
   */
  usualPaceUf: readonly number[] | null;
  /** The UF module's best pay date for the cuota of `bestPay.month` (null = the cuota's own day is best). */
  bestPay: { month: string; date: string } | null;
};

/**
 * The mortgage's cuotas from the next unpaid one through the horizon: each on its best day to pay
 * (the loan's cuota day unless the UF module found a later, cheaper one), one figure in pesos at that day's UF
 * (projected past the last published one): the payment along the loan's usual pace, clamped to
 * the cuota's minimum and maximum, or the minimum while the loan has no pace. The next cuota's
 * minimum and maximum are the lender's quote when one is stored, the rest projections; both ride
 * along as `bounds_clp` for the hover. Estimated («≈») unless a quote is stored and the figure is
 * its minimum to the peso (a fixed dividendo): a pace is a habit, not a bill. Overdue past its
 * window (the day before the next cuota's). Past the cuota the usual pace pays the loan off with, the minimum.
 * While the loan's data gives neither, the cuotas are listed on their day with no amount.
 *
 * A fixed payment is the agreed one on its day, through the stated term: no bounds, estimated while its
 * pesos wait for that day's rate or its new figure after a prepayment waits for a person, overdue the day after.
 */
export function mortgageUpcomingItems(
  input: MortgageUpcomingInput,
  todayYmd: string,
  horizonEndMonth: string,
  ufOn: (ymd: string) => number
): UpcomingPaymentItem[] {
  const out: UpcomingPaymentItem[] = [];
  let cuota = input.nextCuota;
  let schedule = input.nextScheduleYmd;
  // Pesos per unit of the loan's currency that day: the UF is projected past its last published
  // value, any other currency reads its latest stored rate.
  const loanRate = (due: string, n: number): number => {
    const uf = input.loanCurrency === UF_CURRENCY ? ufOn(due) : loanCurrencyClpRate(input.loanCurrency, due);
    if (uf == null) throw new Error(`Mortgage: no ${input.loanCurrency} rate on or before ${due} for cuota ${n}`);
    return uf;
  };
  const cuotaItem = (own: Pick<UpcomingPaymentItem, "due_iso" | "amount" | "bounds_clp" | "estimated" | "overdue">) =>
    item({
      key: `mortgage|${input.loanAccountId}|${cuota}`,
      kind: "mortgage",
      name: input.name,
      detail: { kind: "cuota", n: cuota, count: null },
      route_path: input.route_path,
      account_id: input.loanAccountId,
      due_kind: "on",
      cuota,
      ...own,
    });
  const advance = () => {
    cuota += 1;
    schedule = mortgageCuotaDueOn(addCalendarMonths(schedule.slice(0, 7), 1), input.cuotaDay);
  };
  for (let k = 0; schedule.slice(0, 7) <= horizonEndMonth; k += 1) {
    if (input.agreed) {
      const { paymentUf, outdated } = input.agreed;
      if (input.lastCuota != null && cuota > input.lastCuota) break;
      const amount = Math.round(paymentUf * loanRate(schedule, cuota));
      out.push(
        cuotaItem({ due_iso: schedule, amount, bounds_clp: null, estimated: outdated || (!isHomeCurrency(input.loanCurrency) && schedule > todayYmd), overdue: todayYmd > schedule })
      );
      advance();
      continue;
    }
    const quoted = cuota === input.nextCuota ? input.quote : null;
    const minUf = quoted?.minUf ?? input.minUf;
    const statedMaxUf = quoted?.maxUf ?? input.maxUf;
    const paceUf = input.usualPaceUf?.[k] ?? null;
    if (minUf == null && paceUf == null) {
      // The pace paid the loan off, or the term is over: no more cuotas.
      if (input.usualPaceUf != null || (input.lastCuota != null && cuota > input.lastCuota)) break;
      const windowEnd = mortgageCuotaWindow(schedule.slice(0, 7), input.cuotaDay).end;
      out.push(cuotaItem({ due_iso: schedule, amount: null, bounds_clp: null, estimated: false, overdue: todayYmd > windowEnd }));
      advance();
      continue;
    }
    const month = schedule.slice(0, 7);
    const due = input.bestPay && input.bestPay.month === month ? input.bestPay.date : schedule;
    const windowEnd = mortgageCuotaWindow(month, input.cuotaDay).end;
    const uf = loanRate(due, cuota);
    if (minUf != null && statedMaxUf != null && !(minUf <= statedMaxUf)) {
      throw new Error(`Mortgage: cuota ${cuota}'s minimum ${minUf} is above its maximum ${statedMaxUf} (${input.loanCurrency})`);
    }
    const shownUf = Math.min(Math.max(paceUf ?? 0, minUf ?? 0), paceUf == null ? Infinity : (statedMaxUf ?? Infinity));
    const maxUf = statedMaxUf ?? shownUf;
    const amount = Math.round(shownUf * uf);
    out.push(
      cuotaItem({
        due_iso: due,
        amount,
        bounds_clp: minUf == null ? null : { min: Math.round(minUf * uf), max: Math.round(maxUf * uf) },
        estimated: quoted == null || amount !== Math.round(quoted.minUf * uf),
        overdue: todayYmd > windowEnd,
      })
    );
    advance();
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Gastos comunes

/** A tracked place (`expense_accounts`) and its real-estate expenses page. */
export type UpcomingPlace = { id: number; label: string; route_path: string; /** `placeColorRgb`. */ color_rgb: string };

/** The real-estate expenses page of one place. */
export function realEstatePlaceRoutePath(slug: string): string {
  return `/flows/expenses/real_estate/${slug}`;
}

export type HoaStatement = { bill_month: string; due_on: string; amount: number; settled: boolean };

/**
 * A place's gastos comunes month by month, without waiting for the statement: the bill of month
 * B is paid in month B + 1, by the day of the month its latest statement named. With the
 * statement on file its amount and due date are the statement's; without it, the latest
 * statement's amount (estimated). Paid when a gastos comunes bill row covers the month or its
 * statement is settled.
 */
export function hoaUpcomingItems(
  place: UpcomingPlace,
  statements: readonly HoaStatement[],
  paidBillMonths: ReadonlySet<string>,
  todayYmd: string,
  horizonEndMonth: string
): UpcomingPaymentItem[] {
  if (statements.length === 0) return [];
  const sorted = [...statements].sort((a, b) => a.bill_month.localeCompare(b.bill_month));
  const latest = sorted[sorted.length - 1]!;
  const dueDay = Number(latest.due_on.slice(8, 10));
  const byMonth = new Map(sorted.map((s) => [s.bill_month, s]));
  const out: UpcomingPaymentItem[] = [];
  const current = todayYmd.slice(0, 7);
  // From the month the latest statement bills (its pay month may still be open) on.
  for (let billMonth = latest.bill_month; addCalendarMonths(billMonth, 1) <= horizonEndMonth; billMonth = addCalendarMonths(billMonth, 1)) {
    const payMonth = addCalendarMonths(billMonth, 1);
    const statement = byMonth.get(billMonth);
    if (paidBillMonths.has(billMonth) || statement?.settled) continue;
    const due = statement?.due_on ?? dayInMonth(payMonth, dueDay);
    if (!statement && payMonth < current) continue;
    out.push(
      item({
        key: `hoa|${place.id}|${billMonth}`,
        kind: "hoa",
        name: place.label,
        route_path: place.route_path,
        color_rgb: place.color_rgb,
        due_iso: due,
        due_kind: "by",
        amount: statement?.amount ?? latest.amount,
        estimated: !statement,
        overdue: due < todayYmd,
        bill_month: billMonth,
        detail: { kind: "bill_month", month: billMonth },
      })
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Contribuciones

export type ContribucionesPayment = { spent_on: string; amount: number };

/**
 * The day a cuota's amount is set: the Tesorería issues each semester's bill (cuotas 1–2, then
 * 3–4) at once, priced on the semester's readjusted avalúo, so both cuotas of a semester share one
 * amount and one issue day, whatever day each is paid.
 */
const CONTRIBUCIONES_ISSUE_MONTH_DAY: Record<number, string> = { 1: "04-01", 2: "04-01", 3: "09-01", 4: "09-01" };

function contribucionesIssueYmd(year: number, cuota: number): string {
  return `${year}-${CONTRIBUCIONES_ISSUE_MONTH_DAY[cuota]!}`;
}

/**
 * An owned property's contribuciones: four cuotas a year, due on the last day of April, June,
 * September and November. A cuota is paid when a bill row sits in its due month (a bill's month
 * is the cuota it pays); a bill row in any other month is another payment to the Tesorería, not a
 * cuota. An unpaid cuota whose semester partner is paid (2 with 1, 4 with 3) costs what the partner
 * cost; otherwise it is the latest paid cuota readjusted by the UF from that cuota's issue day to
 * its own (estimated). Nothing is shown for a property with no cuota on record.
 */
export function contribucionesUpcomingItems(
  place: UpcomingPlace,
  payments: readonly ContribucionesPayment[],
  todayYmd: string,
  horizonEndMonth: string,
  ufOn: (ymd: string) => number
): UpcomingPaymentItem[] {
  const out: UpcomingPaymentItem[] = [];
  /** Paid cuotas by `<year>|<cuota>`, from the bill rows in a due month. */
  const paidCuotas = new Map<string, { year: number; cuota: number; amount: number }>();
  for (const p of payments) {
    const year = Number(p.spent_on.slice(0, 4));
    const i = (CONTRIBUCIONES_DUE_MONTHS as readonly number[]).indexOf(Number(p.spent_on.slice(5, 7)));
    if (i < 0) continue;
    const key = `${year}|${i + 1}`;
    if (paidCuotas.has(key)) {
      throw new Error(`contribuciones of ${place.label}: two bill rows pay cuota ${i + 1} of ${year}`);
    }
    paidCuotas.set(key, { year, cuota: i + 1, amount: p.amount });
  }
  /** The latest paid cuota before (year, cuota), to readjust from. */
  const latestPaidBefore = (year: number, cuota: number) => {
    let best: { year: number; cuota: number; amount: number } | null = null;
    for (const c of paidCuotas.values()) {
      if (c.year > year || (c.year === year && c.cuota >= cuota)) continue;
      if (!best || c.year > best.year || (c.year === best.year && c.cuota > best.cuota)) best = c;
    }
    return best;
  };
  const thisYear = Number(todayYmd.slice(0, 4));
  const lastYear = Number(horizonEndMonth.slice(0, 4));
  for (let year = thisYear; year <= lastYear; year += 1) {
    CONTRIBUCIONES_DUE_MONTHS.forEach((month, i) => {
      const cuota = i + 1;
      if (paidCuotas.has(`${year}|${cuota}`)) return;
      const dueMonth = `${year}-${String(month).padStart(2, "0")}`;
      if (dueMonth > horizonEndMonth) return;
      const due = dayInMonth(dueMonth, 31);
      const partner = cuota % 2 === 0 ? paidCuotas.get(`${year}|${cuota - 1}`) : undefined;
      let amount: number;
      let estimated: boolean;
      if (partner) {
        amount = partner.amount;
        estimated = false;
      } else {
        const base = latestPaidBefore(year, cuota);
        if (!base) return;
        const from = contribucionesIssueYmd(base.year, base.cuota);
        amount = Math.round(base.amount * (ufOn(contribucionesIssueYmd(year, cuota)) / ufOn(from)));
        estimated = true;
      }
      out.push(
        item({
          key: `contribuciones|${place.id}|${year}|${cuota}`,
          kind: "contribuciones",
          name: place.label,
          route_path: place.route_path,
          color_rgb: place.color_rgb,
          due_iso: due,
          due_kind: "by",
          amount: amount,
          estimated,
          overdue: due < todayYmd,
          cuota,
          cuota_count: CONTRIBUCIONES_DUE_MONTHS.length,
          detail: { kind: "cuota", n: cuota, count: CONTRIBUCIONES_DUE_MONTHS.length },
        })
      );
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Assembly from the database


/** Every loan's input: one per property whose ledger has a next cuota (ascending by property id). */
function mortgageInputs(todayYmd: string, horizonEndMonth: string): MortgageUpcomingInput[] {
  return loadAllDeptoLedgers().flatMap(({ propertyAccountId, loanAccountId, rows }) => {
    if (loanAccountId == null) return [];
    const input = mortgageInput(todayYmd, propertyAccountId, loanAccountId, rows, horizonEndMonth);
    return input ? [input] : [];
  });
}

function mortgageInput(
  todayYmd: string,
  propertyAccountId: number,
  mortgageId: number,
  ledger: DeptoMortgageSheetRow[],
  horizonEndMonth: string
): MortgageUpcomingInput | null {
  if (ledger.length === 0) return null;
  const terms = loanTerms(mortgageId);
  if (terms.cuota_day == null) return null;
  const payment = { loanAccountId: mortgageId, name: mortgagePaymentName(propertyAccountId, mortgageId), route_path: accountRoutePath(mortgageId), cuotaDay: terms.cuota_day };
  const agreed = nextAgreedCuota(ledger, terms);
  if (agreed) {
    return {
      ...payment,
      nextCuota: agreed.cuota,
      nextScheduleYmd: agreed.due_on,
      loanCurrency: agreed.loan_currency,
      agreed: { paymentUf: agreed.payment_uf, outdated: agreed.outdated_by != null },
      lastCuota: lastCuotaNumber(terms),
      minUf: null,
      maxUf: null,
      quote: null,
      usualPaceUf: null,
      bestPay: null,
    };
  }
  const next = buildDeptoPaymentScenarioRows(ledger, terms).find((r) => r.is_next_payment);
  if (!next) return null;
  const nextCuota = numericCuota(next.cuota);
  if (nextCuota == null) throw new Error(`Mortgage: next cuota «${next.cuota}» is not a number`);
  const nextScheduleYmd = next.occurred_on;
  const minUf = next.min_payment_uf;
  const maxUf = next.scenarios.find((s) => s.term === "max")?.payment_uf ?? null;
  const quoteOfNext = nextCuotaQuoteForLoan(mortgageId, ledger);
  const usualPace = mortgageUsualPaceForUpcoming(ledger.map(mortgageLedgerRowDto), terms);
  let cuotasInHorizon = 0;
  for (let m = nextScheduleYmd.slice(0, 7); m <= horizonEndMonth; m = addCalendarMonths(m, 1)) cuotasInHorizon += 1;
  const reminder = mortgageUfReminderOfLoan(todayYmd, mortgageId);
  const bestPay =
    reminder.show && reminder.cycle_month && reminder.best_pay_date
      ? { month: reminder.cycle_month, date: reminder.best_pay_date }
      : null;
  return {
    ...payment,
    agreed: null,
    nextCuota,
    nextScheduleYmd,
    loanCurrency: next.loan_currency,
    minUf,
    maxUf,
    lastCuota: lastCuotaNumber(terms),
    quote: quoteOfNext ? { minUf: quoteOfNext.min_uf, maxUf: quoteOfNext.max_uf } : null,
    usualPaceUf: usualPace == null ? null : usualPacePaymentsLoan(usualPace, cuotasInHorizon),
    bestPay,
  };
}

type PlaceRow = { id: number; label: string; slug: string; property_account_id: number | null };

function upcomingPlace(row: PlaceRow): UpcomingPlace {
  return {
    id: row.id,
    label: row.label,
    route_path: realEstatePlaceRoutePath(row.slug),
    color_rgb: placeColorRgb(row.id, row.property_account_id),
  };
}

/** What a loan's payments are named by: the tracked place whose property it pays for, else the loan account's name. */
export function mortgagePaymentName(propertyAccountId: number, mortgageId: number): string {
  const account = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(mortgageId) as { name: string } | undefined;
  if (!account) throw new Error(`Mortgage account ${mortgageId} not found`);
  const place = db
    .prepare(`SELECT label FROM expense_accounts WHERE property_account_id = ? ORDER BY active_to IS NOT NULL, id LIMIT 1`)
    .get(propertyAccountId) as { label: string } | undefined;
  return place?.label ?? account.name;
}

/** An account's detail page. */
/** An account page's route (the card or mortgage a payment links to). */
export function accountRoutePath(accountId: number): string {
  return `/account/${accountId}`;
}

function hoaPlaces(): { place: UpcomingPlace; statements: HoaStatement[]; paid: Set<string> }[] {
  const mapping = db
    .prepare(
      `SELECT u.provider, u.service_account, a.id, a.label, a.slug, a.property_account_id
       FROM utility_service_accounts u JOIN expense_accounts a ON a.id = u.expense_account_id
       WHERE a.active_to IS NULL`
    )
    .all() as { provider: string; service_account: string; id: number; label: string; slug: string; property_account_id: number | null }[];
  const placeFor = new Map(
    mapping.map((m) => [`${m.provider}|${normalizeCheckDigitId(m.service_account)}`, upcomingPlace(m)])
  );
  const bills = db
    .prepare(
      `SELECT provider, service_account, issued_on, due_on, amount, period_to, settled_at
       FROM utility_bills WHERE service = 'hoa'`
    )
    .all() as { provider: string; service_account: string; issued_on: string; due_on: string; amount: number; period_to: string | null; settled_at: string | null }[];
  const byPlace = new Map<number, { place: UpcomingPlace; statements: HoaStatement[]; paid: Set<string> }>();
  for (const b of bills) {
    const place = placeFor.get(`${b.provider}|${normalizeCheckDigitId(b.service_account)}`);
    if (!place) continue;
    const entry = byPlace.get(place.id) ?? { place, statements: [], paid: new Set<string>() };
    entry.statements.push({
      bill_month: utilityBillMonth({ period_to: b.period_to, issued_on: b.issued_on }),
      due_on: b.due_on,
      amount: b.amount,
      settled: b.settled_at != null,
    });
    byPlace.set(place.id, entry);
  }
  const covered = db.prepare(
    `SELECT spent_on, months_covered FROM expense_entries WHERE expense_account_id = ? AND category = 'gastos_comunes'`
  );
  for (const entry of byPlace.values()) {
    for (const r of covered.all(entry.place.id) as { spent_on: string; months_covered: number }[]) {
      const last = r.spent_on.slice(0, 7);
      for (let k = 0; k < (r.months_covered ?? 1); k += 1) entry.paid.add(addCalendarMonths(last, -k));
    }
  }
  return [...byPlace.values()];
}

function ownedPlaces(): { place: UpcomingPlace; payments: ContribucionesPayment[] }[] {
  const places = db
    .prepare(`SELECT id, label, slug, property_account_id FROM expense_accounts WHERE property_account_id IS NOT NULL AND active_to IS NULL`)
    .all() as PlaceRow[];
  const payments = db.prepare(
    `SELECT e.id, e.spent_on, ${placeBillPesosSql("e")} AS amount FROM expense_entries e
     WHERE e.expense_account_id = ? AND e.category = 'contribuciones'`
  );
  return places.map((row) => ({
    place: upcomingPlace(row),
    payments: (payments.all(row.id) as { id: number; spent_on: string; amount: number | null }[]).map(({ id, ...p }) => ({
      ...p,
      amount: requirePlaceBillPesos(id, p.amount),
    })),
  }));
}

// ---------------------------------------------------------------------------------------------
// Declared recurring payments (`recurring_payments`, matched in `recurringPaymentMatch.ts`)

export class RecurringPaymentInputError extends Error {}

function fail(message: string): never {
  throw new RecurringPaymentInputError(message);
}

const insertRecurringStmt = db.prepare(
  `INSERT INTO recurring_payments (name, detail, manual, frequency, due_month, due_day, amount, currency,
                                   match_days_before, match_days_after, amount_tolerance_pct)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const insertPatternStmt = db.prepare(`INSERT INTO recurring_payment_patterns (recurring_payment_id, pattern) VALUES (?, ?)`);
const deletePatternsStmt = db.prepare(`DELETE FROM recurring_payment_patterns WHERE recurring_payment_id = ?`);
const deleteRecurringStmt = db.prepare(`DELETE FROM recurring_payments WHERE id = ?`);


/**
 * The expense lines the matcher reads, each named by its source and statement line id, at their
 * pesos: a declared payment is stated in pesos or UF, and a dollar charge (a subscription billed
 * in dollars) pays it at the pesos its card line shows.
 */
function recurringLines(): RecurringLine[] {
  return loadGastosLinesForRealEstateMatching().map((l) => toRecurringLine({ ...l, amount_clp: linePesos(l) }));
}

/** A manual occurrence as an «Upcoming» row (its own name; the detail on hover). */
function recurringItem(o: RecurringOccurrence): UpcomingPaymentItem {
  return item({
    key: `recurring|${o.entry.id}|${o.due_iso}`,
    kind: "recurring",
    name: o.entry.name,
    color_rgb: recurringPaymentColorRgb(o.entry.id),
    detail: o.entry.detail == null ? null : { kind: "text", text: o.entry.detail },
    due_iso: o.due_iso,
    due_kind: "by",
    amount: o.amount_clp,
    estimated: o.estimated,
    overdue: o.status === "overdue",
    wip: true,
  });
}

function automaticRecurringItem(o: RecurringOccurrence): AutomaticRecurringOccurrence {
  return {
    key: `recurring|${o.entry.id}|${o.due_iso}`,
    recurring_payment_id: o.entry.id,
    name: o.entry.name,
    detail: o.entry.detail,
    frequency: o.entry.frequency,
    due_iso: o.due_iso,
    status: o.status,
    amount_clp: o.amount_clp,
    estimated: o.estimated,
    matched_line: o.matched,
  };
}

/** Declared payments: the manual unpaid occurrences as «Upcoming» items, the automatic ones apart. */
function recurringSection(
  todayYmd: string,
  horizonEndYmd: string,
  ufOrNull: UfProjector | null
): { items: UpcomingPaymentItem[]; automatic: AutomaticRecurringOccurrence[]; manual_paid: AutomaticRecurringOccurrence[] } {
  // With no UF on file only the payments declared in pesos are listed; nothing of theirs reads the UF.
  const entries = listRecurringPayments().filter((e) => ufOrNull != null || e.currency === "clp"); // convention-ok: a declared payment is stated in pesos or in UF (migration 254)
  if (entries.length === 0) return { items: [], automatic: [], manual_paid: [] };
  const uf: UfProjector = ufOrNull ?? {
    ufOn: () => {
      throw new SeriesNotSyncedError("uf");
    },
    knownThrough: todayYmd,
  };
  const occurrences = matchRecurringPayments({
    entries,
    lines: recurringLines(),
    todayYmd,
    horizonEndYmd,
    ufOn: uf.ufOn,
    ufKnownThrough: uf.knownThrough,
  });
  const items: UpcomingPaymentItem[] = [];
  const automatic: AutomaticRecurringOccurrence[] = [];
  const manualPaid: AutomaticRecurringOccurrence[] = [];
  for (const o of occurrences) {
    if (!o.exposed) continue;
    if (o.entry.manual) {
      if (o.status === "overdue" || o.status === "upcoming") items.push(recurringItem(o));
      else if (o.status === "paid") manualPaid.push(automaticRecurringItem(o));
    } else {
      automatic.push(automaticRecurringItem(o));
    }
  }
  return { items, automatic, manual_paid: manualPaid };
}

/**
 * The months with each peso amount also in `unit`, at `todayYmd`'s mid rate (live today): every
 * payment still to make is valued at what paying it costs now, as a card's dollars still owed are
 * (`dashboardCcUpcomingPayments.ts`). In pesos the converted figures are the pesos. A card's
 * facturación converts what it owes in each currency (`card.owed`) — never its dollars through
 * their pesos. Every converted figure is rounded to the unit's smallest coin.
 */
export function upcomingMonthsInUnit(
  months: readonly UpcomingPaymentsMonth[],
  unit: CurrencyCode,
  todayYmd: string
): UpcomingPaymentsMonthInUnit[] {
  const convert = (amount: number, from: CurrencyCode): number => {
    const v = convertCurrency(amount, from, unit, todayYmd, { side: "mid" });
    if (v == null || !Number.isFinite(v)) throw new Error(`upcoming payments: no ${from}→${unit} rate on or before ${todayYmd}`);
    return v;
  };
  const inUnit = (amount: number, from: CurrencyCode): number => roundToCurrency(convert(amount, from), unit);
  const amountInUnit = (it: UpcomingPaymentsMonth["items"][number]): number | null => {
    if (it.amount == null) return null;
    if (it.card == null) return inUnit(it.amount, HOME_CURRENCY);
    let sum = 0;
    for (const [currency, owed] of Object.entries(it.card.owed)) {
      if (owed > 0) sum += inUnit(owed, currency);
    }
    return roundToCurrency(sum, unit);
  };
  return months.map((m) => {
    const items = m.items.map((it) => ({
      ...it,
      amount_in_unit: amountInUnit(it),
      bounds_in_unit:
        it.bounds_clp == null ? null : { min: inUnit(it.bounds_clp.min, HOME_CURRENCY), max: inUnit(it.bounds_clp.max, HOME_CURRENCY) },
    }));
    return {
      ...m,
      total_in_unit: sumOrUnknown(items.map((it) => it.amount_in_unit), unit),
      items,
    };
  });
}

/** A sum in `unit`; null when one of its amounts is not known, never the sum of the others. */
export function sumOrUnknown(amounts: readonly (number | null)[], unit: string): number | null {
  let sum = 0;
  for (const amount of amounts) {
    if (amount == null) return null;
    sum += amount;
  }
  return roundToCurrency(sum, unit);
}

/** A bill's figure as a money value: the bills and the mortgage cuota are stated in the home currency. */
function billMoney(value: number): Money {
  return { value, currency: HOME_CURRENCY };
}

/**
 * The months as served: each `_clp` builder figure becomes a money value with its currency, and a
 * month's total is its items' sum in the display unit (bills in different currencies add up only
 * there).
 */
export function upcomingPaymentsDtoMonths(months: readonly UpcomingPaymentsMonthInUnit[]): UpcomingPaymentsDto["months"] {
  return months.map((m) => ({
    pay_month: m.pay_month,
    total: m.total_in_unit,
    // Money coming in and the notes, and with them the merged order, are added by the home bundle (`calendar/upcomingIncoming.ts`).
    incoming: [],
    notes: [],
    order: m.items.map((it) => ({ kind: "payment" as const, key: it.key })),
    items: m.items.map((it) => {
      const { amount, bounds_clp, bounds_in_unit, card, ...rest } = it;
      let cardDto: UpcomingPaymentsDto["months"][number]["items"][number]["card"] = null;
      if (card != null) {
        // A card's figures are in its billing frame, which each money value names.
        const { amount, billed, currency, ...cardRest } = card;
        cardDto = { ...cardRest, amount: { value: amount, currency }, billed: { value: billed, currency } };
      }
      return {
        ...rest,
        amount: amount == null ? null : card != null ? { value: amount, currency: card.currency } : billMoney(amount),
        bounds:
          bounds_clp == null || bounds_in_unit == null
            ? null
            : { min: billMoney(bounds_clp.min), max: billMoney(bounds_clp.max), min_in_unit: bounds_in_unit.min, max_in_unit: bounds_in_unit.max },
        card: cardDto,
      };
    }),
  }));
}

function automaticRecurringDto(o: AutomaticRecurringOccurrence): UpcomingPaymentsDto["automatic_recurring"][number] {
  const { amount_clp, matched_line, ...rest } = o;
  let matched: UpcomingPaymentsDto["automatic_recurring"][number]["matched_line"] = null;
  if (matched_line != null) {
    const { amount_clp: paid, ...lineRest } = matched_line;
    matched = { ...lineRest, amount: billMoney(paid) };
  }
  return { ...rest, amount: billMoney(amount_clp), matched_line: matched };
}

/**
 * Each loan's cuotas as «Upcoming» lists them (the same items, horizon and conversion into
 * `unit`), by loan: the Liabilities page's upcoming payments read the mortgage from here.
 */
export function mortgageUpcomingMonthsByLoan(
  todayYmd: string,
  unit: CurrencyCode
): { loanAccountId: number; months: UpcomingPaymentsMonthInUnit[] }[] {
  const horizonEnd = addCalendarMonths(todayYmd.slice(0, 7), UPCOMING_PAYMENTS_HORIZON_MONTHS - 1);
  const uf = ufProjector();
  return mortgageInputs(todayYmd, horizonEnd).map((input) => ({
    loanAccountId: input.loanAccountId,
    months: upcomingMonthsInUnit(
      groupUpcomingByMonth(mortgageUpcomingItems(input, todayYmd, horizonEnd, uf.ufOn), todayYmd),
      unit,
      todayYmd
    ),
  }));
}

/** Every source's items before grouping, and the automatic declared payments apart. */
export type UpcomingPaymentCollection = {
  items: UpcomingPaymentItem[];
  automatic: AutomaticRecurringOccurrence[];
  /** The manual declared payments a line has paid, each with that line: off «Upcoming», on the calendar's day. */
  manual_recurring_paid: AutomaticRecurringOccurrence[];
  /** `not_synced`: no UF on file, so what is priced in UF was left out (see `collectUpcomingPaymentItems`). */
  uf_status: "ok" | "not_synced";
};

/**
 * Whether a card's facturación is listed by its pay-by: always once its close date has passed; the
 * open facturación, while its close is today or later, is not — its close carries the bill so far
 * (the calendar's card close, the tile's note), and it counts in no month's total until it closes
 * (docs/calendar-plan.md decision 13). By the close DATE, not the bank's evidence: a card whose
 * close is an estimate (no statement or feed close yet) still reads open after its close day, and
 * its pay-by shows from the day after the close, its amount an estimate until the statement.
 */
export function cardPayByListed(row: Pick<CcUpcomingPaymentRow, "is_open_month" | "close_date_iso">, todayYmd: string): boolean {
  return !row.is_open_month || row.close_date_iso < todayYmd;
}

/**
 * Every payment due from `todayYmd` through the month `horizonEndMonth` (YYYY-MM), from each source,
 * ungrouped: the cards' facturaciones (the open one only once its close date has passed,
 * `cardPayByListed`), the mortgage cuotas, gastos comunes, contribuciones and the
 * declared payments (the automatic ones apart). «Upcoming» groups these; the calendar maps the
 * same items to events, so the two cannot disagree.
 *
 * `uf` null is an install whose UF was never synced (`ufProjectorIfSynced`): the sources priced in
 * UF are left out (the mortgage cuotas, the contribuciones estimate, the payments declared in UF)
 * and `uf_status` says so, instead of the whole home page failing for them.
 */
export function collectUpcomingPaymentItems(
  todayYmd: string,
  horizonEndMonth: string,
  uf: UfProjector | null
): UpcomingPaymentCollection {
  const items: UpcomingPaymentItem[] = [];

  for (const m of buildDashboardCcUpcomingPayments().months) {
    for (const p of m.payments) {
      if (!cardPayByListed(p.row, todayYmd)) continue;
      items.push(
        item({
          key: `card|${p.account_id}|${p.row.billing_month}`,
          kind: "card",
          name: p.name,
          route_path: accountRoutePath(p.account_id),
          account_id: p.account_id,
          due_iso: p.row.pay_by_iso,
          due_kind: "by",
          // The card's frame amount (`p.row.currency`), served as such by `upcomingPaymentsDtoMonths`.
          amount: p.row.amount,
          // A card's «≈» is its derived pay-by (`card.pay_by_source`), drawn by the card row itself.
          estimated: false,
          overdue: p.row.overdue,
          card: p.row,
          detail: { kind: "billing_month", month: p.row.billing_month },
        })
      );
    }
  }

  if (uf != null) {
    for (const mortgage of mortgageInputs(todayYmd, horizonEndMonth)) {
      items.push(...mortgageUpcomingItems(mortgage, todayYmd, horizonEndMonth, uf.ufOn));
    }
  }

  for (const h of hoaPlaces()) items.push(...hoaUpcomingItems(h.place, h.statements, h.paid, todayYmd, horizonEndMonth));

  if (uf != null) {
    for (const o of ownedPlaces()) items.push(...contribucionesUpcomingItems(o.place, o.payments, todayYmd, horizonEndMonth, uf.ufOn));
  }

  const recurring = recurringSection(todayYmd, dayInMonth(horizonEndMonth, 31), uf);
  items.push(...recurring.items);

  return {
    items,
    automatic: recurring.automatic,
    manual_recurring_paid: recurring.manual_paid,
    uf_status: uf == null ? "not_synced" : "ok",
  };
}

/** The last month (YYYY-MM) «Upcoming» covers from `todayYmd`. */
export function upcomingPaymentsHorizonEndMonth(todayYmd: string): string {
  return addCalendarMonths(todayYmd.slice(0, 7), UPCOMING_PAYMENTS_HORIZON_MONTHS - 1);
}

/**
 * The dashboard's «Upcoming»: every source's items (`collectUpcomingPaymentItems`), grouped by
 * pay month within the horizon. Each amount is a money value in the currency the bill states; `unit`
 * adds each one converted (`*_in_unit`, rounded to the unit's smallest coin).
 */
export function buildUpcomingPayments(
  todayYmd: string = chileCalendarTodayYmd(),
  unit: CurrencyCode = "clp"
): UpcomingPaymentsBlock {
  const { items, automatic, uf_status } = collectUpcomingPaymentItems(todayYmd, upcomingPaymentsHorizonEndMonth(todayYmd), ufProjectorIfSynced());
  const months = upcomingPaymentsDtoMonths(upcomingMonthsInUnit(groupUpcomingByMonth(items, todayYmd), unit, todayYmd));
  return {
    schema_version: DTO_SCHEMA_VERSIONS.upcoming_payments,
    unit,
    uf_status,
    months,
    // Deliveries are `withUpcomingIncoming`'s, which lists the undated ones.
    undated: [],
    automatic_recurring: automatic.map(automaticRecurringDto),
    // Payments only here; `withUpcomingIncoming` builds the ruler again with the notes and the ranges.
    timeline: buildUpcomingTimeline(months, [], todayYmd, holidaysOn),
  };
}

function requiredText(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== "string") fail(`${key} must be text`);
  const t = v.trim();
  if (t === "") fail(`${key} is required`);
  return t;
}

function optionalText(body: Record<string, unknown>, key: string): string | null {
  const v = body[key];
  if (v == null) return null;
  if (typeof v !== "string") fail(`${key} must be text`);
  const t = v.trim();
  return t === "" ? null : t;
}

function integerInRange(body: Record<string, unknown>, key: string, min: number, max: number, fallback?: number): number {
  const v = body[key];
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail(`${key} must be a whole number ${min}–${max}`);
  return v;
}

/**
 * Declares a payment (`recurring_payments` + its patterns). Throws `RecurringPaymentInputError`
 * with the reason on any field out of range, so the route answers 400. Yearly entries need their
 * due month; monthly ones store none. CLP amounts are whole pesos, UF amounts any positive figure.
 */
export function createRecurringPayment(body: Record<string, unknown>): RecurringEntry {
  const name = requiredText(body, "name");
  const detail = optionalText(body, "detail");
  const manual = body.manual === undefined ? true : body.manual;
  if (typeof manual !== "boolean") fail("manual must be true or false");
  const frequency = body.frequency === undefined ? "yearly" : body.frequency;
  if (frequency !== "yearly" && frequency !== "monthly") fail("frequency must be yearly or monthly");
  const currency = body.currency === undefined ? "clp" : body.currency;
  if (currency !== "clp" && currency !== "uf") fail("currency must be clp or uf"); // convention-ok: a declared payment is stated in pesos or in UF (migration 254)
  const dueDay = integerInRange(body, "due_day", 1, 31);
  const dueMonth = frequency === "yearly" ? integerInRange(body, "due_month", 1, 12) : null;
  const amount = body.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) fail("amount must be a positive number");
  if (currency === "clp" && !Number.isInteger(amount)) fail("amount must be whole pesos for a CLP payment"); // convention-ok: pesos have no minor unit
  const rawPatterns = body.patterns;
  if (!Array.isArray(rawPatterns)) fail("patterns must be a list of merchant patterns");
  const patterns: string[] = [];
  for (const p of rawPatterns) {
    if (typeof p !== "string") fail("patterns must be text");
    const t = p.trim();
    if (t !== "" && !patterns.includes(t)) patterns.push(t);
  }
  if (patterns.length === 0) fail("at least one merchant pattern is required");
  const matchBefore = integerInRange(body, "match_days_before", 0, 60, 14);
  const matchAfter = integerInRange(body, "match_days_after", 0, 60, 7);
  let tolerance: number | null = null;
  if (body.amount_tolerance_pct != null) {
    const t = body.amount_tolerance_pct;
    if (typeof t !== "number" || !Number.isFinite(t) || t <= 0 || t > 100) fail("amount_tolerance_pct must be above 0 and at most 100");
    tolerance = t;
  }
  const id = db.transaction(() => {
    const newId = Number(
      insertRecurringStmt.run(
        name,
        detail,
        manual ? 1 : 0,
        frequency,
        dueMonth,
        dueDay,
        amount,
        currency,
        matchBefore,
        matchAfter,
        tolerance
      ).lastInsertRowid
    );
    for (const p of patterns) insertPatternStmt.run(newId, p);
    return newId;
  })();
  const row = listRecurringPayments().find((r) => r.id === id);
  if (!row) throw new Error(`recurring payment ${id} not found after insert`);
  return row;
}

export function deleteRecurringPayment(id: number): boolean {
  return db.transaction(() => {
    deletePatternsStmt.run(id);
    return deleteRecurringStmt.run(id).changes > 0;
  })();
}
