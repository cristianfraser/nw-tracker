import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { cardDebtKnownThrough, cardMonthsEndBefore, cardOwesNothingFrom } from "./cards/cardDebtKnown.js";
import { cardStatementGapSpans } from "./cards/cardStatementGaps.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { markJsonResponseCacheable } from "./jsonResponse.js";
import { cacheKeyCcLedgerAccount } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { dbInTransaction } from "./db.js";
import { getCreditCardAccountConfig } from "./ccAccountConfig.js";
import { listCcBillingMonthBalances } from "./ccBillingBalances.js";
import {
  pendingCuotaPurchaseLines,
  servedFacturaciones,
  type CcBillingDetailMonthRow,
  type CcBillingDetailStatementRow,
  type CcFacturacionRow,
  type CcFacturacionServedRow,
  type CcPendingCuotaPurchase,
} from "./ccBillingViews.js";
import { installmentMonthsByCurrency } from "./ccInstallmentLedgerDb.js";
import { ledgerPlans } from "./cards/purchases.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import type { CreditCardBillingConfig } from "./cards/config.js";
import { loadCreditCardBillingConfig } from "./cards/config.js";
import { ccStatementRowCount } from "./ccStatementsDb.js";
import { billingMonthForManualLedgerPurchase } from "./cards/facturacion.js";
import { associatedCardLast4sForMaster } from "./ccConsolidatedCards.js";
import {
  buildCcHistorialChartSeries,
  overlayBillingDetailMonthLines,
  type CcHistorialChartPoint,
  type CcHistorialMonthLines,
} from "./creditCardChartSeries.js";
import type {
  CcInstallmentCalendarMonthRow,
  CcInstallmentPurchaseComputed,
} from "./cards/planTypes.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import type { CcGlance } from "./ccGlance.js";
import { ccHistorialLinesAtMonthEndsFrame } from "./ccInstallmentDebtDaily.js";
import {
  computeProxyLot,
  CC_PROXY_DEFAULT_TICKERS,
  installmentPurchaseToLot,
  aggregateProxyByFacturacion,
  buildNormalPurchaseProxyForAccount,
  cardHasFacturacionProxy,
  tickersWithData,
  type ProxyLotResult,
  type ProxyFacturacionAggregate,
} from "./ccInvestmentProxy.js";



export type CcInstallmentsTotals = {
  total_remaining_principal: number | null;
  /** Sum of all cuotas due in the earliest month that still has a payment (any purchase). */
  next_calendar_month_total: number | null;
  next_calendar_month: string | null;
};

/**
 * Credit line snapshot for the card's summary cards: the configured cupo in the card's billing
 * frame (`cardBillingCurrency`), the balance
 * used on the open billing month (else the latest closed statement), and what is left.
 * Computed here so the account page and the Pasivos group page show the same numbers.
 */
export type CcCupoSnapshot = {
  total: number | null;
  used: number | null;
  /** `total − used` when both are known, else null (an unconfigured cupo is not 0). */
  available: number | null;
  /** Billing month whose `balance_statement` is `used` (open month, else latest statement). */
  billing_month: string | null;
};

/** Statement frame on purpose: the open month's rolled balance is what the bank's cupo is used by. */
export function ccCupoSnapshot(
  total: number | null,
  rows: readonly Pick<CcBillingDetailStatementRow, "billing_month" | "as_of_kind" | "balance_statement">[],
  openBillingMonth: string | null
): CcCupoSnapshot {
  const openRow =
    openBillingMonth != null ? rows.find((r) => r.billing_month === openBillingMonth) : undefined;
  const latestStatement = rows
    .filter((r) => r.as_of_kind === "statement")
    .reduce<(typeof rows)[number] | undefined>(
      (best, r) => (best == null || r.billing_month > best.billing_month ? r : best),
      undefined
    );
  const row = openRow ?? latestStatement;
  const used = row?.balance_statement ?? null;
  const totalFrame = total != null && Number.isFinite(total) ? total : null;
  return {
    total: totalFrame,
    used,
    available: totalFrame != null && used != null ? totalFrame - used : null,
    billing_month: row?.billing_month ?? null,
  };
}

function ccCupoSnapshotForAccount(
  accountId: number,
  frame: string,
  rows: readonly CcBillingDetailStatementRow[],
  openBillingMonth: string | null
): CcCupoSnapshot {
  const cupo = getCreditCardAccountConfig(accountId).cupo.find((c) => c.currency === frame)?.value ?? null;
  if (cardOwesNothingFrom(accountId) != null) return { ...ccCupoSnapshot(cupo, [], null), used: 0, available: cupo };
  // What the card uses of its line is not known while its debt is not.
  return cardDebtKnownThrough(accountId) == null ? ccCupoSnapshot(cupo, rows, openBillingMonth) : ccCupoSnapshot(cupo, [], null);
}

export type CcInstallmentsMeta = {
  installment_purchase_count?: number;
  installment_payment_count?: number;
  /** master.json key resolved client-side via t() — server payloads carry no display prose. */
  pay_by_rule_i18n_key?: string;
};


export type CcInstallmentsResponseBase = {
  account_id: number;
  /** The currency every money figure of the response is in: the card's billing frame. */
  billing_currency: string;
  has_installment_ledger: boolean;
  has_imported_statements: boolean;
  meta: CcInstallmentsMeta | null;
  /** Each in its plan's currency (`currency`). */
  purchases: CcServedInstallmentPurchase[];
  /** The largest cuota count among `purchases` (the shared segment width of their bars). */
  active_purchases_max_installments: number;
  purchases_completed: CcServedInstallmentPurchase[];
  hidden_cancelled_purchases?: CcServedInstallmentPurchase[];
  months: CcInstallmentCalendarMonthRow[];
  /** `months` per stream, each in its currency (`installmentMonthsByCurrency`): the frame first; empty with no cuotas ahead. */
  by_currency: { currency: string; months: CcInstallmentCalendarMonthRow[] }[];
  totals: CcInstallmentsTotals;
  installment_history_months?: {
    month: string;
    remaining_balance: number;
    installment_payments: number;
    ledger_remaining_installments?: number;
  }[];
  billing_detail_by_month?: CcBillingDetailMonthRow[];
  /** The facturaciones as served: per stream, the frame first (`servedFacturaciones`). */
  facturaciones?: CcFacturacionServedRow[];
  billing_config?: CreditCardBillingConfig;
  /** Credit line snapshot for the summary cards — see {@link ccCupoSnapshot}. */
  cupo?: CcCupoSnapshot;
  /**
   * Feed-typed cuota purchases still waiting for their count (`pendingCuotaPurchaseLines`): the
   * card page asks for it. Per card only — a merged group ledger does not carry it.
   */
  pending_cuota_purchases?: CcPendingCuotaPurchase[];
  open_billing_month?: string | null;
  associated_card_last4s?: string[];
  historial_chart?: CcHistorialChartPoint[];
  /** The days no statement of the card answers for (`cards/cardStatementGaps.ts`); absent when there is none. */
  statement_gaps?: StatementGapSpanDto[];
  /** Tracked proxy tickers for this response. */
  proxy_tickers?: string[];
  /** Per-facturación aggregated proxy earnings. */
  facturacion_proxy?: ProxyFacturacionAggregate[];
  /** The card page's «at a glance» block (`ccGlance.ts`); set by the account detail bundle only. */
  glance?: CcGlance | null;
};

/**
 * A purchase as the card page receives it: without its payment rows, which only the proxy reads
 * (here, from the ledger payload). The page renders none of them, and the statements, the stored
 * balance snapshot and the per-purchase proxy were left out for the same reason (2026-10-31: the
 * ·1111 bundle carried 1,3 MB of statement lines nobody drew).
 */
/** A plan row as the card payload serves it: with its plan's currency (`CcInstallmentPurchaseComputed` of the contracts). */
export type CcServedInstallmentPurchase = CcInstallmentPurchaseComputed & { currency: string };

function forCardPage(p: CcInstallmentPurchaseComputed, currencyOf: (p: CcInstallmentPurchaseComputed) => string): CcServedInstallmentPurchase {
  const { payment_statements: _paymentRows, ...rest } = p;
  return { ...rest, currency: currencyOf(p) };
}

/** A plan row's currency (its statement's, `cc_installment_purchases.currency`); a row with no plan on file throws. */
function planCurrencyReader(accountId: number): (p: CcInstallmentPurchaseComputed) => string {
  const byId = new Map(ledgerPlans(accountId).map((pl) => [pl.id, pl.currency] as const));
  return (p) => {
    const currency = p.purchase_db_id != null ? byId.get(p.purchase_db_id) : undefined;
    if (currency == null) throw new Error(`Account ${accountId}: cuota purchase ${p.purchase_id} has no plan on file to state its currency`);
    return currency;
  };
}

/**
 * @internal Exported for tests: the facturación and per-purchase proxy figures. Null for a card
 * without a facturación proxy (`cardHasFacturacionProxy`: its frame is not the proxy fund's
 * currency) — the payload then serves no proxy, and its cells read «—» as on any card without one.
 */
export function buildInstallmentProxy(
  accountId: number,
  purchases: readonly CcInstallmentPurchaseComputed[],
  facturaciones: readonly CcFacturacionRow[],
  tickers: string[],
  today: string
): { purchaseProxy: Record<number, ProxyLotResult>; facturacionProxy: ProxyFacturacionAggregate[] } | null {
  if (!cardHasFacturacionProxy(accountId)) return null;
  const purchaseProxy: Record<number, ProxyLotResult> = {};
  const allLotResults: ProxyLotResult[] = [];
  const activeTickers = tickersWithData(tickers);

  if (activeTickers.length > 0) {
    for (const p of purchases) {
      if (!p.purchase_db_id) continue;
      const lot = installmentPurchaseToLot(p);
      if (!lot) continue;
      const result = computeProxyLot(lot, activeTickers, today);
      purchaseProxy[p.purchase_db_id] = result;
      allLotResults.push(result);
    }
  }

  // Normal purchase lots, dated by the same facturaciones rows the table shows. Every withdrawal,
  // cuota or one-shot, carries the facturación that billed it.
  allLotResults.push(...buildNormalPurchaseProxyForAccount(accountId, tickers, today, facturaciones));

  // Every facturación the table shows gets a row, the ones that billed nothing at $0.
  const facturacionProxy = aggregateProxyByFacturacion(
    allLotResults,
    activeTickers,
    facturaciones.map((f) => f.billing_month)
  );
  return { purchaseProxy, facturacionProxy };
}

/**
 * A card's ledger payload (the card page's and, per master, the Pasivos group ledger's). Cached
 * per card in the `cc_ledger` cache family (`cacheFamilies.ts`: dropped by every write the change
 * log reports, historical market data, and a live tick that moved a price it read — the open
 * facturación's dollars at the live rate, the proxy's tickers); built afresh inside a
 * transaction or for explicit proxy tickers (tests, whose fixture fund is no default one).
 */
export function creditCardInstallmentsResponse(
  accountId: number,
  proxyTickers?: string[]
): CcInstallmentsResponseBase {
  if (proxyTickers !== undefined || dbInTransaction()) return buildCreditCardInstallmentsResponse(accountId, proxyTickers);
  return getAggregationCached(cacheKeyCcLedgerAccount(accountId), () =>
    markJsonResponseCacheable(buildCreditCardInstallmentsResponse(accountId))
  );
}

/** The plans of a card that owes nothing: none active, and nothing left of any. */
function settledPlans(ledger: Pick<NonNullable<ReturnType<typeof billingDetailCacheForAccount>["payload"]>, "purchases" | "purchases_completed" | "totals">) {
  const paid = ledger.purchases.map((p) => ({ ...p, remaining_principal: 0, remaining_installments: 0 }));
  return {
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [...paid, ...ledger.purchases_completed],
    totals: { ...ledger.totals, total_remaining_principal: 0, next_calendar_month: null, next_calendar_month_total: null },
  };
}

function buildCreditCardInstallmentsResponse(
  accountId: number,
  proxyTickers?: string[]
): CcInstallmentsResponseBase {
  const associated_card_last4s = associatedCardLast4sForMaster(accountId);
  const open_billing_month = billingMonthForManualLedgerPurchase(accountId);
  const tickers = proxyTickers ?? [...CC_PROXY_DEFAULT_TICKERS];
  const today = chileCalendarTodayYmd();
  // Every money figure of the payload is in the card's billing frame, named by `billing_currency`.
  const frame = cardBillingCurrency(accountId);

  // Ledger payload + billing detail + facturaciones come from the per-account aggregation
  // cache (cc.billing_detail|<id>) — shared with the CC valuations sync, one build per
  // cache generation instead of a full rebuild per request (the Pasivos group ledger calls
  // this once per master).
  const bundle = billingDetailCacheForAccount(accountId);

  const statement_gaps = cardStatementGapSpans([accountId]);
  // The months from where its statements stopped are the plans' schedule and an open month carried on, on no document.
  const end = cardMonthsEndBefore(accountId);
  const known = (month: string): boolean => end == null || month < end;
  const owesNothing = cardOwesNothingFrom(accountId) != null;
  if (bundle.payload != null) {
    // The cuota payload (months, totals, debt after, active purchases) is plan amounts: frame
    // amounts by definition, each plan row stating the frame.
    const ledger = { ...bundle.payload, months: bundle.payload.months.filter((m) => known(m.month)) };
    // Every plan of a card that owes nothing was paid, whatever its cuotas' schedule says.
    const db = owesNothing ? { ...ledger, ...settledPlans(ledger) } : ledger;
    const billingDetail = bundle.detail.filter((d) => known(d.billing_month));
    const facturaciones = bundle.facturaciones.filter((f) => known(f.billing_month));
    const served = servedFacturaciones(accountId, facturaciones);
    const currencyOf = planCurrencyReader(accountId);
    const proxy = buildInstallmentProxy(
      accountId,
      [...db.purchases, ...db.purchases_completed],
      facturaciones,
      tickers,
      today
    );
    // The historial's lines, sampled once for the chart's months: the chart plots them and the
    // detalle table's month frame is overlaid from the same map (see `overlayBillingDetailMonthLines`).
    let lines: ReadonlyMap<string, CcHistorialMonthLines> | null = null;
    const historial_chart = buildCcHistorialChartSeries(
      db.installment_history_months,
      billingDetail,
      served.bars,
      { linesForMonths: (months) => (lines = ccHistorialLinesAtMonthEndsFrame([accountId], frame, months, today)) }
    );
    return {
      account_id: accountId,
      billing_currency: frame,
      has_installment_ledger: true,
      has_imported_statements: ccStatementRowCount(accountId) > 0,
      open_billing_month,
      associated_card_last4s,
      meta: {
        installment_purchase_count: db.meta.installment_purchase_count,
        installment_payment_count: db.meta.installment_payment_count,
        pay_by_rule_i18n_key: db.meta.pay_by_rule_i18n_key,
      },
      purchases: db.purchases.map((p) => forCardPage(p, currencyOf)),
      active_purchases_max_installments: db.active_purchases_max_installments,
      purchases_completed: db.purchases_completed.map((p) => forCardPage(p, currencyOf)),
      hidden_cancelled_purchases: db.hidden_cancelled_purchases.map((p) => ({ ...p, currency: currencyOf(p) })),
      months: db.months,
      by_currency: installmentMonthsByCurrency(accountId, db.months),
      // What the plans still owe assumes the cuotas billed since the last statement were paid: not known with the debt.
      totals: cardDebtKnownThrough(accountId) == null ? db.totals : { ...db.totals, total_remaining_principal: null, next_calendar_month: null, next_calendar_month_total: null },
      installment_history_months: db.installment_history_months,
      billing_detail_by_month: overlayBillingDetailMonthLines(billingDetail, lines),
      facturaciones: served.rows,
      billing_config: loadCreditCardBillingConfig(accountId),
      cupo: ccCupoSnapshotForAccount(accountId, frame, billingDetail, open_billing_month),
      pending_cuota_purchases: pendingCuotaPurchaseLines(accountId),
      historial_chart,
      ...(statement_gaps.length > 0 ? { statement_gaps } : {}),
      ...(proxy == null ? {} : { proxy_tickers: tickers, facturacion_proxy: proxy.facturacionProxy }),
    };
  }

  if (ccStatementRowCount(accountId) > 0) {
    const billing = listCcBillingMonthBalances(accountId);
    const latestCupo =
      billing.length > 0
        ? [...billing].sort((a, b) => b.as_of_date.localeCompare(a.as_of_date))[0]!.cupo_utilizado_frame
        : 0;
    const billingDetail = bundle.detail.filter((d) => known(d.billing_month));
    const served = servedFacturaciones(accountId, bundle.facturaciones.filter((f) => known(f.billing_month)));
    // No plan ledger: the «deuda en cuotas» line has nothing to walk, but the owed walk still
    // gives the «saldo total» line, and the table shows what the chart draws, as on a card
    // with plans.
    let lines: ReadonlyMap<string, CcHistorialMonthLines> | null = null;
    const historial_chart = buildCcHistorialChartSeries([], billingDetail, served.bars, {
      linesForMonths: (months) => (lines = ccHistorialLinesAtMonthEndsFrame([accountId], frame, months, today)),
    });
    return {
      account_id: accountId,
      billing_currency: frame,
      has_installment_ledger: false,
      has_imported_statements: true,
      open_billing_month,
      associated_card_last4s,
      meta: {
        pay_by_rule_i18n_key: "account.creditCard.payByRule.statementsOnly",
      },
      purchases: [],
      active_purchases_max_installments: 0,
      purchases_completed: [],
      hidden_cancelled_purchases: [],
      months: [],
      by_currency: [],
      totals: {
        total_remaining_principal: owesNothing ? 0 : cardDebtKnownThrough(accountId) == null ? latestCupo : null,
        next_calendar_month_total: null,
        next_calendar_month: null,
      },
      billing_detail_by_month: overlayBillingDetailMonthLines(billingDetail, lines),
      facturaciones: served.rows,
      billing_config: loadCreditCardBillingConfig(accountId),
      cupo: ccCupoSnapshotForAccount(accountId, frame, billingDetail, open_billing_month),
      pending_cuota_purchases: pendingCuotaPurchaseLines(accountId),
      historial_chart,
      ...(statement_gaps.length > 0 ? { statement_gaps } : {}),
    };
  }

  return {
    account_id: accountId,
    billing_currency: frame,
    has_installment_ledger: false,
    has_imported_statements: false,
    open_billing_month,
    associated_card_last4s,
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    hidden_cancelled_purchases: [],
    months: [],
    by_currency: [],
    totals: {
      total_remaining_principal: 0,
      next_calendar_month_total: null,
      next_calendar_month: null,
    },
  };
}
