import { cacheKeyCcBillingDetail, cacheKeyCcBillingDetailBase } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import {
  buildBillingDetailByMonth,
  buildFacturacionesWithoutForeignRates,
  withFacturacionForeignRates,
  type CcBillingDetailStatementRow,
  type CcFacturacionRow,
} from "./ccBillingViews.js";
import { planCount } from "./cards/purchases.js";
import {
  ccInstallmentsDbApiPayload,
  ccInstallmentsDbApiPayloadWithStreams,
  planScheduleMonthsForStream,
  type CcInstallmentStreamSchedule,
} from "./ccInstallmentLedgerDb.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import type { CcInstallmentMonthRow } from "./cards/planTypes.js";

type CcInstallmentsDbPayload = ReturnType<typeof ccInstallmentsDbApiPayload>;

/**
 * The frame stream's plan schedule by facturación month over the full history — what the detalle
 * and the facturaciones read each month's cuota a pagar from (`ledgerMonths`; every other stream's
 * plans are read by the views from their own schedules, docs/card-statement-streams-plan.md §C).
 * `payload.months` is filtered to rows whose pay-by has not passed; building either view from it
 * would leave past months at 0/null: flat historial bars, a wrong balance_total in the detalle
 * table, and an empty "cuota a pagar" column in facturaciones. Empty without plans in the frame.
 */
export function planScheduleMonths(frameStream: CcInstallmentStreamSchedule | undefined): CcInstallmentMonthRow[] {
  return (frameStream?.installment_history_months ?? []).map((h) => ({
    month: h.month,
    total: h.installment_payments,
    breakdown: [],
  }));
}

/** {@link planScheduleMonths} of a card, read from its ledger (the frame stream's months with cuotas). */
export function planScheduleMonthsOfAccount(accountId: number): CcInstallmentMonthRow[] {
  return planScheduleMonthsForStream(accountId, cardBillingCurrency(accountId));
}

export type CcLedgerBillingBundle = {
  /** Full ledger API payload; null when the account has no installment ledger (statements-only master). */
  payload: CcInstallmentsDbPayload | null;
  /** Statement frame only — the month frame is overlaid at response assembly (`overlayBillingDetailMonthLines`). */
  detail: CcBillingDetailStatementRow[];
  facturaciones: CcFacturacionRow[];
};

/**
 * One ledger scan + billing-detail/facturaciones build per account per cache generation.
 * The single source for `ccInstallmentsDbApiPayload` + `buildBillingDetailByMonth` +
 * `buildFacturaciones` on read paths — `creditCardInstallmentsResponse` (account page, group
 * ledger) and the CC valuations sync both consume this bundle, so the historial chart, detalle
 * table, and the valuation line can never drift apart.
 *
 * Built in two cached parts: the base (`<key>|base`: the ledger payload, the detalle and the
 * facturaciones without their dollar rates) and the bundle on top, which applies the rates. An
 * unpaid facturación shows its dollars at today's live rate, so a live tick that moves the dollar
 * drops the bundle; the base goes only if it read a moved price itself (`cacheDependencies.ts`),
 * so the rebuild re-applies the rates and nothing else.
 */
export function billingDetailCacheForAccount(accountId: number): CcLedgerBillingBundle {
  return getAggregationCached(cacheKeyCcBillingDetail(accountId), () => {
    const base = billingDetailBaseForAccount(accountId);
    return {
      payload: base.payload,
      detail: base.detail,
      facturaciones: withFacturacionForeignRates(accountId, base.facturaciones),
    } satisfies CcLedgerBillingBundle;
  });
}

/** The bundle's base (ledger payload, detalle, facturaciones without their dollar rates). */
export function billingDetailBaseForAccount(accountId: number): CcLedgerBillingBundle {
  return getAggregationCached(cacheKeyCcBillingDetailBase(accountId), () => {
    if (planCount(accountId) === 0) {
      // Statements-only master (or empty account): billing detail from statements alone.
      return {
        payload: null,
        detail: buildBillingDetailByMonth(accountId, []),
        facturaciones: buildFacturacionesWithoutForeignRates(accountId, []),
      } satisfies CcLedgerBillingBundle;
    }
    const { payload, streams } = ccInstallmentsDbApiPayloadWithStreams(accountId);
    const allScheduleMonths = planScheduleMonths(streams.get(cardBillingCurrency(accountId)));
    return {
      payload,
      detail: buildBillingDetailByMonth(accountId, allScheduleMonths),
      facturaciones: buildFacturacionesWithoutForeignRates(accountId, allScheduleMonths),
    } satisfies CcLedgerBillingBundle;
  });
}
