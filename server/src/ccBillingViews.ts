import {
  addToCcOwed,
  debtFrameFxDateIso,
  installmentPurchasesAfter,
  listCcBillingMonthBalances,
  oneShotNetInStream,
  openCycleChargesByStream,
  openCyclePaymentsByStream,
  payByFxDateIso,
  streamsFrameSum,
  streamStatementFacturado,
  unbilledAtMonthEndAdjustmentsByCurrency,
  type CcBillingMonthBalanceRow,
  type CcOwedNative,
  type StreamPair,
} from "./ccBillingBalances.js";
import { debtFrameAmount, debtFramePerUnit } from "./ccLineFrameAmount.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies, cardStreams, type CardStream } from "./cards/cardCurrencies.js";
import { planStreamAmountInFrame } from "./cards/planStreamFrame.js";
import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import {
  accountHasStatementsIn,
  facturacionStreamRatesForAccount,
  type FacturacionStreamRateSource,
} from "./ccFacturacionStreamRate.js";
import { addStoredIn, roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { withCcOneShotScanCache, planCount } from "./cards/purchases.js";
import {
  primaryStatementOfSlot,
  statementSlotsByBillingMonth,
  type CcStatementSlotByCurrency,
} from "./ccBillingStatementSlots.js";
import { ccLedgerMonthEndIso, creditCardInstallmentPaymentsByBillingMonth, installmentRemainingByCalendarMonth, liveCreditCardOutstanding, planScheduleMonthsForStream } from "./ccInstallmentLedgerDb.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { billingMonthForManualLedgerPurchase, closeDateForBillingMonth, pdfClosedBillingMonthsForAccount, provisionallyClosedBillingMonthsForAccount } from "./cards/facturacion.js";
import { feedBillingCloseForMonth, type CcCloseSource } from "./cards/facturacion.js";
import type { CcCuotaPurchaseKind } from "./ccCuotaPurchaseKinds.js";
import { facturacionMonthByStatementDate } from "./cards/facturacionByStatementDate.js";
import { parseOpenWebPasteBillingMonth } from "./cards/openWebPasteSource.js";
import { openCycleCuotaPurchaseLines, type OpenCycleCuotaPurchaseLine } from "./cards/purchases.js";
import { ymCompare } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { derivedPayByIso, resolveInstallmentPayByIso } from "./ccInstallmentPayBy.js";
import { ccDerivedPayByRuleForAccount } from "./ccIssuerForAccount.js";
import type { CcStatementRow } from "./ccStatementsDb.js";
import type { CcInstallmentMonthRow } from "./cards/planTypes.js";
import { ddMmYyyyFromIso, parseDdMmYyToIso, addCalendarMonths } from "nw-tracker-contracts";
/**
 * A detalle row in the STATEMENT frame — what the billing-detail bundle builds and every internal
 * reader consumes: the month-end valuation anchors (`ccLedgerStatementClosingPointsFrame`), the
 * stored `cc_billing_month_metrics` snapshot, the «Cupo» card and the historial's billing-frame
 * fallback. A closed month's billed cuotas ride inside its facturado and its cupo is the plan
 * remainder after its close; facturado + cupo = balance. The month frame the table shows
 * ({@link CcBillingDetailMonthRow}) is overlaid outside the bundle, so nothing the bundle build
 * reaches can read it — the daily walk that produces it reads this bundle.
 */
export type CcBillingDetailStatementRow = {
  billing_month: string;
  as_of_date: string;
  as_of_kind: "statement" | "manual";
  /** Closed-statement facturado only; null when not yet closed. */
  total_facturado_actual: number | null;
  /** Same as actual for balance math (no manual estimate). */
  total_facturado: number | null;
  /**
   * Statement frame: the plan remainder after this facturación's close, the live cupo for the
   * open month (`ccCupoFrame`). What the statement prints as «cupo utilizado en cuotas».
   */
  cupo_statement: number;
  /** Ledger cuota due in the pay-by month (~10th of month after close). */
  cuota_a_pagar_next_mes: number;
  /**
   * Statement frame: facturado + `cupo_statement`, plus — on a closed month — the activity
   * dated through its calendar month-end that a later facturación bills. The month-end anchor.
   */
  balance_statement: number;
  /** Plan-only future month (no statement or balance evidence yet). */
  projected?: boolean;
  /**
   * Closed at the bank, statement not imported yet (see `isProvisionallyClosedBillingMonth`):
   * facturado is the feed's SALDO INICIAL when the feed observed the close, else the app's
   * estimate. Statement-framed like a closed month so the next month's roll starts from it.
   */
  provisional?: boolean;
  /** A statement of the month is not on file: `total_facturado` is null, or a group's without that card's bill. */
  facturado_incomplete?: true;
};

/**
 * The «Detalle por mes» row the card and group payloads carry (the client DTO): the statement
 * frame plus the MONTH frame — the historial chart's two lines on the month's last day (today for
 * the current month, the plan tail after it), overlaid from the same sampled map the chart is
 * drawn from (`overlayBillingDetailMonthLines` in `creditCardChartSeries.ts`), so the table's
 * «Deuda en cuotas» and «Balance total» equal the chart point of the same month by construction.
 * Billed cuotas leave the plan debt on their pay-by (~10th of the next month), so a closed month
 * reads one billed cycle above its statement cupo here (·3333 2026-10: 5,6 M statement frame,
 * 7,5 M on the 31st).
 */
export type CcBillingDetailMonthRow = CcBillingDetailStatementRow & {
  /** Month frame: «deuda en cuotas» (the plan-debt walk) on the month's last day; null when the lines have none. */
  cupo_en_cuotas: number | null;
  /** Month frame: «saldo total» (the owed walk) on the month's last day; null when the lines have none. */
  balance_total: number | null;
};

export type CcFacturacionRow = {
  billing_month: string;
  close_date: string;
  close_date_iso: string;
  pay_by: string | null;
  pay_by_iso: string | null;
  /** Where the pay-by comes from: the statement's printed PAGAR HASTA, or derived from the close
   * (~10th of the next month) while no statement prints it — open and provisional months, and a
   * statement without the field. Null with no pay-by at all. */
  pay_by_source: "statement" | "derived" | null;
  /** What it billed in the card's billing currency itself (`cardBillingCurrency`). */
  facturado: number | null;
  /**
   * What the facturación billed in each of the card's other streams (`cardStreams` after the frame),
   * with its value in the billing currency and the rate it shows at (docs/any-currency-plan.md C3).
   */
  facturado_other_streams: CcFacturadoOtherStream[];
  /** Null too on a closed month whose statement in the frame is not on file. */
  facturado_total: number | null;
  cuota_a_pagar: number | null;
  /**
   * «Deuda en cuotas» in the statement frame: the plan cuotas not yet billed after this
   * facturación's close plus the month's tagged cuota purchases of unknown count — what the
   * statement prints as «saldo capital cuotas». The same post-close rule on every row, the open
   * month included (never the live cupo, which still holds the cuotas the open close will bill);
   * null only on a card with no plan ledger.
   */
  deuda_en_cuotas: number | null;
  /** No imported PDF close yet — facturado = únicos + cuota a pagar. */
  is_open_month: boolean;
  /** Closed at the bank, statement pending (feed SALDO INICIAL or a passed announced close). */
  is_provisional_close: boolean;
  /**
   * A cycle after the open facturación that already holds purchases: on a Santander close day the
   * closing facturación is still the open one while a purchase dated that day bills the next. Not
   * open and not closed; from the day after the close it is the open facturación.
   */
  is_next_cycle: boolean;
  /** Where `close_date` comes from; `estimated` = config cycle, nothing published by the bank. */
  close_date_source: CcCloseSource;
  /** Provisional month with the bank's total: what the app had estimated for it (únicos + cuotas). */
  provisional_estimate_total: number | null;
};

/** A facturación's billing in one non-frame currency. */
export type CcFacturadoOtherStream = {
  currency: string;
  /**
   * What it billed in the currency: null on a closed month with no statement in it; an open cycle
   * that has billed nothing in it yet reads 0.
   */
  amount: number | null;
  /** Its amount in the billing currency: at the rate it shows (`rate`) once rates apply, the debt frame (pay-by − 1) before. */
  billing_amount: number | null;
  /**
   * The rate the charges in this currency show at — `clp` and the expense lines: the rate actually
   * paid, today's while unpaid (`ccFacturacionStreamRate.ts`). Null on a card that never billed
   * in the currency, and on the rows before rates apply.
   */
  rate: number | null;
  rate_source: FacturacionStreamRateSource | null;
};

/** The card's streams after the frame stream (the facturación row's `facturado_other_streams` entries, in order). */
function otherStreams(accountId: number): CardStream[] {
  return cardStreams(accountId).filter((s) => !s.frame);
}

/** The row's entries, one per stream of the card after the frame's, from what each billed (absent: nothing). */
function facturadoOtherStreamEntries(
  accountId: number,
  billed: ReadonlyMap<string, { amount: number | null; frame: number | null }>
): CcFacturadoOtherStream[] {
  return otherStreams(accountId).map(({ currency }) => {
    const b = billed.get(currency);
    return { currency, amount: b?.amount ?? null, billing_amount: b?.frame ?? null, rate: null, rate_source: null };
  });
}

/** The row's entry in `currency`, if the card bills in it. */
export function facturadoOtherStreamIn(row: Pick<CcFacturacionRow, "facturado_other_streams">, currency: string): CcFacturadoOtherStream | null {
  return row.facturado_other_streams.find((f) => f.currency === currency) ?? null;
}

/**
 * An amount of another stream valued as debt in the card's billing frame `frame` for a facturación
 * paid by `payByIso` (the stored mid of pay-by − 1), to the frame's coin. Null when there is no
 * pay-by or no rate on file.
 */
function otherStreamToFrameAsDebt(amount: number, currency: string, frame: string, payByIso: string | null): number | null {
  if (!Number.isFinite(amount) || !payByIso) return null;
  const rate = debtFramePerUnit(currency, frame, payByFxDateIso(payByIso));
  return rate == null ? null : roundToCurrency(amount * rate, frame);
}

function pickSnapshotRow(
  rows: CcBillingMonthBalanceRow[],
  billingMonth: string
): CcBillingMonthBalanceRow | null {
  const forMonth = rows.filter(
    (r) => r.billing_month === billingMonth && r.as_of_kind !== "month_end"
  );
  const statement = forMonth.find((r) => r.as_of_kind === "statement");
  if (statement) return statement;
  const manual = forMonth.find((r) => r.as_of_kind === "manual");
  return manual ?? null;
}

/**
 * Cupo en cuotas of a billing month. The live cupo — every cuota still unpaid, the ones just
 * billed included (the bank's «cupo utilizado en cuotas») — is the OPEN month's frame. A closed
 * month, by statement or provisionally, carries its billed cuotas inside facturado, so its cupo is
 * the plan remainder after it. The rule used to key on the calendar month, which handed a month
 * closed on the 24th the live figure until the 31st and counted its billed cuotas twice: the
 * provisionally closed 2026-09 ·3333 row read 1x,xx M against an 8,xx M owed walk (first cuotas
 * only on statement-closed months, whose later cuotas the live figure already treats as paid).
 *
 * The live figure learns a cuota was billed from the statement that prints it, so while a month is
 * only provisionally closed its cuotas still count as unbilled there. The open month subtracts them
 * (`provisionalBilledCuotas`): the bank moved them into that month's facturado at the close, and
 * without it the open row carried them on top of the provisional row that already bills them —
 * 2026-10 ·3333 read 7,xx M of cuota debt against September's 5,xx M until the September
 * statement arrived.
 *
 * One rule for every reader, through {@link ccCupoFrame}: the detalle, the stored
 * `cc_billing_month_metrics` snapshot (which copies the detalle's rows) and the month-end
 * valuation fallback. The last two used to carry their own copies keyed on the calendar month —
 * the double count above — one of them on the UTC month, which turns at 21:00 Chile.
 */
function cupoEnCuotasForBillingMonth(
  billingMonth: string,
  cupoLive: number,
  openBillingMonth: string | null,
  remainingAfterMonth: ReadonlyMap<string, number>,
  pendingCuotaPurchases: ReadonlyMap<string, number>,
  provisionalBilledCuotas: number
): number {
  // Feed-typed cuota purchases with no plan yet are installment debt from their purchase date:
  // all of them are part of the debt «now», and a closed month still owes its own in full
  // (nothing of a cuota comercio is billed in its cycle; a precio contado's first cuota, which is,
  // is the one small overlap left until the statement's plan replaces the line).
  if (openBillingMonth && billingMonth === openBillingMonth) {
    let pending = 0;
    for (const v of pendingCuotaPurchases.values()) pending += v;
    return Math.max(0, cupoLive - provisionalBilledCuotas) + pending;
  }
  return cupoAfterCloseForBillingMonth(billingMonth, remainingAfterMonth, pendingCuotaPurchases);
}

/**
 * The post-close rule of {@link cupoEnCuotasForBillingMonth} applied to any billing month, the
 * open one included: the plan remainder after the month's close plus that month's tagged cuota
 * purchases of unknown count — the «saldo capital cuotas» a statement of that close prints.
 */
function cupoAfterCloseForBillingMonth(
  billingMonth: string,
  remainingAfterMonth: ReadonlyMap<string, number>,
  pendingCuotaPurchases: ReadonlyMap<string, number>
): number {
  return (remainingAfterMonth.get(billingMonth) ?? 0) + (pendingCuotaPurchases.get(billingMonth) ?? 0);
}

/** What decides a card's billing months — open, provisionally closed — and each month's cupo en cuotas. */
export type CcCupoFrame = {
  /** The card stopped billing (`cardStoppedBilling`): no provisional months. */
  inactive: boolean;
  /** The open facturación (`billingMonthForManualLedgerPurchase`, from the bank's close evidence). */
  openBillingMonth: string | null;
  /** Closed at the bank, statement not imported yet. */
  provisionalMonths: Set<string>;
  /** Cupo en cuotas of a billing month ({@link cupoEnCuotasForBillingMonth}), in the frame: Σ of {@link CcCupoFrame.cupoEnCuotasByStream}'s frame values. */
  cupoEnCuotas: (billingMonth: string) => number;
  /**
   * The cuotas left unbilled after a billing month's close ({@link cupoAfterCloseForBillingMonth}):
   * equal to `cupoEnCuotas` on a closed month, the post-close rule instead of the live figure
   * on the open one — the facturaciones' «deuda en cuotas» column. In the frame.
   */
  cupoAfterClose: (billingMonth: string) => number;
  /**
   * {@link CcCupoFrame.cupoEnCuotas} per stream (docs/history/card-statement-streams-plan.md §C: a plan is a
   * contract in its statement's currency, so each stream has its own cupo en cuotas — the bank states
   * the cupo per currency): the frame stream always, every other stream with plans or pending cuota
   * purchases; each in its currency (`native`) and in the frame (`frame`: a plan figure at the stored
   * mid on the month's pay-by − 1, `planStreamAmountInFrame`).
   */
  cupoEnCuotasByStream: (billingMonth: string) => Map<string, StreamPair>;
  /** {@link CcCupoFrame.cupoAfterClose} per stream, as {@link CcCupoFrame.cupoEnCuotasByStream}. */
  cupoAfterCloseByStream: (billingMonth: string) => Map<string, StreamPair>;
};

/**
 * One non-frame stream's plan schedule, natively in its currency (docs/history/card-statement-streams-plan.md
 * §C, S3b: a statement in any currency the card bills in carries cuota plans in that currency).
 */
export type CcPlanStream = {
  currency: string;
  /** The cuotas each facturación's close bills (`creditCardInstallmentPaymentsByBillingMonth`). */
  cuotasByMonth: ReadonlyMap<string, number>;
  /** The plan remainder after each calendar month (`installmentRemainingByCalendarMonth`). */
  remainingAfterMonth: ReadonlyMap<string, number>;
  /** The live «cupo utilizado en cuotas» (`liveCreditCardOutstanding`). */
  live: number;
};

/** The card's plan streams after the frame's (`cardNonFramePlanCurrencies`), natively; none on a card whose plans are all in its frame. */
export function nonFramePlanStreams(accountId: number): CcPlanStream[] {
  const currencies = cardNonFramePlanCurrencies(accountId);
  if (currencies.length === 0) return [];
  return getAggregationCached(cacheKeyCcBillingPart(accountId, "plan_streams"), () =>
    currencies.map((currency) => ({
      currency,
      cuotasByMonth: creditCardInstallmentPaymentsByBillingMonth(accountId, currency),
      remainingAfterMonth: installmentRemainingByCalendarMonth(accountId, currency),
      live: liveCreditCardOutstanding(accountId, currency) ?? 0,
    }))
  );
}

/**
 * The plan cuotas a facturación bills per stream, each in its currency (positive streams only): the
 * frame stream's `frameCuota` (the detalle's `ledgerMonths` figure) and every other stream's from its
 * schedule ({@link nonFramePlanStreams}).
 */
export function planCuotasByStream(accountId: number, billingMonth: string, frameCuota: number): Map<string, number> {
  const out = new Map<string, number>();
  out.set(cardBillingCurrency(accountId), frameCuota);
  for (const st of nonFramePlanStreams(accountId)) {
    const c = st.cuotasByMonth.get(billingMonth) ?? 0;
    if (c > 0) out.set(st.currency, c);
  }
  return out;
}

/**
 * The cuotas of {@link planCuotasByStream} in the card's billing frame: the frame stream's as they are
 * plus every other stream's at the stored mid on the facturación's pay-by − 1, to the frame's coin
 * — the facturación row's `cuota_a_pagar` and the detalle's `cuota_a_pagar_next_mes`.
 */
export function planCuotasInFrame(accountId: number, billingMonth: string, cuotas: ReadonlyMap<string, number>): number {
  const frame = cardBillingCurrency(accountId);
  let total = cuotas.get(frame) ?? 0;
  for (const [currency, c] of cuotas) {
    if (currency === frame) continue;
    total = roundToCurrency(total + planStreamAmountInFrame(accountId, currency, c, billingMonth, `Account ${accountId} ${currency.toUpperCase()} cuotas of ${billingMonth}`, frame), frame);
  }
  return total;
}

/**
 * The plan cuotas a detalle row bills per stream ({@link planCuotasByStream}), read back from the
 * row's statement-frame `cuota_a_pagar_next_mes`: the frame stream's is what is left of it once every
 * other stream's cuotas are taken out at their statement-frame value (the stored mid on the pay-by − 1).
 * A facturación row shows its cuotas at its own rates: {@link facturacionRowPlanCuotasByStream}.
 */
export function facturacionPlanCuotasByStream(accountId: number, billingMonth: string, rowCuotaAPagar: number | null): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const others = planCuotasByStream(accountId, billingMonth, 0);
  others.delete(frame);
  const othersInFrame = planCuotasInFrame(accountId, billingMonth, others);
  return new Map([[frame, roundToCurrency((rowCuotaAPagar ?? 0) - othersInFrame, frame)], ...others]);
}

/**
 * `cuotas` of plan stream `currency` (≠ the frame) as a facturación row counts them in the frame: at
 * the rate the row shows that stream at (its entry's `rate`: the paid rate, today's mid while
 * unpaid, the pay-by − 1 mid — `applyFacturacionStreamRates`), so the stream's cuotas are valued
 * in `cuota_a_pagar` exactly as they are inside its `billing_amount` and `facturado_total`; a row
 * whose rates are not applied yet (the bundle's base) at the statement frame (the stored mid on the
 * facturación's pay-by − 1). To the frame's coin.
 */
export function facturacionRowStreamCuotaInFrame(
  accountId: number,
  row: Pick<CcFacturacionRow, "billing_month" | "facturado_other_streams">,
  currency: string,
  cuotas: number,
  frame: string
): number {
  if (cuotas === 0) return 0;
  const entry = facturadoOtherStreamIn(row, currency);
  if (!entry) throw new Error(`Account ${accountId}: facturación ${row.billing_month} has no ${currency.toUpperCase()} side for its ${currency.toUpperCase()} cuota plans`);
  if (entry.rate == null) {
    return planStreamAmountInFrame(accountId, currency, cuotas, row.billing_month, `Account ${accountId} ${currency.toUpperCase()} cuotas of ${row.billing_month}`, frame);
  }
  return roundToCurrency(cuotas * entry.rate, frame);
}

/**
 * The plan cuotas a facturación row bills per stream, each in its currency: every other stream's
 * from its schedule ({@link planCuotasByStream}), the frame stream's what is left of the row's
 * `cuota_a_pagar` once those are taken out as the row values them
 * ({@link facturacionRowStreamCuotaInFrame}).
 */
export function facturacionRowPlanCuotasByStream(
  accountId: number,
  row: Pick<CcFacturacionRow, "billing_month" | "cuota_a_pagar" | "facturado_other_streams">
): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const others = planCuotasByStream(accountId, row.billing_month, 0);
  others.delete(frame);
  let othersInFrame = 0;
  for (const [currency, c] of others) {
    othersInFrame = roundToCurrency(othersInFrame + facturacionRowStreamCuotaInFrame(accountId, row, currency, c, frame), frame);
  }
  return new Map([[frame, roundToCurrency((row.cuota_a_pagar ?? 0) - othersInFrame, frame)], ...others]);
}

/**
 * One stream of a facturación as the card payload serves it (docs/history/card-statement-streams-plan.md §B,
 * `CcFacturacionStreamDto`): every stream, the frame's included, is this object.
 */
export type CcFacturacionStream = {
  currency: string;
  facturado: number | null;
  cuota_a_pagar: number | null;
  deuda_en_cuotas: number | null;
  billing_amount: number | null;
  rate: number | null;
  rate_source: FacturacionStreamRateSource | null;
};

/** A facturación row as the card payload serves it: `facturado` + `facturado_other_streams` become `streams`, the frame first. */
export type CcFacturacionServedRow = Omit<CcFacturacionRow, "facturado" | "facturado_other_streams"> & {
  streams: CcFacturacionStream[];
};

/**
 * What one facturación's historial bar is built from, in the card's billing frame: the frame stream's
 * facturado and its own cuotas, every stream's cuotas, and each other stream's facturado less its
 * cuotas (in its currency and in the frame), so the bar's segments add up to the row's total whatever
 * stream the cuotas are in.
 */
export type CcFacturacionBarParts = {
  billing_month: string;
  facturado_total: number | null;
  /** {@link facturacionBillUnknown}: no bar is drawn. */
  unknown?: boolean;
  /** Σ of every stream's `billing_amount` (nulls as 0): the total of a row that states none. */
  streams_total: number;
  frame_facturado: number | null;
  frame_cuotas: number | null;
  /** Every stream's cuotas in the frame (the row's `cuota_a_pagar`). */
  cuotas: number | null;
  others: { currency: string; amount: number | null; billing_amount: number | null }[];
};

/** One facturación row's plan cuotas per stream: in each stream's currency and as the row counts them in the frame. */
export type RowStreamCuotas = { cuotas: Map<string, number>; frameCuota: number; cuotaInFrame: Map<string, number> };

function rowStreamCuotas(accountId: number, frame: string, row: CcFacturacionRow): RowStreamCuotas {
  const cuotas = facturacionRowPlanCuotasByStream(accountId, row);
  const frameCuota = cuotas.get(frame) ?? 0;
  if (frameCuota < 0) {
    throw new Error(`Account ${accountId}: facturación ${row.billing_month}'s other streams' cuotas (in the frame) exceed its cuota a pagar ${row.cuota_a_pagar}`);
  }
  const cuotaInFrame = new Map<string, number>([[frame, frameCuota]]);
  for (const [currency, c] of cuotas) {
    if (currency !== frame) cuotaInFrame.set(currency, facturacionRowStreamCuotaInFrame(accountId, row, currency, c, frame));
  }
  const cuotasTotal = sumInCurrency([...cuotaInFrame.values()], frame);
  if (cuotasTotal !== (row.cuota_a_pagar ?? 0)) {
    throw new Error(`Account ${accountId}: facturación ${row.billing_month}'s streams bill ${cuotasTotal} of cuotas in the frame, its cuota a pagar is ${row.cuota_a_pagar}`);
  }
  return { cuotas, frameCuota, cuotaInFrame };
}

/**
 * One facturación's bar parts, from the same per-stream frame figures as its row: a stream's cuotas
 * are in the bar exactly when they are in `facturado_total`, i.e. when the stream bills in the row
 * (the frame stream: a `facturado`; any other: a `billing_amount`, which holds its cuotas). A stream
 * whose cuotas bill with no statement of its currency in the month (no billing amount) is in neither.
 * Asserted: the bar's segments add up to `facturado_total` whenever the row states one.
 */
export function facturacionBarPartsOf(accountId: number, frame: string, row: CcFacturacionRow, rc: RowStreamCuotas): CcFacturacionBarParts {
  const cuotasInBar: number[] = row.facturado != null ? [rc.frameCuota] : [];
  const others: CcFacturacionBarParts["others"] = [];
  for (const entry of row.facturado_other_streams) {
    if (entry.currency === frame) throw new Error(`Facturación ${row.billing_month} lists its frame ${frame} as another stream`);
    if (entry.amount == null && entry.billing_amount == null) continue;
    const c = rc.cuotas.get(entry.currency) ?? 0;
    const inFrame = rc.cuotaInFrame.get(entry.currency) ?? 0;
    if (entry.billing_amount != null) cuotasInBar.push(inFrame);
    others.push({
      currency: entry.currency,
      // A stream with no cuotas keeps its figures as they are (nothing to take out).
      amount: entry.amount == null || c === 0 ? entry.amount : roundToCurrency(entry.amount - c, entry.currency),
      billing_amount: entry.billing_amount == null || inFrame === 0 ? entry.billing_amount : roundToCurrency(entry.billing_amount - inFrame, frame),
    });
  }
  const cuotas = sumInCurrency(cuotasInBar, frame);
  const streamsTotal = sumInCurrency([row.facturado ?? 0, ...row.facturado_other_streams.map((f) => f.billing_amount ?? 0)], frame);
  const parts: CcFacturacionBarParts = {
    billing_month: row.billing_month,
    facturado_total: row.facturado_total,
    unknown: facturacionBillUnknown(row, row.facturado),
    streams_total: streamsTotal,
    frame_facturado: row.facturado,
    frame_cuotas: rc.frameCuota > 0 ? rc.frameCuota : null,
    cuotas: cuotas > 0 ? cuotas : null,
    others,
  };
  if (row.facturado_total != null) {
    const barTotal = sumInCurrency(
      [
        cuotas,
        row.facturado != null ? row.facturado - rc.frameCuota : 0,
        ...others.map((o) => o.billing_amount ?? 0),
      ],
      frame
    );
    if (barTotal !== row.facturado_total) {
      throw new Error(`Account ${accountId}: facturación ${row.billing_month}'s bar adds up to ${barTotal} in the frame, its total is ${row.facturado_total}`);
    }
  }
  return parts;
}

/**
 * The historial bars' parts of a card's facturaciones (rates applied), without the served rows: what
 * a caller drawing only bars reads (the daily historial), so it never builds the rows' «deuda en
 * cuotas» readers. The same parts {@link servedFacturaciones} returns.
 */
export function facturacionBarParts(accountId: number, rows: readonly CcFacturacionRow[]): CcFacturacionBarParts[] {
  const frame = cardBillingCurrency(accountId);
  return rows.map((row) => facturacionBarPartsOf(accountId, frame, row, rowStreamCuotas(accountId, frame, row)));
}

/**
 * The served rows of a card's facturaciones (rates applied) and their historial bars' parts
 * ({@link facturacionBarParts}). Each row's streams: the frame stream (its facturado, its own cuotas,
 * its «deuda en cuotas»), then every other stream that has anything in the row (a figure or a rate),
 * in the card's stream order. Asserted on every row: Σ `billing_amount` = `facturado_total` (when the
 * row states one), Σ every stream's cuotas in the frame (at the rate the row shows that stream at,
 * `facturacionRowStreamCuotaInFrame`) = `cuota_a_pagar`, Σ the streams' «deuda en cuotas» in the
 * frame = the row's, and the bar's segments = `facturado_total`.
 */
export function servedFacturaciones(
  accountId: number,
  rows: readonly CcFacturacionRow[]
): { rows: CcFacturacionServedRow[]; bars: CcFacturacionBarParts[] } {
  const frame = cardBillingCurrency(accountId);
  const deudaOf = facturacionDeudaByStreamReader(accountId);
  const servedRows: CcFacturacionServedRow[] = [];
  const bars: CcFacturacionBarParts[] = [];
  for (const row of rows) {
    const rc = rowStreamCuotas(accountId, frame, row);
    const { cuotas, frameCuota } = rc;
    const deuda = deudaOf(row);
    const { facturado: _f, facturado_other_streams, ...rest } = row;
    const streams: CcFacturacionStream[] = [
      {
        currency: frame,
        facturado: row.facturado,
        cuota_a_pagar: frameCuota > 0 ? frameCuota : null,
        deuda_en_cuotas: deuda?.get(frame) ?? null,
        billing_amount: row.facturado,
        rate: null,
        rate_source: null,
      },
    ];
    const currencies = [...facturado_other_streams.map((f) => f.currency), ...cuotas.keys(), ...(deuda?.keys() ?? [])];
    for (const currency of new Set(currencies)) {
      if (currency === frame) continue;
      const entry = facturado_other_streams.find((f) => f.currency === currency);
      if (!entry) throw new Error(`Account ${accountId}: facturación ${row.billing_month} has ${currency.toUpperCase()} cuotas but no ${currency.toUpperCase()} stream`);
      const c = cuotas.get(currency) ?? 0;
      const stream: CcFacturacionStream = {
        currency,
        facturado: entry.amount,
        cuota_a_pagar: c > 0 ? c : null,
        deuda_en_cuotas: deuda?.get(currency) ?? null,
        billing_amount: entry.billing_amount,
        rate: entry.rate,
        rate_source: entry.rate_source,
      };
      // A stream is in the row when it has a figure in it, or the rate the row shows it at (a closed month with no statement in it has neither).
      if ([stream.facturado, stream.billing_amount, stream.cuota_a_pagar, stream.deuda_en_cuotas, stream.rate].some((v) => v != null)) {
        streams.push(stream);
      }
    }
    const streamsTotal = sumInCurrency(streams.map((st) => st.billing_amount ?? 0), frame);
    if (row.facturado_total != null && streamsTotal !== row.facturado_total) {
      throw new Error(`Account ${accountId}: facturación ${row.billing_month}'s streams bill ${streamsTotal} in the frame, its total is ${row.facturado_total}`);
    }
    servedRows.push({ ...rest, streams });
    bars.push(facturacionBarPartsOf(accountId, frame, row, rc));
  }
  return { rows: servedRows, bars };
}

/**
 * Each facturación row's «deuda en cuotas» per stream, in each stream's currency: null on a row
 * without one (a card with no plan ledger). A card whose cupo frame has the frame stream alone reads the
 * row's figure as the frame stream's; any other reads `ccCupoFrame(...).cupoAfterCloseByStream`, whose
 * frame values must add up to the row's figure.
 */
function facturacionDeudaByStreamReader(accountId: number): (row: CcFacturacionRow) => Map<string, number> | null {
  const frame = cardBillingCurrency(accountId);
  let otherStreamsInCupo = cardNonFramePlanCurrencies(accountId).length > 0;
  if (!otherStreamsInCupo) {
    for (const byStream of pendingCuotaPurchasesByStream(accountId).values()) {
      for (const c of byStream.keys()) if (c !== frame) otherStreamsInCupo = true;
    }
  }
  let cupoFrame: CcCupoFrame | null = null;
  return (row) => {
    if (row.deuda_en_cuotas == null) return null;
    if (!otherStreamsInCupo) return new Map([[frame, row.deuda_en_cuotas]]);
    cupoFrame ??= ccCupoFrame(accountId, planScheduleMonthsForStream(accountId, frame));
    const byStream = cupoFrame.cupoAfterCloseByStream(row.billing_month);
    const total = roundToCurrency(streamsFrameSum(byStream), frame);
    if (total !== row.deuda_en_cuotas) {
      throw new Error(`Account ${accountId}: facturación ${row.billing_month}'s streams owe ${total} of cuotas in the frame, its deuda en cuotas is ${row.deuda_en_cuotas}`);
    }
    return new Map([...byStream].map(([currency, p]) => [currency, p.native] as const));
  };
}

/**
 * A facturación's «deuda en cuotas» per stream as a figure of the card's billing frame (each stream's
 * frame value of `ccCupoFrame(...).cupoAfterCloseByStream`, to the frame's coin): what a reader holding
 * only the served streams (their native figures) needs to take one stream out of the row's total.
 */
export function facturacionDeudaFrameByStream(accountId: number, billingMonth: string): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const byStream = ccCupoFrame(accountId, planScheduleMonthsForStream(accountId, frame)).cupoAfterCloseByStream(billingMonth);
  return new Map([...byStream].map(([currency, p]) => [currency, roundToCurrency(p.frame, frame)] as const));
}

/**
 * The cupo frame of one card, in its billing frame (`cardBillingCurrency`): per stream (a plan is a
 * contract in its statement's currency), each stream's figure in its currency and in the frame, the
 * card's figure the sum of the frame values. `ledgerMonths` is the frame stream's plan schedule by
 * facturación, full history (the detalle's cuota-a-pagar source): what a provisional close billed is
 * read from it (another stream's from its own schedule). Another stream's plan remainder of a month is
 * valued in that month's statement frame (the stored mid on its pay-by − 1), the rule every non-frame
 * one-shot line billed in that facturación follows in the same detalle row (`debtCardLineFrameAmount`).
 */
export function ccCupoFrame(accountId: number, ledgerMonths: readonly CcInstallmentMonthRow[]): CcCupoFrame {
  const inactive = cardStoppedBilling(accountId);
  // Closed at the bank, statement pending: a row even without bucket lines, statement-framed.
  const provisionalMonths = inactive
    ? new Set<string>()
    : provisionallyClosedBillingMonthsForAccount(accountId);
  const openBillingMonth = billingMonthForManualLedgerPurchase(accountId);
  const frame = cardBillingCurrency(accountId);
  const cupoLive = liveCreditCardOutstanding(accountId, frame) ?? 0;
  const remainingAfterMonth = installmentRemainingByCalendarMonth(accountId, frame);
  const pendingByMonth = pendingCuotaPurchasesByStream(accountId);
  const others = nonFramePlanStreams(accountId);
  const otherCurrencies = new Set(others.map((s) => s.currency));
  for (const byStream of pendingByMonth.values()) for (const c of byStream.keys()) if (c !== frame) otherCurrencies.add(c);
  // The frame stream's pending cuota purchases (every one, when no other stream has any: the frame
  // stream's figure is then the card's, `cuotaPurchaseLinesByBucketMonth`).
  const pendingCuotaPurchases =
    otherCurrencies.size === 0 ? cuotaPurchaseLinesByBucketMonth(accountId) : pendingNativeByMonth(pendingByMonth, frame);
  // Cuotas the bank billed at a close whose statement has not arrived (see the cupo rule), per stream.
  const provisionalBilled = (cuotaOf: (bm: string) => number): number => {
    let sum = 0;
    for (const bm of provisionalMonths) {
      if (openBillingMonth == null || bm < openBillingMonth) sum += cuotaOf(bm);
    }
    return sum;
  };
  const provisionalBilledCuotas = provisionalBilled((bm) => cuotaAPagarNextMes(bm, ledgerMonths));
  const streamOf = new Map(others.map((s) => [s.currency, s] as const));
  const otherStream = (currency: string, billingMonth: string, after: boolean): StreamPair | null => {
    const st = streamOf.get(currency);
    const pending = pendingByMonth.get(billingMonth)?.get(currency) ?? { native: 0, frame: 0 };
    let plan: number;
    let pendingPair: StreamPair = pending;
    if (!after && openBillingMonth && billingMonth === openBillingMonth) {
      const live = st?.live ?? 0;
      plan = Math.max(0, live - provisionalBilled((bm) => st?.cuotasByMonth.get(bm) ?? 0));
      pendingPair = { native: 0, frame: 0 };
      for (const byStream of pendingByMonth.values()) {
        const p = byStream.get(currency);
        if (p) pendingPair = { native: pendingPair.native + p.native, frame: pendingPair.frame + p.frame };
      }
    } else {
      plan = st?.remainingAfterMonth.get(billingMonth) ?? 0;
    }
    const native = roundToCurrency(plan + pendingPair.native, currency);
    const value = roundToCurrency(
      (plan !== 0 ? planStreamAmountInFrame(accountId, currency, plan, billingMonth, `Account ${accountId} ${currency.toUpperCase()} cupo en cuotas of ${billingMonth}`, frame) : 0) +
        pendingPair.frame,
      frame
    );
    return native === 0 && value === 0 ? null : { native, frame: value };
  };
  const byStream = (billingMonth: string, after: boolean): Map<string, StreamPair> => {
    const f = roundToCurrency(
      after
        ? cupoAfterCloseForBillingMonth(billingMonth, remainingAfterMonth, pendingCuotaPurchases)
        : cupoEnCuotasForBillingMonth(billingMonth, cupoLive, openBillingMonth, remainingAfterMonth, pendingCuotaPurchases, provisionalBilledCuotas),
      frame
    );
    const out = new Map<string, StreamPair>([[frame, { native: f, frame: f }]]);
    for (const currency of otherCurrencies) {
      const pair = otherStream(currency, billingMonth, after);
      if (pair) out.set(currency, pair);
    }
    return out;
  };
  return {
    inactive,
    openBillingMonth,
    provisionalMonths,
    cupoEnCuotas: (billingMonth) => roundToCurrency(streamsFrameSum(byStream(billingMonth, false)), frame),
    cupoAfterClose: (billingMonth) => roundToCurrency(streamsFrameSum(byStream(billingMonth, true)), frame),
    cupoEnCuotasByStream: (billingMonth) => byStream(billingMonth, false),
    cupoAfterCloseByStream: (billingMonth) => byStream(billingMonth, true),
  };
}

/** The native amounts of `currency`'s pending cuota purchases per open-bucket month. */
function pendingNativeByMonth(pendingByMonth: ReadonlyMap<string, ReadonlyMap<string, StreamPair>>, currency: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [bm, byStream] of pendingByMonth) {
    const p = byStream.get(currency);
    if (p) out.set(bm, p.native);
  }
  return out;
}

export type { CcStatementSlotByCurrency } from "./ccBillingStatementSlots.js";

/**
 * What a slot's statements billed, per stream: one entry per statement of the slot (the card's
 * stream in its currency, `streamStatementFacturado`), in its currency and in the card's billing frame.
 */
type SlotFacturado = {
  /** The frame stream's statement's facturado; null when the slot has none or it billed nothing. */
  frame: number | null;
  /** Each other stream's statement: what it billed in its currency and that in the frame (debt frame). */
  otherStreams: Map<string, { amount: number; frame: number }>;
};

/**
 * Each statement of a slot through `streamStatementFacturado`, as its stream. Another stream's frame
 * value is the debt frame of the FACTURACIÓN's pay-by (`payByIso`), else of the statement's own; an
 * amount with no rate on file either way throws — a total that left it out would read the month short.
 */
function slotFacturado(accountId: number, frame: string, slot: CcStatementSlotByCurrency, payByIso: string | null): SlotFacturado {
  const streams = new Map(cardStreams(accountId).map((s) => [s.currency, s]));
  const out: SlotFacturado = { frame: null, otherStreams: new Map() };
  for (const [currency, st] of slot) {
    const stream = streams.get(currency);
    if (!stream) throw new Error(`Account ${accountId}: statement ${st.id} is in ${currency.toUpperCase()}, a currency none of the card's streams is in`);
    const derived = streamStatementFacturado(stream, st);
    if (stream.frame) {
      out.frame = derived.frame;
      continue;
    }
    const amount = derived.amount ?? 0;
    const value = otherStreamToFrameAsDebt(amount, currency, frame, payByIso) ?? derived.frame;
    if (value == null) {
      if (amount !== 0) {
        throw new Error(
          `Account ${accountId} statement ${st.statement_date}: no ${currency.toUpperCase()} debt-frame rate ` +
            `for its facturado (pay-by ${payByIso ?? "unknown"})`
        );
      }
      out.otherStreams.set(currency, { amount, frame: 0 });
      continue;
    }
    out.otherStreams.set(currency, { amount, frame: value });
  }
  return out;
}

/** What a billing-month statement slot billed in each stream a statement of it is in (0 when it billed none). */
export function facturadoByCurrencyForStatementSlot(accountId: number, slot: CcStatementSlotByCurrency): Record<string, number> {
  const streams = new Map(cardStreams(accountId).map((s) => [s.currency, s]));
  const out: Record<string, number> = {};
  for (const [currency, st] of slot) {
    const stream = streams.get(currency);
    if (!stream) throw new Error(`Account ${accountId}: statement ${st.id} is in ${currency.toUpperCase()}, a currency none of the card's streams is in`);
    out[currency] = streamStatementFacturado(stream, st).amount ?? 0;
  }
  return out;
}

/**
 * Every stream's facturado of a billing month's imported statements: the total in the card's billing
 * frame `frame` (header or line-derived) and the parts per stream — each in its currency and in the frame.
 */
function facturadoTotalForStatementSlot(
  accountId: number,
  frame: string,
  slot: CcStatementSlotByCurrency
): { total: number; byStream: Map<string, StreamPair> } | null {
  const primary = primaryStatementOfSlot(accountId, slot);
  if (!primary) return null;
  const { pay_by_iso: payByIso } = resolveFacturacionPayBy(accountId, slot, primary);
  const billed = slotFacturado(accountId, frame, slot, payByIso);
  // A statement in credit bills a negative amount (`statementHeaderFacturado`): the total may be
  // 0 or below, and is still what the statements billed.
  if (billed.frame == null && billed.otherStreams.size === 0) return null;
  const byStream = new Map<string, StreamPair>();
  if (billed.frame != null) byStream.set(frame, { native: billed.frame, frame: billed.frame });
  let total = billed.frame ?? 0;
  for (const [currency, f] of billed.otherStreams) {
    total = roundToCurrency(total + f.frame, frame);
    byStream.set(currency, { native: f.amount, frame: f.frame });
  }
  return { total, byStream };
}

/**
 * One stream's displayed open-month facturado before rounding: its lines less its pending cuota
 * purchases, clamped at zero — the primary statement's rule, applied to every stream on its own
 * (docs/history/card-statement-streams-plan.md: one model; a stream whose open cycle nets a credit shows 0,
 * whatever the other streams bill). Display only: what the cycle nets to, credit included, is
 * `charges − pendingCuotaPurchases` itself (`OpenMonthStreams.net`).
 */
function openMonthFacturadoFrameSum(charges: number, pendingCuotaPurchases: number): number {
  const net = charges - pendingCuotaPurchases;
  return net > 0 ? net : 0;
}

/**
 * An open (or provisionally closed, by the app's estimate) cycle's figures per stream, each in its
 * currency and in the card's billing frame, in two readings:
 * - `shown`: the facturado the facturación row and the detalle show so far, each stream clamped at
 *   zero ({@link openMonthFacturadoFrameSum});
 * - `net`: what the stream's cycle nets to, a credit included — the reading of every balance (the
 *   detalle row's `balance_statement` and per-stream balances, so the month-end anchors and the open
 *   roll's base), and of what a payment row still owes («Upcoming», `cardPayments`).
 */
export type OpenMonthStreams = {
  shown: Map<string, StreamPair>;
  net: Map<string, StreamPair>;
  /** The streams whose open cycle has a line that bills something. */
  withLines: Set<string>;
  /** Σ of `shown` in the frame, to its coin. */
  shownTotal: number;
  /** Σ of `net` in the frame, to its coin. */
  netTotal: number;
};

/**
 * What the open cycle of a billing month bills so far, per stream (every stream of the card, the frame
 * first, `cardStreams`): its one-shot lines (payments out: a PAGO in the open cycle settles the
 * *prior* facturación, so it must not reduce this cycle's billed únicos — pasted «últimos
 * movimientos» always carry the prior bill's PAGO; refunds net in) less its feed-typed cuota
 * purchases of unknown count (not billed in their cycle — `ccFeedCuotaPurchases.ts`); each stream
 * adds its plans' cuotas billed at the month's close (`cuotas`, per stream in its currency,
 * {@link planCuotasByStream}: a plan is a contract in its statement's currency, so a dollar plan's
 * cuotas are the dollar stream's facturado), another stream's in the frame at the stored mid on the
 * month's pay-by − 1. Both readings of {@link OpenMonthStreams}: shown (clamped at zero per stream,
 * the lines only) and net. Each in its currency (to its coin) and in the frame (to the frame's coin).
 */
function openMonthStreamFacturado(accountId: number, billingMonth: string, cuotas: ReadonlyMap<string, number>): OpenMonthStreams {
  const frame = cardBillingCurrency(accountId);
  const charges = openCycleChargesByStream(accountId, billingMonth);
  const pending = pendingCuotaPurchasesByStream(accountId).get(billingMonth) ?? new Map<string, StreamPair>();
  const shown = new Map<string, StreamPair>();
  const net = new Map<string, StreamPair>();
  const withLines = new Set<string>();
  for (const { currency, frame: isFrame } of cardStreams(accountId)) {
    const c = charges.get(currency) ?? { native: 0, frame: 0 };
    const p = pending.get(currency) ?? { native: 0, frame: 0 };
    if (c.native !== 0 || c.frame !== 0) withLines.add(currency);
    const cuotaAPagar = cuotas.get(currency) ?? 0;
    if (isFrame) {
      const v = roundToCurrency(openMonthFacturadoFrameSum(c.frame, p.frame) + cuotaAPagar, frame);
      shown.set(currency, { native: v, frame: v });
      const n = roundToCurrency(c.frame - p.frame + cuotaAPagar, frame);
      net.set(currency, { native: n, frame: n });
      continue;
    }
    const n = { native: roundToCurrency(c.native - p.native, currency), frame: roundToCurrency(c.frame - p.frame, frame) };
    const lines = openMonthFacturadoFrameSum(c.native, p.native) > 0 ? n : { native: 0, frame: 0 };
    if (cuotaAPagar === 0) {
      net.set(currency, n);
      shown.set(currency, lines);
      continue;
    }
    // The stream's plans bill their cuotas at its close: part of what its open cycle bills.
    withLines.add(currency);
    const cuotaFrame = planStreamAmountInFrame(accountId, currency, cuotaAPagar, billingMonth, `Account ${accountId} ${currency.toUpperCase()} cuotas of ${billingMonth}`, frame);
    net.set(currency, { native: roundToCurrency(n.native + cuotaAPagar, currency), frame: roundToCurrency(n.frame + cuotaFrame, frame) });
    shown.set(currency, { native: roundToCurrency(lines.native + cuotaAPagar, currency), frame: roundToCurrency(lines.frame + cuotaFrame, frame) });
  }
  for (const currency of charges.keys()) {
    if (!shown.has(currency)) throw new Error(`Account ${accountId}: open-cycle lines in ${currency.toUpperCase()}, a currency none of the card's streams is in`);
  }
  return {
    shown,
    net,
    withLines,
    shownTotal: roundToCurrency(streamsFrameSum(shown), frame),
    netTotal: roundToCurrency(streamsFrameSum(net), frame),
  };
}

/**
 * What a facturación row's cycle nets to per stream, in each stream's currency, a credit included —
 * the reading of what is still owed on it (`cardPayments` for «Upcoming», `ccOwedByCurrency`
 * for the bank cupo check): a statement-closed or feed-observed row's own figures (`facturado`, each
 * `facturado_other_streams` amount; a stream with no statement reads 0); an open row's, or a provisional
 * row's the app estimated, `OpenMonthStreams.net` (the frame stream with the row's `cuota_a_pagar`),
 * where the row's displayed facturado clamps each stream at zero and would drop a credit.
 */
export function facturacionNetByStream(
  accountId: number,
  row: Pick<CcFacturacionRow, "billing_month" | "is_open_month" | "is_provisional_close" | "cuota_a_pagar" | "facturado" | "facturado_other_streams">
): Record<string, number> {
  const estimated = row.is_open_month || (row.is_provisional_close && feedBillingCloseForMonth(accountId, row.billing_month) == null);
  const out: Record<string, number> = {};
  if (estimated) {
    const cuotas = facturacionRowPlanCuotasByStream(accountId, row);
    for (const [currency, p] of openMonthStreamFacturado(accountId, row.billing_month, cuotas).net) out[currency] = p.native;
    return out;
  }
  return facturacionRowFigures(row, cardBillingCurrency(accountId));
}

/**
 * A facturación row's own figures per stream, in each stream's currency: `facturado` in the card's
 * billing frame `frame`, each `facturado_other_streams` entry's amount (a stream with none reads 0).
 */
export function facturacionRowFigures(
  row: Pick<CcFacturacionRow, "billing_month" | "facturado" | "facturado_other_streams">,
  frame: string
): Record<string, number> {
  const out: Record<string, number> = { [frame]: row.facturado ?? 0 };
  for (const f of row.facturado_other_streams) {
    if (f.currency === frame) {
      throw new Error(`Facturación ${row.billing_month} lists its frame ${frame} as another stream`);
    }
    out[f.currency] = f.amount ?? 0;
  }
  return out;
}

/**
 * Open-month facturado from imported statement lines only (matches facturación modal scope), in the
 * card's billing frame: Σ over the streams of each one's clamped open-cycle lines
 * (`openMonthStreamFacturado`'s shown reading, without the cuotas) — the displayed figure, which
 * the daily plan tail splits the open carry by (`ccInstallmentDebtDaily.ts`, clamped to the carry). PAGOs are NOT netted: they belong to the balance
 * roll-forward only (see `buildBillingDetailByMonthInner`).
 */
export function facturadoFromOpenMonthStatementLines(accountId: number, billingMonth: string): number {
  return openMonthStreamFacturado(accountId, billingMonth, new Map()).shownTotal;
}

/** A feed-typed cuota purchase still waiting for its plan: the count is not known yet. */
export type CcPendingCuotaPurchase = {
  statement_line_id: number;
  merchant: string | null;
  /** Purchase date (ISO) — installment debt from this day, like a plan's contract. */
  purchase_date: string;
  /** Full principal in the card's billing frame: what the feed listed, a non-frame principal in its bucket's debt frame. */
  amount: number;
  kind: CcCuotaPurchaseKind;
  /** The open-bucket facturación the line sits in (`YYYY-MM`). */
  billing_month: string;
};

/**
 * Feed-typed cuota purchases whose plan is not known yet (`cuota_purchase_kind`, see
 * `ccFeedCuotaPurchases.ts`). A line a plan already supersedes is excluded — the plan carries it.
 * One list for every reader: the cupo figures, the daily «deuda en cuotas» walk, the projected
 * rows and the card page's «¿cuántas cuotas?» notice.
 */
export function pendingCuotaPurchaseLines(accountId: number): CcPendingCuotaPurchase[] {
  const frame = cardBillingCurrency(accountId);
  const out: CcPendingCuotaPurchase[] = [];
  for (const r of openCycleCuotaPurchaseLines(accountId)) {
    const bm = parseOpenWebPasteBillingMonth(r.source_pdf);
    if (!bm) continue;
    const purchaseDate =
      parseDdMmYyToIso(String(r.transaction_date ?? "")) ?? parseDdMmYyToIso(String(r.posting_date ?? ""));
    if (!purchaseDate) {
      throw new Error(`Cuota purchase line ${r.id} (${r.merchant ?? "?"}) has no parseable date`);
    }
    out.push({
      statement_line_id: r.id,
      merchant: r.merchant,
      purchase_date: purchaseDate,
      amount: pendingCuotaPrincipal(accountId, frame, r),
      kind: r.cuota_purchase_kind,
      billing_month: bm,
    });
  }
  return out;
}

/**
 * A pending cuota purchase's principal in the card's billing frame `frame`: a frame line's amount
 * as listed, a line in any other currency in the debt frame of its bucket (`debtFrameAmount`, which
 * throws when no rate is on file — the cupo figures would otherwise carry the purchase as 0).
 */
function pendingCuotaPrincipal(accountId: number, frame: string, r: OpenCycleCuotaPurchaseLine): number {
  if (r.amount == null) throw new Error(`Cuota purchase line ${r.id} has no amount`);
  if (r.currency === frame) return Math.abs(r.amount);
  return debtFrameAmount(
    Math.abs(r.amount),
    r.currency,
    frame,
    debtFrameFxDateIso(accountId, r.statement_date),
    `Account ${accountId} cuota purchase line ${r.id}`
  );
}

/**
 * The pending cuota purchases ({@link pendingCuotaPurchaseLines}) per open-bucket month and stream:
 * each in its line's currency and in the card's billing frame (its principal as the cupo figures
 * count it, {@link pendingCuotaPrincipal}).
 */
export function pendingCuotaPurchasesByStream(accountId: number): Map<string, Map<string, StreamPair>> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, Map<string, StreamPair>>();
  for (const r of openCycleCuotaPurchaseLines(accountId)) {
    const bm = parseOpenWebPasteBillingMonth(r.source_pdf);
    if (!bm) continue;
    if (r.amount == null) throw new Error(`Cuota purchase line ${r.id} has no amount`);
    const byStream = out.get(bm) ?? new Map<string, StreamPair>();
    const cur = byStream.get(r.currency) ?? { native: 0, frame: 0 };
    byStream.set(r.currency, {
      native: addStoredIn(cur.native, Math.abs(r.amount), r.currency),
      frame: roundToCurrency(cur.frame + pendingCuotaPrincipal(accountId, frame, r), frame),
    });
    out.set(bm, byStream);
  }
  return out;
}

/** Σ of {@link pendingCuotaPurchaseLines} (in the card's billing frame) per open-bucket month. */
function cuotaPurchaseLinesByBucketMonth(accountId: number): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, number>();
  for (const p of pendingCuotaPurchaseLines(accountId)) {
    out.set(p.billing_month, roundToCurrency((out.get(p.billing_month) ?? 0) + p.amount, frame));
  }
  return out;
}

/**
 * What a next-cycle facturación (a Santander close day's purchases, see `is_next_cycle`) adds to
 * the card's debt in one stream (`currency`) beside its payments: its one-shot lines in that stream,
 * credits netted and never clamped — the same lines `ccOwedByCurrency` adds
 * (`oneShotNetInStream`) — less the stream's feed-typed cuota purchases, which the glance counts on
 * their own. Payments and debt transfers stay out: they settle earlier facturaciones, by date. To
 * the currency's coin (the glance's segments add it up).
 */
export function nextCycleOneShotNet(accountId: number, billingMonth: string, currency: string): number {
  const pending = pendingCuotaPurchasesByStream(accountId).get(billingMonth)?.get(currency)?.native ?? 0;
  return addStoredIn(oneShotNetInStream(accountId, billingMonth, currency), -pending, currency);
}


type ProvisionalFacturado = {
  /** `feed` = the bank's billed total (SALDO INICIAL); `estimate` = únicos + cuotas. */
  source: "feed" | "estimate";
  close_iso: string;
  close_ddmmyyyy: string;
  close_source: CcCloseSource;
  pay_by_iso: string | null;
  /** In the card's billing frame, as every figure here but the other streams' amounts. */
  facturado: number;
  /**
   * What it billed per other stream, in that currency and in the frame: the feed's SALDO INICIAL in
   * each currency it states one, else the open cycle's lines of each stream that has some.
   */
  otherStreams: Map<string, { amount: number | null; frame: number | null }>;
  /** In the frame: what the row shows it billed (the feed's figures, else the estimate's shown reading). */
  total: number;
  /**
   * What the close nets to per stream (each in its currency and in the frame), a credit included: the
   * feed's figures, else the estimate's net reading ({@link OpenMonthStreams}); a stream the feed
   * stated nothing for is absent. The detalle row's balance and per-stream balances read it.
   */
  netByStream: Map<string, StreamPair>;
  /** Σ of `netByStream` in the frame, to its coin: the balance's facturado. */
  netTotal: number;
  /** The app's own estimate for the month (únicos billed so far + cuota a pagar). */
  estimate_total: number;
};

/**
 * The open cycle of a billing month as facturado entries per stream: each stream after the frame's
 * whose open cycle has a line ({@link openMonthStreamFacturado}), what it shows it billed — in its
 * currency and in the card's billing frame (the row's `facturado_other_streams` entries).
 */
function openCycleOtherStreamsFacturado(
  accountId: number,
  open: OpenMonthStreams
): Map<string, { amount: number; frame: number }> {
  const out = new Map<string, { amount: number; frame: number }>();
  for (const { currency } of otherStreams(accountId)) {
    if (!open.withLines.has(currency)) continue;
    const v = open.shown.get(currency)!;
    out.set(currency, { amount: v.native, frame: v.frame });
  }
  return out;
}

/**
 * Facturado of a provisionally closed month. When the feed observed the close, the bank already
 * stated the billed total per currency (SALDO INICIAL = «Monto total facturado», verified against
 * statements) and it replaces the app's estimate outright; another stream's side is valued as debt
 * in the card's billing frame (pay-by − 1) like a statement's — the facturaciones row then shows it
 * at its own rate. When only the announced close has passed, the estimate stands: each stream's open
 * cycle ({@link openMonthStreamFacturado}), shown clamped on the row, net in the balance.
 */
function provisionalFacturado(accountId: number, frame: string, billingMonth: string, cuotas: ReadonlyMap<string, number>): ProvisionalFacturado {
  const close = closeDateForBillingMonth(accountId, billingMonth);
  const pay_by_iso = derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId));
  const open = openMonthStreamFacturado(accountId, billingMonth, cuotas);
  const estimate_total = open.shownTotal;
  const base = {
    close_iso: close.close_iso,
    close_ddmmyyyy: close.close_ddmmyyyy,
    close_source: close.source,
    pay_by_iso,
    estimate_total,
  };
  const feed = feedBillingCloseForMonth(accountId, billingMonth);
  if (!feed) {
    const byOtherStream = openCycleOtherStreamsFacturado(accountId, open);
    let otherStreamsInFrame = 0;
    for (const v of byOtherStream.values()) otherStreamsInFrame = roundToCurrency(otherStreamsInFrame + v.frame, frame);
    return {
      ...base,
      source: "estimate",
      facturado: roundToCurrency(estimate_total - otherStreamsInFrame, frame),
      otherStreams: byOtherStream,
      total: estimate_total,
      netByStream: open.net,
      netTotal: open.netTotal,
    };
  }
  // The bank's figure per currency it stated one in; a stream of the card that the feed did not
  // state reads «unknown» (null), never 0.
  let facturado = 0;
  let total = 0;
  const byStream = new Map<string, StreamPair>();
  const byOtherStream = new Map<string, { amount: number | null; frame: number | null }>(
    otherStreams(accountId).map(({ currency }): [string, { amount: number | null; frame: number | null }] => [currency, { amount: null, frame: null }])
  );
  for (const [currency, amount] of Object.entries(feed.saldo_inicial)) {
    if (currency === frame) {
      facturado = amount;
      total += facturado;
      byStream.set(currency, { native: facturado, frame: facturado });
      continue;
    }
    const value = debtFrameAmount(
      amount,
      currency,
      frame,
      pay_by_iso ? payByFxDateIso(pay_by_iso) : null,
      `Account ${accountId} ${billingMonth}: the feed-observed close's ${currency.toUpperCase()} SALDO INICIAL (pay-by ${pay_by_iso})`
    );
    byOtherStream.set(currency, { amount, frame: value });
    byStream.set(currency, { native: amount, frame: value });
    total = roundToCurrency(total + value, frame);
  }
  return { ...base, source: "feed", facturado, otherStreams: byOtherStream, total, netByStream: byStream, netTotal: total };
}

/**
 * Balance total for a billing month (Detalle por mes / historial / month-end valuation
 * anchors): facturado (which carries the cuotas billed at that close) + the plan remainder.
 *
 * The cupo term here is the plan remainder — cuotas with due month strictly AFTER the billing
 * month (`installmentRemainingByCalendarMonth`), for every month but the open one (see
 * `cupoEnCuotasForBillingMonth`) — so the just-billed cuota appears exactly once, inside
 * facturado. The pre-2026-08 form additionally subtracted
 * `cuota_a_pagar_next_mes`, a netting that assumes a cupo figure which still CONTAINS the
 * billed cuota (the bank's live «cupo utilizado en cuotas», which only frees it when the
 * payment posts); with the post-close remainder actually fed here it removed the billed
 * cuota twice, sinking every closed month-end anchor one cuota below true owed. Provably
 * wrong at the floor: after the 2025-01 facturación was paid in full (2025-01-31) the ·1111
 * anchor read $2.xxx.xxx — below the $3.xxx.xxx still owed in unbilled cuotas alone.
 */
export function billingDetailBalance(
  facturado: number | null,
  cupoEnCuotas: number,
  /** The card's billing frame: the sum is rounded to its coin (a dollar balance to the cent). */
  frame: string
): number {
  return roundToCurrency((facturado ?? 0) + cupoEnCuotas, frame);
}

function cuotaAPagarNextMes(
  billingMonth: string,
  ledgerMonths: readonly CcInstallmentMonthRow[]
): number {
  // Plan months are statement/facturación months: the cuotas billed at this month's close
  // (payable ~10th of the next month) live at the billing month itself. The old +1 /
  // pay-by-month lookup read the NEXT cycle's cuotas — nearly equal for constant-cuota
  // plans, wrong at every plan start/end.
  const row = ledgerMonths.find((m) => m.month === billingMonth);
  return row && row.total > 0 ? row.total : 0;
}

export function buildBillingDetailByMonth(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[] = []
): CcBillingDetailStatementRow[] {
  return buildBillingDetailByMonthWithOwed(accountId, ledgerMonths).rows;
}

/**
 * {@link buildBillingDetailByMonth} with each row's statement-frame balance (`balance_statement`, the
 * month-end anchor) per stream (docs/history/card-statement-streams-plan.md §A): every stream of the card
 * (`cardStreams`, the frame first, 0 when it owes nothing), each in its own currency to its coin.
 * The builder accumulates each figure as a pair — in its stream's currency and in the frame — so
 * the frame balance is the sum of the frame values (each entry at its own rate) and the per-stream
 * balances are the native sums; the plan side (cupo en cuotas) is the frame stream's.
 */
export function buildBillingDetailByMonthWithOwed(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[] = []
): { rows: CcBillingDetailStatementRow[]; owedByMonth: Map<string, CcOwedNative> } {
  // Memoize the account-level one-shot scans for this synchronous build (read-only).
  return withCcOneShotScanCache(() => buildBillingDetailByMonthInner(accountId, ledgerMonths));
}

/** A row's balance per stream while it is built: native amounts, unrounded. */
type NativeBalance = CcOwedNative;

function nativeOf(byStream: ReadonlyMap<string, StreamPair>): NativeBalance {
  const out: NativeBalance = {};
  for (const [currency, p] of byStream) addToCcOwed(out, currency, p.native);
  return out;
}

function buildBillingDetailByMonthInner(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): { rows: CcBillingDetailStatementRow[]; owedByMonth: Map<string, CcOwedNative> } {
  const balances = listCcBillingMonthBalances(accountId).filter(
    (r) => r.as_of_kind !== "month_end"
  );
  const frame = cardBillingCurrency(accountId);
  const slots = statementSlotsByBillingMonth(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  const cupoFrame = ccCupoFrame(accountId, ledgerMonths);
  const { inactive, provisionalMonths } = cupoFrame;
  const months = new Set<string>();
  for (const r of balances) {
    months.add(r.billing_month);
  }
  for (const bm of slots.keys()) {
    months.add(bm);
  }
  for (const bm of provisionalMonths) {
    months.add(bm);
  }
  // The open facturación is a row from the day the bank closes the previous one: its snapshot row
  // is written on the next card write (`recomputeCcBillingMonthBalances`) and its bucket when a
  // line lands, so the morning after a close neither exists yet — the month then read as a plan
  // projection, and «Balance total» fell back to the provisional month's statement frame.
  const openBillingMonth = inactive ? null : cupoFrame.openBillingMonth;
  if (openBillingMonth) {
    months.add(openBillingMonth);
  }

  const lastStatementBillingMonth =
    inactive && slots.size > 0
      ? [...slots.keys()].sort((a, b) => a.localeCompare(b)).at(-1) ?? null
      : null;

  const openBmRoll = cupoFrame.openBillingMonth;
  const out: CcBillingDetailStatementRow[] = [];
  // Each row's balance per stream, beside its frame figure.
  const nativeByMonth = new Map<string, NativeBalance>();
  for (const billingMonth of months) {
    const slot = slots.get(billingMonth);
    const primary = slot ? primaryStatementOfSlot(accountId, slot) : null;
    if (inactive) {
      if (!primary) continue;
      if (
        lastStatementBillingMonth &&
        billingMonth.localeCompare(lastStatementBillingMonth) > 0
      ) {
        continue;
      }
    }
    const snap = pickSnapshotRow(balances, billingMonth);
    const isOpenMonth = billingMonth === openBillingMonth;
    if (!snap && !primary && !provisionalMonths.has(billingMonth) && !isOpenMonth) continue;

    const fromStatement = slot ? facturadoTotalForStatementSlot(accountId, frame, slot) : null;
    const fromBalance =
      snap?.as_of_kind === "statement" &&
      snap.facturado_frame != null &&
      snap.facturado_frame > 0
        ? snap.facturado_frame
        : null;
    let totalFacturado = fromStatement?.total ?? fromBalance;
    // What the balance adds as the month's facturado, in the frame and per stream: the facturado
    // itself, but for an open or estimated month — whose shown facturado clamps each stream at zero —
    // what the cycle nets to, a credit included.
    let balanceFacturado = totalFacturado;
    let facturadoNative: NativeBalance =
      fromStatement != null ? nativeOf(fromStatement.byStream) : fromBalance != null ? { [frame]: fromBalance } : {};

    const hasPdfClose = pdfClosed.has(billingMonth);
    // The plans' cuotas this close bills, per stream (each stream's facturado carries its own).
    const cuotas = planCuotasByStream(accountId, billingMonth, cuotaAPagarNextMes(billingMonth, ledgerMonths));
    const cuotaNext = planCuotasInFrame(accountId, billingMonth, cuotas);
    const provisional =
      !hasPdfClose && provisionalMonths.has(billingMonth)
        ? provisionalFacturado(accountId, frame, billingMonth, cuotas)
        : null;
    if (provisional) {
      // Closed at the bank: the billed total (the feed's, else the estimate) at the real close.
      totalFacturado = provisional.total;
      balanceFacturado = provisional.netTotal;
      facturadoNative = nativeOf(provisional.netByStream);
    } else if (!hasPdfClose && !inactive) {
      // Open month: facturado is what is billed this cycle (matches Facturaciones), not the
      // prior balance rolled forward.
      const open = openMonthStreamFacturado(accountId, billingMonth, cuotas);
      totalFacturado = open.shownTotal;
      balanceFacturado = open.netTotal;
      facturadoNative = nativeOf(open.net);
    }

    // Closed with no statement in the frame: what it billed is unknown, not the other streams' part of it
    // (the balance keeps that part, which is owed). `applyFacturacionStreamRates` says the same of its row.
    const incomplete = hasPdfClose && fromStatement != null && !fromStatement.byStream.has(frame);
    if (incomplete) totalFacturado = null;

    // The open month is `manual` with or without its bucket or snapshot row; without either it is
    // as of today, the day the snapshot writer would stamp it.
    const kind: "statement" | "manual" = provisional
      ? "statement"
      : !hasPdfClose && (primary != null || isOpenMonth)
        ? "manual"
        : primary != null
          ? "statement"
          : snap?.as_of_kind === "manual"
            ? "manual"
            : "statement";
    const asOfDate =
      provisional?.close_iso ??
      primary?.statement_date_iso ??
      snap?.as_of_date ??
      (isOpenMonth ? chileCalendarTodayYmd() : `${billingMonth}-01`);

    const cupo = cupoFrame.cupoEnCuotas(billingMonth);
    const balanceTotal = billingDetailBalance(balanceFacturado, cupo, frame);
    const native: NativeBalance = { ...facturadoNative };
    // Each stream's cupo en cuotas in its own currency (a plan is debt of its stream).
    for (const [currency, p] of cupoFrame.cupoEnCuotasByStream(billingMonth)) addToCcOwed(native, currency, p.native);
    nativeByMonth.set(billingMonth, native);
    out.push({
      billing_month: billingMonth,
      as_of_date: asOfDate,
      as_of_kind: kind,
      total_facturado_actual: totalFacturado,
      total_facturado: totalFacturado,
      cupo_statement: cupo,
      cuota_a_pagar_next_mes: cuotaNext,
      balance_statement: balanceTotal,
      ...(provisional ? { provisional: true } : {}),
      ...(incomplete ? { facturado_incomplete: true as const } : {}),
    });
  }

  // Roll the most-recently-closed month's balance into the open month.
  // Balance = the closed month's balance + (charges this cycle + cuota plans bought after its calendar
  // month-end − payments this cycle) — the same events the daily owed walk adds, per stream.
  // This means: before any PAGO row is imported, open month mirrors the closed balance.
  if (openBmRoll && !inactive) {
    const openIdx = out.findIndex((r) => r.billing_month === openBmRoll);
    if (openIdx >= 0) {
      const priorClosed = out
        .filter((r) => r.billing_month < openBmRoll && r.as_of_kind === "statement")
        .sort((a, b) => b.billing_month.localeCompare(a.billing_month))[0];
      if (priorClosed) {
        const charges = openCycleChargesByStream(accountId, openBmRoll);
        const plans = installmentPurchasesAfter(accountId, ccLedgerMonthEndIso(priorClosed.billing_month));
        const payments = openCyclePaymentsByStream(accountId, openBmRoll);
        const netCharges = streamsFrameSum(charges) + streamsFrameSum(plans) - streamsFrameSum(payments);
        out[openIdx]!.balance_statement = roundToCurrency(priorClosed.balance_statement + netCharges, frame);
        const native: NativeBalance = { ...nativeByMonth.get(priorClosed.billing_month)! };
        for (const [currency, p] of charges) addToCcOwed(native, currency, p.native);
        for (const [currency, p] of plans) addToCcOwed(native, currency, p.native);
        for (const [currency, p] of payments) addToCcOwed(native, currency, -p.native);
        nativeByMonth.set(openBmRoll, native);
      }
    }
  }

  // A projected month's balance per stream, when the card has plans (or pending cuota purchases) in
  // more than its frame stream; otherwise its frame balance is its one stream's.
  const projectedNative = new Map<string, NativeBalance>();
  const withProjected = appendProjectedBillingDetailRows(
    accountId,
    ledgerMonths,
    slots,
    out,
    projectedNative
  );
  for (const row of withProjected) {
    if (row.projected) nativeByMonth.set(row.billing_month, projectedNative.get(row.billing_month) ?? { [frame]: row.balance_statement });
  }

  // Live end-of-month balance: closed statement months carry their statement-close anchor plus any
  // activity dated after the close but on/before the calendar month-end (charges +, payments −),
  // billed on a later statement. Runs after the open-month rollforward so its base stays the anchor
  // (no double-counting). The open month is already live via its rollforward; projected rows have
  // no lines so the adjustment is 0.
  const statementRows = withProjected.filter(
    (row) => row.as_of_kind === "statement" && /^\d{4}-\d{2}-\d{2}$/.test(row.as_of_date)
  );
  const adjustments = unbilledAtMonthEndAdjustmentsByCurrency(
    accountId,
    facturacionMonthByStatementDate(accountId),
    statementRows.map((row) => ({
      billingMonth: row.billing_month,
      monthEndIso: ccLedgerMonthEndIso(row.billing_month),
    }))
  );
  statementRows.forEach((row, i) => {
    const adj = adjustments[i]!;
    if (adj.frame !== 0) row.balance_statement = roundToCurrency(row.balance_statement + adj.frame, frame);
    const native = nativeByMonth.get(row.billing_month)!;
    for (const [currency, v] of Object.entries(adj.native)) addToCcOwed(native, currency, v);
  });

  withProjected.sort((a, b) => b.billing_month.localeCompare(a.billing_month));

  // Each month's balance per stream, every stream of the card (the frame first), to each coin.
  const streams = cardStreams(accountId);
  const owedByMonth = new Map<string, CcOwedNative>();
  for (const row of withProjected) {
    const native = nativeByMonth.get(row.billing_month)!;
    const owed: CcOwedNative = {};
    for (const { currency } of streams) owed[currency] = roundToCurrency(native[currency] ?? 0, currency);
    for (const [currency, v] of Object.entries(native)) {
      if (!(currency in owed)) {
        if (roundToCurrency(v, currency) !== 0) {
          throw new Error(`Account ${accountId} ${row.billing_month}: a balance in ${currency.toUpperCase()}, a currency none of the card's streams is in`);
        }
      }
    }
    owedByMonth.set(row.billing_month, owed);
  }
  return { rows: withProjected, owedByMonth };
}

/**
 * Future billing months: plan cupo + cuota schedule. Months after the open facturación have
 * no facturado (null — nothing billed yet) and saldo = cuotas still OWED at that month-end
 * (pay frame): billing at the close (~20th) is a reclassification, the money leaves on the
 * pay-by (~10th of the next month), so month-end owed = the remainder after the PREVIOUS
 * month's close. The series steps down one facturación per month and lands on a trailing
 * zero month once the final cuota's pay-by has passed.
 */
function appendProjectedBillingDetailRows(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[],
  slots: Map<string, CcStatementSlotByCurrency>,
  existing: CcBillingDetailStatementRow[],
  /** Filled with each projected month's balance per stream when the card has more than its frame stream. */
  nativeOut: Map<string, CcOwedNative>
): CcBillingDetailStatementRow[] {
  if (planCount(accountId) === 0 || existing.length === 0) {
    return existing;
  }

  const frame = cardBillingCurrency(accountId);
  const existingMonths = new Set(existing.map((r) => r.billing_month));
  const lastDetalleYm = [...existingMonths].sort((a, b) => b.localeCompare(a))[0]!;
  // Every plan stream: the frame's, then the others (natively, a plan being a contract in its
  // statement's currency); a month's figure in the frame is the frame stream's plus the others' at
  // the stored mid on that month's pay-by − 1 (a projected month's: the latest stored mid).
  const streams = [
    {
      currency: frame,
      cuotasByMonth: creditCardInstallmentPaymentsByBillingMonth(accountId, frame) as ReadonlyMap<string, number>,
      remainingAfterMonth: installmentRemainingByCalendarMonth(accountId, frame) as ReadonlyMap<string, number>,
    },
    ...nonFramePlanStreams(accountId),
  ];

  /** Cuotas of `stream` still owed at month-end `ym`: its plan remainder after (ym − 1)'s close. */
  const owedAtMonthEnd = (stream: (typeof streams)[number], ym: string): number =>
    stream.remainingAfterMonth.get(addCalendarMonths(ym, -1)) ?? 0;
  // A month is worth projecting while a cuota bills at its close, something is still owed at
  // its month-end, or the previous month-end owed something (the trailing month landing at 0).
  const monthHasProjectedData = (ym: string): boolean =>
    streams.some(
      (st) =>
        (st.cuotasByMonth.get(ym) ?? 0) > 0 || owedAtMonthEnd(st, ym) > 0 || owedAtMonthEnd(st, addCalendarMonths(ym, -1)) > 0
    );

  const candidateMonths = new Set<string>();
  for (const st of streams) {
    for (const ym of [...st.cuotasByMonth.keys(), ...st.remainingAfterMonth.keys()]) {
      candidateMonths.add(ym);
      candidateMonths.add(addCalendarMonths(ym, 1));
    }
  }
  let maxProjectedYm: string | null = null;
  for (const ym of candidateMonths) {
    if (ymCompare(ym, lastDetalleYm) <= 0) continue;
    if (!monthHasProjectedData(ym)) continue;
    if (maxProjectedYm == null || ymCompare(ym, maxProjectedYm) > 0) {
      maxProjectedYm = ym;
    }
  }
  if (maxProjectedYm == null) return existing;

  // A cuota purchase whose count is not known yet has no schedule: it stays installment debt, flat,
  // until its plan replaces it — the daily walk carries it the same way, so the charts agree.
  let pendingCuotaPurchases = 0;
  for (const v of cuotaPurchaseLinesByBucketMonth(accountId).values()) pendingCuotaPurchases += v;
  const pendingByMonth = pendingCuotaPurchasesByStream(accountId);
  const pendingNative: CcOwedNative = {};
  for (const byStream of pendingByMonth.values()) for (const [c, p] of byStream) addToCcOwed(pendingNative, c, p.native);
  const perStream = streams.length > 1 || Object.keys(pendingNative).some((c) => c !== frame);

  const projected: CcBillingDetailStatementRow[] = [];
  for (const ym of [...candidateMonths].sort(ymCompare)) {
    if (ymCompare(ym, lastDetalleYm) <= 0) continue;
    if (ymCompare(ym, maxProjectedYm) > 0) continue;
    if (existingMonths.has(ym)) continue;
    if (!monthHasProjectedData(ym)) continue;

    let cupo = owedAtMonthEnd(streams[0]!, ym) + pendingCuotaPurchases;
    const cuotas = planCuotasByStream(accountId, ym, cuotaAPagarNextMes(ym, ledgerMonths));
    if (perStream) {
      const native: CcOwedNative = { ...pendingNative };
      addToCcOwed(native, frame, owedAtMonthEnd(streams[0]!, ym));
      for (const st of streams.slice(1)) {
        const owed = owedAtMonthEnd(st, ym);
        addToCcOwed(native, st.currency, owed);
        if (owed !== 0) {
          cupo += planStreamAmountInFrame(accountId, st.currency, owed, ym, `Account ${accountId} ${st.currency.toUpperCase()} cuota debt at ${ym}`, frame);
        }
      }
      cupo = roundToCurrency(cupo, frame);
      nativeOut.set(ym, native);
    }
    projected.push({
      billing_month: ym,
      as_of_date: `${ym}-01`,
      as_of_kind: "manual",
      total_facturado_actual: null,
      total_facturado: null,
      cupo_statement: cupo,
      cuota_a_pagar_next_mes: planCuotasInFrame(accountId, ym, cuotas),
      balance_statement: billingDetailBalance(null, cupo, frame),
      projected: true,
    });
  }

  return projected.length > 0 ? [...existing, ...projected] : existing;
}

/** A closed facturación with no statement in the card's frame (`facturado`: its frame stream's): what it billed is not known. */
export function facturacionBillUnknown(
  row: Pick<CcFacturacionRow, "is_open_month" | "is_provisional_close" | "is_next_cycle">,
  facturado: number | null
): boolean {
  return facturado == null && !row.is_open_month && !row.is_provisional_close && !row.is_next_cycle;
}

/**
 * Re-values each facturación's other streams at the rate they show — the rate actually paid,
 * today's while unpaid (`ccFacturacionStreamRate.ts`) — instead of the debt frame the builder uses
 * (pay-by − 1, which the detalle, the owed walk and the month-end anchors keep). `facturado` (the
 * billing frame's side) is untouched, so the total is the frame side plus the re-valued other streams.
 */
function applyFacturacionStreamRates(accountId: number, rows: CcFacturacionRow[]): void {
  const frame = cardBillingCurrency(accountId);
  // Each row's plan cuotas per stream, read while the row is still in the statement frame: a row
  // whose cuotas include another stream's shows them at that stream's rate too (below).
  const rowCuotas = new Map<CcFacturacionRow, Map<string, number>>();
  if (cardNonFramePlanCurrencies(accountId).length > 0) {
    for (const row of rows) {
      const cuotas = facturacionRowPlanCuotasByStream(accountId, row);
      if ([...cuotas].some(([c, v]) => c !== frame && v !== 0)) rowCuotas.set(row, cuotas);
    }
  }
  for (const { currency } of otherStreams(accountId)) {
    if (!accountHasStatementsIn(accountId, currency)) continue;
    const rates = facturacionStreamRatesForAccount(accountId, currency, rows);
    for (const row of rows) {
      const rate = rates.get(row.billing_month);
      if (!rate) throw new Error(`Account ${accountId}: no ${currency.toUpperCase()} rate for facturación ${row.billing_month}`);
      const entry = facturadoOtherStreamIn(row, currency)!;
      entry.rate = rate.frame_per_unit;
      entry.rate_source = rate.source;
      if (entry.amount == null) continue;
      entry.billing_amount = roundToCurrency(entry.amount * rate.frame_per_unit, frame);
      const total = sumInCurrency([row.facturado ?? 0, ...row.facturado_other_streams.map((f) => f.billing_amount ?? 0)], frame);
      row.facturado_total = row.facturado_total == null && total <= 0 ? null : total;
    }
  }
  // The row's cuota a pagar: the frame stream's cuotas plus every other stream's at the rate the row
  // shows that stream at — the rate inside its billing amount and facturado total, so a stream's
  // cuotas read the same in every column of the row. The detalle keeps the statement frame.
  for (const [row, cuotas] of rowCuotas) {
    let total = cuotas.get(frame) ?? 0;
    for (const [currency, c] of cuotas) {
      if (currency !== frame) total = roundToCurrency(total + facturacionRowStreamCuotaInFrame(accountId, row, currency, c, frame), frame);
    }
    row.cuota_a_pagar = total > 0 ? total : null;
  }
  // Closed with no statement in the frame, which every facturación prints: it is not on file, so what the
  // month billed is unknown, not the other streams' part of it.
  for (const row of rows) {
    if (facturacionBillUnknown(row, row.facturado)) row.facturado_total = null;
  }
}

/** Explicit PDF pay_by when present; else derived from the close by the issuer's rule (see ccInstallmentPayBy). */
function resolveFacturacionPayBy(
  accountId: number,
  slot: CcStatementSlotByCurrency,
  primary: CcStatementRow
): { pay_by: string | null; pay_by_iso: string | null; pay_by_source: CcFacturacionRow["pay_by_source"] } {
  for (const st of [primary, ...slot.values()]) {
    if (!st) continue;
    const explicit = String(st.pay_by ?? "").trim();
    if (explicit) {
      return {
        pay_by: explicit,
        pay_by_iso: parseDdMmYyToIso(explicit),
        pay_by_source: "statement",
      };
    }
  }
  const payByIso = resolveInstallmentPayByIso(
    {
      statement_date: primary.statement_date_iso ?? primary.statement_date,
      period_to: primary.period_to ?? undefined,
    },
    () => ccDerivedPayByRuleForAccount(accountId)
  );
  if (!payByIso) return { pay_by: null, pay_by_iso: null, pay_by_source: null };
  return { pay_by: ddMmYyyyFromIso(payByIso), pay_by_iso: payByIso, pay_by_source: "derived" };
}

export function buildFacturaciones(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  return withFacturacionStreamRates(accountId, buildFacturacionesWithoutStreamRates(accountId, ledgerMonths));
}

/**
 * The facturaciones without the rates their non-frame charges show at (each `facturado_other_streams`
 * entry's `rate_clp` / `rate_source` null, its `clp` and `facturado_total` in the debt frame):
 * everything but the part an unpaid facturación reads from today's live rate. The billing-detail
 * cache keeps it apart (`ccBillingDetailCache.ts`), so a tick that moves a rate re-applies only the rates.
 */
export function buildFacturacionesWithoutStreamRates(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  return withCcOneShotScanCache(() => buildFacturacionesInner(accountId, ledgerMonths));
}

/** Copies of `rows` with the rates their non-frame charges show at applied (`applyFacturacionStreamRates`). */
export function withFacturacionStreamRates(accountId: number, rows: readonly CcFacturacionRow[]): CcFacturacionRow[] {
  const out = rows.map((r) => ({ ...r, facturado_other_streams: r.facturado_other_streams.map((f) => ({ ...f })) }));
  applyFacturacionStreamRates(accountId, out);
  return out;
}

/**
 * Each facturación's pay-by (ISO), as the facturaciones table shows it: a statement-closed month's
 * printed PAGAR HASTA (else derived from its close), an open or provisionally closed month's 10th
 * after its best published close. A month the table has no row for yet (the open month before any
 * bucket or statement has landed in it, while a stale bucket's leftovers already belong to it, see
 * `facturacionMonthByStatementDate`) resolves the way its open row would. Throws when a facturación
 * has no resolvable pay-by, so nothing dated by it drops out silently.
 */
export function facturacionPayByIsoResolver(
  accountId: number,
  facturaciones: readonly Pick<CcFacturacionRow, "billing_month" | "pay_by_iso">[]
): (billingMonth: string) => string {
  const byMonth = new Map<string, string | null>(
    facturaciones.map((f) => [f.billing_month, f.pay_by_iso])
  );
  return (billingMonth) => {
    if (!byMonth.has(billingMonth)) {
      const close = closeDateForBillingMonth(accountId, billingMonth);
      byMonth.set(billingMonth, derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId)));
    }
    const iso = byMonth.get(billingMonth);
    if (!iso) {
      throw new Error(`Account ${accountId}: facturación ${billingMonth} has no resolvable pay-by date`);
    }
    return iso;
  };
}

/**
 * The rate a facturación's lines in `currency` show at, with its source (paid, live, pay_by): its
 * row's entry `rate_clp`, so its expense lines add up to the row. A month the table has no row for
 * yet (the open month before any bucket lands in it, while a stale bucket's leftovers already
 * belong to it) gets the rate its open row would carry. Throws on a card that never billed in the
 * currency (it has no rate).
 */
export function facturacionStreamRateWithSourceResolver(
  accountId: number,
  currency: string,
  facturaciones: readonly CcFacturacionRow[]
): (billingMonth: string) => { frame_per_unit: number; source: FacturacionStreamRateSource } {
  const byMonth = new Map<string, { frame_per_unit: number | null; source: FacturacionStreamRateSource | null }>(
    facturaciones.map((f) => {
      const e = facturadoOtherStreamIn(f, currency);
      return [f.billing_month, { frame_per_unit: e?.rate ?? null, source: e?.rate_source ?? null }];
    })
  );
  return (billingMonth) => {
    if (!byMonth.has(billingMonth)) {
      const close = closeDateForBillingMonth(accountId, billingMonth).close_iso;
      const rates = facturacionStreamRatesForAccount(accountId, currency, [
        ...facturaciones,
        {
          billing_month: billingMonth,
          close_date_iso: close,
          pay_by_iso: derivedPayByIso(close, ccDerivedPayByRuleForAccount(accountId)),
        },
      ]);
      const r = rates.get(billingMonth)!;
      byMonth.set(billingMonth, { frame_per_unit: r.frame_per_unit, source: r.source });
    }
    const rate = byMonth.get(billingMonth)!;
    if (rate.frame_per_unit == null || rate.source == null) {
      throw new Error(
        `Account ${accountId}: facturación ${billingMonth} has no ${currency.toUpperCase()} rate for its ${currency.toUpperCase()} lines`
      );
    }
    return { frame_per_unit: rate.frame_per_unit, source: rate.source };
  };
}

function buildFacturacionesInner(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  const frame = cardBillingCurrency(accountId);
  const byMonth = statementSlotsByBillingMonth(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  // The detalle's cupo frame: a card that stopped billing has no statement pending, so a close it no
  // longer bills is not a provisional facturación (without that gate the retired ·2222 read
  // December 2025 as «provisoria» for good — its November statement announced that close), and
  // each facturación's «deuda en cuotas» is the frame's post-close rule.
  const cupoFrame = ccCupoFrame(accountId, ledgerMonths);
  const { provisionalMonths } = cupoFrame;
  const hasPlanLedger = planCount(accountId) > 0;
  const deudaEnCuotas = (billingMonth: string): number | null =>
    hasPlanLedger ? cupoFrame.cupoAfterClose(billingMonth) : null;

  const out: CcFacturacionRow[] = [];
  for (const [billingMonth, slot] of byMonth) {
    const primary = primaryStatementOfSlot(accountId, slot);
    if (!primary) continue;

    const { pay_by, pay_by_iso: payByIso, pay_by_source } = resolveFacturacionPayBy(accountId, slot, primary);
    const billed = slotFacturado(accountId, frame, slot, payByIso);
    const facturado = billed.frame;
    const billedOtherStreams = billed.otherStreams;
    // Each stream's plans bill their cuotas at this close; the row's cuota a pagar is all of them in the frame.
    const cuotas = planCuotasByStream(accountId, billingMonth, cuotaAPagarNextMes(billingMonth, ledgerMonths));
    const cuotaAPagarNext = planCuotasInFrame(accountId, billingMonth, cuotas);
    const cuotaAPagar = cuotaAPagarNext > 0 ? cuotaAPagarNext : null;
    const facturadoTotal = facturadoTotalForStatementSlot(accountId, frame, slot)?.total ?? null;
    const hasPdfClose = pdfClosed.has(billingMonth);
    if (!hasPdfClose && provisionalMonths.has(billingMonth)) {
      out.push(
        provisionalFacturacionRow(accountId, frame, billingMonth, cuotas, deudaEnCuotas(billingMonth))
      );
      continue;
    }
    if (!hasPdfClose) {
      // The open month's bucket: the row reads the month, not the bucket (see `openFacturacionRow`).
      // A bucket after the open month is the next cycle (a Santander close-day purchase).
      const nextCycle = cupoFrame.openBillingMonth != null && ymCompare(billingMonth, cupoFrame.openBillingMonth) > 0;
      out.push(
        openFacturacionRow(accountId, frame, billingMonth, cuotas, deudaEnCuotas(billingMonth), billedOtherStreams, nextCycle)
      );
      continue;
    }

    out.push({
      billing_month: billingMonth,
      close_date: primary.statement_date,
      close_date_iso: primary.statement_date_iso,
      pay_by,
      pay_by_iso: payByIso,
      pay_by_source,
      facturado,
      facturado_other_streams: facturadoOtherStreamEntries(accountId, billedOtherStreams),
      facturado_total: facturadoTotal,
      cuota_a_pagar: cuotaAPagar,
      deuda_en_cuotas: deudaEnCuotas(billingMonth),
      is_open_month: false,
      is_provisional_close: false,
      is_next_cycle: false,
      close_date_source: "statement",
      provisional_estimate_total: null,
    });
  }
  // A provisional month with no bucket lines still closed at the bank.
  for (const billingMonth of provisionalMonths) {
    if (byMonth.has(billingMonth)) continue;
    out.push(
      provisionalFacturacionRow(
        accountId,
        frame,
        billingMonth,
        planCuotasByStream(accountId, billingMonth, cuotaAPagarNextMes(billingMonth, ledgerMonths)),
        deudaEnCuotas(billingMonth)
      )
    );
  }
  // The open facturación exists from the day the bank closes the previous one, lines or not: the
  // bucket is created only when a line lands in it (`repairMisplacedOpenWebPasteBuckets`), so until
  // then the month has no slot — and the summary card read no «facturación abierta» the morning
  // after a close. The card's billed cuotas are its facturado for now.
  const openBm = cupoFrame.openBillingMonth;
  if (openBm && !cupoFrame.inactive && !byMonth.has(openBm) && !pdfClosed.has(openBm)) {
    out.push(
      openFacturacionRow(
        accountId,
        frame,
        openBm,
        planCuotasByStream(accountId, openBm, cuotaAPagarNextMes(openBm, ledgerMonths)),
        deudaEnCuotas(openBm),
        new Map()
      )
    );
  }

  out.sort((a, b) => b.billing_month.localeCompare(a.billing_month));
  return out;
}

/**
 * The open month's facturación row, with or without a bucket. Its figures are the MONTH's, never
 * a slot's: «facturado» is what is billed in THIS cycle — únicos billed so far plus the cuota a
 * pagar (`openMonthFacturadoTotal`, the detalle's helper, so both views report the same
 * facturado), the dollar charges billed so far split out as the US$ bar — and both sums read every
 * statement date filed under the month (`statementDatesForFacturacion`: the bucket, a stale bucket's
 * leftovers), so a month with no bucket yet reads 0 únicos. An open month's bucket is keyed by the
 * config close (an identity, see `statementCloseDdMmYyyyForBillingMonth`); what the row shows is
 * the best published close — the previous statement's announced next period — and the pay-by
 * derived from that. `slotOtherStreams` is the bucket's own header derivation per non-frame currency, kept when the
 * open cycle has no line in that currency (the slot path's rule); empty without a bucket. A
 * other stream of the open cycle is never «—»: a cycle that has billed nothing in a currency so
 * far has billed 0 of it (a null amount means a closed month with no statement in it), so both
 * of its fields read 0 until a line lands.
 */
function openFacturacionRow(
  accountId: number,
  frame: string,
  billingMonth: string,
  /** The plans' cuotas the month's close bills, per stream ({@link planCuotasByStream}). */
  cuotas: ReadonlyMap<string, number>,
  deudaEnCuotas: number | null,
  slotOtherStreams: ReadonlyMap<string, { amount: number; frame: number }>,
  nextCycle = false
): CcFacturacionRow {
  const cuotaAPagarNext = planCuotasInFrame(accountId, billingMonth, cuotas);
  const cuotaAPagar = cuotaAPagarNext > 0 ? cuotaAPagarNext : null;
  const open = openMonthStreamFacturado(accountId, billingMonth, cuotaAPagar == null ? new Map() : cuotas);
  // The row shows the facturado so far (each stream clamped at zero); what a payment row still owes
  // on it reads the net (`facturacionNetByStream`).
  const facturadoTotal = open.shownTotal;
  // What the open cycle bills per stream after the frame's: its lines in that stream (manually-entered
  // purchases too), each its own stacked bar instead of being lumped into the frame's facturado; a
  // stream no line has landed in yet bills 0 (or the slot's own statement in that currency — the slot
  // path's rule).
  const lines = openCycleOtherStreamsFacturado(accountId, open);
  // Every currency counts in the split, the card's streams or not (a statement's own header too).
  const billed = new Map(
    [...new Set([...slotOtherStreams.keys(), ...otherStreams(accountId).map((s) => s.currency), ...lines.keys()])].map(
      (c): [string, { amount: number; frame: number }] => [c, lines.get(c) ?? slotOtherStreams.get(c) ?? { amount: 0, frame: 0 }]
    )
  );
  let otherStreamsInFrame = 0;
  for (const v of billed.values()) otherStreamsInFrame = roundToCurrency(otherStreamsInFrame + v.frame, frame);
  const close = closeDateForBillingMonth(accountId, billingMonth);
  const payByIso = derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId));
  return {
    billing_month: billingMonth,
    close_date: close.close_ddmmyyyy,
    close_date_iso: close.close_iso,
    pay_by: payByIso ? ddMmYyyyFromIso(payByIso) : null,
    pay_by_iso: payByIso,
    pay_by_source: payByIso ? "derived" : null,
    facturado: roundToCurrency(facturadoTotal - otherStreamsInFrame, frame),
    facturado_other_streams: facturadoOtherStreamEntries(accountId, billed),
    facturado_total: facturadoTotal,
    cuota_a_pagar: cuotaAPagar,
    deuda_en_cuotas: deudaEnCuotas,
    is_open_month: !nextCycle,
    is_provisional_close: false,
    is_next_cycle: nextCycle,
    close_date_source: close.source,
    provisional_estimate_total: null,
  };
}

function provisionalFacturacionRow(
  accountId: number,
  frame: string,
  billingMonth: string,
  /** The plans' cuotas the month's close bills, per stream ({@link planCuotasByStream}). */
  cuotas: ReadonlyMap<string, number>,
  deudaEnCuotas: number | null
): CcFacturacionRow {
  const cuotaAPagarNext = planCuotasInFrame(accountId, billingMonth, cuotas);
  const pv = provisionalFacturado(accountId, frame, billingMonth, cuotas);
  return {
    billing_month: billingMonth,
    close_date: pv.close_ddmmyyyy,
    close_date_iso: pv.close_iso,
    pay_by: pv.pay_by_iso ? ddMmYyyyFromIso(pv.pay_by_iso) : null,
    pay_by_iso: pv.pay_by_iso,
    pay_by_source: pv.pay_by_iso ? "derived" : null,
    facturado: pv.facturado,
    facturado_other_streams: facturadoOtherStreamEntries(accountId, pv.otherStreams),
    facturado_total: pv.total,
    cuota_a_pagar: cuotaAPagarNext > 0 ? cuotaAPagarNext : null,
    deuda_en_cuotas: deudaEnCuotas,
    is_open_month: false,
    is_provisional_close: true,
    is_next_cycle: false,
    close_date_source: pv.close_source,
    provisional_estimate_total: pv.source === "feed" ? pv.estimate_total : null,
  };
}
