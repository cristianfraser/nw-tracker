/**
 * The series of the day-period CC historial chart, attached to a `/api/daily-series`
 * payload: `cc_owed` (saldo total — Σ of the scope's CC-master lines, the per-day owed walk),
 * `cc_installment_debt` (deuda en cuotas — Σ per master), `cc_plan_tail` (the future plan
 * simulation over one shared grid) and `cc_facturacion_bars` (one stack per billing month, Σ of the
 * members' bars, on the month's latest member close). One builder for both scopes: a card's own page passes its single id, a Pasivos /
 * credit-card group page the masters its merged monthly ledger sums (`resolveCcMasterAccountIds`),
 * so the two grains agree on membership. Absent when no member has an installment schedule (as
 * before: those cards draw no daily historial).
 *
 * In the series' unit: the owed lines come from the series itself; the plan debt, the plan tail
 * and the bars are built in each card's billing frame and converted at each point's day at the
 * debt side, as a card's owed converts (a day with no rate on file reads null; the tail's future
 * days read today's rate). A group converts each member from its own frame (its card payload's
 * `billing_currency`); a card's own block is still built in pesos (wave 2 of
 * docs/card-billing-frame-plan.md). The `_clp`-suffixed keys (`plan_debt`, `facturado_*_clp`)
 * are the historial chart's shared shape and hold the series' unit; `facturado_foreign` stays the
 * statement's own amounts. In a member's frame nothing of it is converted. The card pages ask for
 * pesos (their monthly historial is the CLP card ledger), so the two grains agree.
 */
import { cardFrameOwedIn } from "./cardValueInUnit.js";
import { CARD_BILLING_CURRENCY } from "./cards/cardCurrencies.js";
import {
  ccInstallmentDebtDailyClpForAccounts,
  ccInstallmentPlanEndYmd,
  ccInstallmentPlanTailClpForAccounts,
  sumCcPlanTails,
  sumNullableDailySeries,
  type CcPlanTailPoint,
} from "./ccInstallmentDebtDaily.js";
import { closeEvidenceForBillingMonth } from "./cards/facturacion.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  buildCcHistorialChartSeries,
  facturacionBarsOnMonthCloseDates,
  type CcFacturacionBarPoint,
  type CcFacturadoBarSegments,
  type CcHistorialChartPoint,
} from "./creditCardChartSeries.js";
import { resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import type { BucketDailySeries } from "./dailySeries.js";
import type { CurrencyCode } from "./rates.js";

export type CcDailyHistorialBlock = {
  /** Per-day owed (the series' unit), index-aligned with `points`: Σ of the scope's CC-master lines. */
  cc_owed: (number | null)[];
  /** Per-day plan debt («deuda en cuotas», the series' unit), index-aligned with `points`. */
  cc_installment_debt: (number | null)[];
  /** Future daily tail (`today+1 .. plan end`, the series' unit); absent once every plan has settled. */
  cc_plan_tail?: CcPlanTailPoint[];
  /**
   * One bar per billing month — the Σ of the members' bars, as the monthly chart stacks them —
   * on the latest close among the members that billed it; ascending, from the series' first day.
   * A date can lie past the grid (an open month closing after the plan tail ends); the chart
   * extends its axis to reach it.
   */
  cc_facturacion_bars: CcFacturacionBarPoint[];
};

/** A frame amount the card owes (or billed) in `unit` on `ymd` (`cardFrameOwedIn`; as it is in its own frame). */
const frameOwedIn = cardFrameOwedIn;

function tailPointIn(p: CcPlanTailPoint, frame: CurrencyCode, unit: CurrencyCode): CcPlanTailPoint {
  if (unit === frame) return p;
  const plan = frameOwedIn(p.plan_debt, frame, unit, p.as_of_date);
  const balance = frameOwedIn(p.balance, frame, unit, p.as_of_date);
  if (plan == null || balance == null) {
    throw new Error(`CC plan tail ${p.as_of_date}: no ${frame}→${unit} rate`);
  }
  return { as_of_date: p.as_of_date, plan_debt: plan, balance };
}

/** A bar's segments in `unit` on `ymd`: one rate per bar (the debt side, what it billed), so the segments still add up. */
function barSegmentsIn<T extends CcFacturadoBarSegments>(b: T, frame: CurrencyCode, unit: CurrencyCode, ymd: string): T {
  if (unit === frame) return b;
  return {
    ...b,
    facturado_cuotas: frameOwedIn(b.facturado_cuotas, frame, unit, ymd, "debt"),
    facturado_rest: frameOwedIn(b.facturado_rest, frame, unit, ymd, "debt"),
    facturado_foreign_total: frameOwedIn(b.facturado_foreign_total, frame, unit, ymd, "debt"),
    facturado_total: frameOwedIn(b.facturado_total, frame, unit, ymd, "debt"),
  };
}

function barIn(b: CcFacturacionBarPoint, frame: CurrencyCode, unit: CurrencyCode): CcFacturacionBarPoint {
  return barSegmentsIn(b, frame, unit, b.as_of_date);
}

/**
 * Each master's monthly historial bars (the monthly chart's own builder over the same cached
 * bundle) with the close each billing month is dated on: the facturaciones table's close for a
 * billed, provisional or open month, the best published — else config — close for a month the plan
 * only projects.
 */
function facturacionBarCards(
  masterIds: readonly number[]
): { points: CcHistorialChartPoint[]; closeIsoForMonth: (billingMonth: string) => string }[] {
  return masterIds.map((accountId) => {
    const bundle = billingDetailCacheForAccount(accountId);
    const closeByMonth = new Map(bundle.facturaciones.map((f) => [f.billing_month, f.close_date_iso] as const));
    let statements: readonly CcStatementRow[] | undefined;
    return {
      points: buildCcHistorialChartSeries(
        bundle.payload?.installment_history_months ?? [],
        bundle.detail,
        bundle.facturaciones
      ),
      closeIsoForMonth: (billingMonth: string) => {
        const billed = closeByMonth.get(billingMonth);
        if (billed) return billed;
        statements ??= listCcStatementsForAccount(accountId);
        return closeEvidenceForBillingMonth(accountId, billingMonth, statements).close_iso;
      },
    };
  });
}

/** Every master's bars, summed per billing month and placed on the month's latest master close. */
function facturacionBarsForMasters(masterIds: readonly number[]): CcFacturacionBarPoint[] {
  return facturacionBarsOnMonthCloseDates(facturacionBarCards(masterIds));
}

/**
 * Build the block for the given masters over `series` (built with `includeAccounts: true`, in any
 * unit), every master billing in `frame`. A master with no line in the series — a nav-omitted
 * retired master the config still lists — adds nothing to `cc_owed`; its (settled) plan still
 * walks the debt/tail sums.
 */
function blockForFrame(
  masterIds: readonly number[],
  series: BucketDailySeries,
  frame: CurrencyCode
): CcDailyHistorialBlock | null {
  const unit: CurrencyCode = series.unit;
  const dates = series.points.map((p) => p.as_of_date);
  const debtFrame = ccInstallmentDebtDailyClpForAccounts(masterIds, dates);
  if (!debtFrame) return null;
  const debt = debtFrame.map((v, i) => frameOwedIn(v, frame, unit, dates[i]!));
  const todayYmd = dates.at(-1) ?? chileCalendarTodayYmd();
  const tailFrame = ccInstallmentPlanTailClpForAccounts(masterIds, todayYmd);
  const tail = tailFrame ? tailFrame.map((p) => tailPointIn(p, frame, unit)) : null;
  const firstYmd = dates[0] ?? todayYmd;
  const bars = facturacionBarsForMasters(masterIds)
    .filter((b) => b.as_of_date >= firstYmd)
    .map((b) => barIn(b, frame, unit));
  return {
    cc_owed: owedLine(masterIds, series),
    cc_installment_debt: debt,
    ...(tail ? { cc_plan_tail: tail } : {}),
    cc_facturacion_bars: bars,
  };
}

/** Σ of the masters' lines in the series (the per-day owed walk, already in the series' unit). */
function owedLine(masterIds: readonly number[], series: BucketDailySeries): (number | null)[] {
  const memberIds = new Set(masterIds);
  const lines = (series.accounts ?? []).filter((l) => memberIds.has(l.account_id));
  return sumNullableDailySeries(
    lines.map((l) => l.values),
    series.points.length
  );
}

/**
 * A card's own block: its billing frame is still pesos here (docs/card-billing-frame-plan.md wave
 * 2 reads it from the card).
 */
export function ccDailyHistorialBlockForMasters(
  masterIds: readonly number[],
  series: BucketDailySeries
): CcDailyHistorialBlock | null {
  return blockForFrame(masterIds, series, CARD_BILLING_CURRENCY);
}

/**
 * The group block over cards that bill in different currencies: each frame's plan debt and plan
 * tail converted on its own (the tails over one shared grid), each card's bars at its own close
 * before they are summed per billing month.
 */
function blockForFrames(
  byFrame: ReadonlyMap<CurrencyCode, number[]>,
  series: BucketDailySeries
): CcDailyHistorialBlock | null {
  const unit: CurrencyCode = series.unit;
  const dates = series.points.map((p) => p.as_of_date);
  const allIds = [...byFrame.values()].flat();
  const todayYmd = dates.at(-1) ?? chileCalendarTodayYmd();
  const gridEnd = ccInstallmentPlanEndYmd(allIds);
  const debts: (number | null)[][] = [];
  const tails: CcPlanTailPoint[][] = [];
  const barCards: ReturnType<typeof facturacionBarCards> = [];
  for (const [frame, ids] of byFrame) {
    const debtFrame = ccInstallmentDebtDailyClpForAccounts(ids, dates);
    if (debtFrame) debts.push(debtFrame.map((v, i) => frameOwedIn(v, frame, unit, dates[i]!)));
    const tailFrame = gridEnd > todayYmd ? ccInstallmentPlanTailClpForAccounts(ids, todayYmd, gridEnd) : null;
    if (tailFrame) tails.push(tailFrame.map((p) => tailPointIn(p, frame, unit)));
    for (const card of facturacionBarCards(ids)) {
      barCards.push({
        closeIsoForMonth: card.closeIsoForMonth,
        points: card.points.map((p) => barSegmentsIn(p, frame, unit, card.closeIsoForMonth(p.month))),
      });
    }
  }
  if (debts.length === 0) return null;
  const firstYmd = dates[0] ?? todayYmd;
  return {
    cc_owed: owedLine(allIds, series),
    cc_installment_debt: sumNullableDailySeries(debts, dates.length),
    ...(tails.length > 0 ? { cc_plan_tail: sumCcPlanTails(tails) } : {}),
    cc_facturacion_bars: facturacionBarsOnMonthCloseDates(barCards).filter((b) => b.as_of_date >= firstYmd),
  };
}

/**
 * Group-scope block over the masters the merged monthly ledger sums; null for non-CC groups. Each
 * member is converted from its own frame (its card payload's `billing_currency`) into the series'
 * unit; members of one frame are summed in it first, so a group whose cards share a frame converts
 * as one card would.
 */
export function ccDailyHistorialBlockForGroup(
  portfolioGroupSlug: string,
  series: BucketDailySeries
): CcDailyHistorialBlock | null {
  const masterIds = resolveCcMasterAccountIds(portfolioGroupSlug);
  if (masterIds.length === 0) return null;
  const byFrame = new Map<CurrencyCode, number[]>();
  for (const id of masterIds) {
    const frame = creditCardInstallmentsResponse(id).billing_currency;
    byFrame.set(frame, [...(byFrame.get(frame) ?? []), id]);
  }
  if (byFrame.size === 1) {
    const [frame, ids] = [...byFrame.entries()][0]!;
    return blockForFrame(ids, series, frame);
  }
  return blockForFrames(byFrame, series);
}
