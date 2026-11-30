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
 * In the series' unit: the owed lines come from the series itself; the plan debt and the plan tail
 * are built in each card's billing frame and converted at each point's day at the debt side, as a
 * card's owed converts (a day with no rate on file throws; the tail's future days read today's
 * rate). The bars convert as the group's monthly bars do: each card's bar at the stored mid on
 * its own close day, then summed. A group converts each member from its own frame (its card payload's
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
import { memberConverter, resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import type { BucketDailySeries } from "./dailySeries.js";
import { roundToCurrency } from "./displayUnits.js";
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

/** {@link frameOwedIn} that throws when a figure has no rate on file for its day (an absent figure stays null). */
function frameOwedStrict(v: number | null, frame: CurrencyCode, unit: CurrencyCode, ymd: string): number | null {
  if (v == null) return null;
  const out = frameOwedIn(v, frame, unit, ymd);
  if (out == null || !Number.isFinite(out)) throw new Error(`CC plan debt ${ymd}: no ${frame}→${unit} rate`);
  return out;
}

/** @internal exported for tests */
export function tailPointIn(p: CcPlanTailPoint, frame: CurrencyCode, unit: CurrencyCode): CcPlanTailPoint {
  if (unit === frame) return p;
  return {
    as_of_date: p.as_of_date,
    plan_debt: frameOwedStrict(p.plan_debt, frame, unit, p.as_of_date)!,
    balance: frameOwedStrict(p.balance, frame, unit, p.as_of_date)!,
  };
}

/**
 * A card's bar in `unit`, as the group's monthly bars convert it (`memberConverter`): each segment
 * at the stored mid of the card's own close day, rounded to the unit's coin. A missing rate throws.
 */
function barAtMid<T extends CcFacturadoBarSegments>(b: T, accountId: number, frame: CurrencyCode, unit: CurrencyCode, closeYmd: string): T {
  if (unit === frame) return b;
  const c = memberConverter(accountId, frame, unit, chileCalendarTodayYmd());
  return {
    ...b,
    facturado_cuotas: c.nullable(b.facturado_cuotas, closeYmd),
    facturado_rest: c.nullable(b.facturado_rest, closeYmd),
    facturado_foreign_total: c.nullable(b.facturado_foreign_total, closeYmd),
    facturado_total: c.nullable(b.facturado_total, closeYmd),
  };
}

/** The summed bars of the members that bill in `frame`, each card converted at its own close, then summed per month. */
export function framedFacturacionBars(
  cards: readonly { accountId: number; points: CcHistorialChartPoint[]; closeIsoForMonth: (m: string) => string }[],
  frame: CurrencyCode,
  unit: CurrencyCode
): CcFacturacionBarPoint[] {
  return facturacionBarsOnMonthCloseDates(
    cards.map((card) => ({
      closeIsoForMonth: card.closeIsoForMonth,
      points: card.points.map((p) => barAtMid(p, card.accountId, frame, unit, card.closeIsoForMonth(p.month))),
    }))
  );
}

function roundBars(bars: CcFacturacionBarPoint[], unit: CurrencyCode): CcFacturacionBarPoint[] {
  const rn = (v: number | null) => (v == null ? null : roundToCurrency(v, unit));
  return bars.map((b) => ({
    ...b,
    facturado_cuotas: rn(b.facturado_cuotas),
    facturado_rest: rn(b.facturado_rest),
    facturado_foreign_total: rn(b.facturado_foreign_total),
    facturado_total: rn(b.facturado_total),
  }));
}

/**
 * Each master's monthly historial bars (the monthly chart's own builder over the same cached
 * bundle) with the close each billing month is dated on: the facturaciones table's close for a
 * billed, provisional or open month, the best published — else config — close for a month the plan
 * only projects.
 */
function facturacionBarCards(
  masterIds: readonly number[]
): { accountId: number; points: CcHistorialChartPoint[]; closeIsoForMonth: (billingMonth: string) => string }[] {
  return masterIds.map((accountId) => {
    const bundle = billingDetailCacheForAccount(accountId);
    const closeByMonth = new Map(bundle.facturaciones.map((f) => [f.billing_month, f.close_date_iso] as const));
    let statements: readonly CcStatementRow[] | undefined;
    return {
      accountId,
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

/**
 * Build the block for the given masters over `series` (built with `includeAccounts: true`, in any
 * unit), every master billing in `frame`. A master with no line in the series — a nav-omitted
 * retired master the config still lists — adds nothing to `cc_owed`; its (settled) plan still
 * walks the debt/tail sums.
 */
export function blockForFrame(
  masterIds: readonly number[],
  series: BucketDailySeries,
  frame: CurrencyCode
): CcDailyHistorialBlock | null {
  const unit: CurrencyCode = series.unit;
  const dates = series.points.map((p) => p.as_of_date);
  const debtFrame = ccInstallmentDebtDailyClpForAccounts(masterIds, dates);
  if (!debtFrame) return null;
  const debt = debtFrame.map((v, i) => frameOwedStrict(v, frame, unit, dates[i]!));
  const todayYmd = dates.at(-1) ?? chileCalendarTodayYmd();
  const tailFrame = ccInstallmentPlanTailClpForAccounts(masterIds, todayYmd);
  const tail = tailFrame ? tailFrame.map((p) => tailPointIn(p, frame, unit)) : null;
  const firstYmd = dates[0] ?? todayYmd;
  const bars = framedFacturacionBars(facturacionBarCards(masterIds), frame, unit)
    .filter((b) => b.as_of_date >= firstYmd);
  return {
    cc_owed: owedLine(masterIds, series),
    cc_installment_debt: debt,
    ...(tail ? { cc_plan_tail: tail } : {}),
    cc_facturacion_bars: unit === frame ? bars : roundBars(bars, unit),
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
export function blockForFrames(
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
  const barCards: { points: CcHistorialChartPoint[]; closeIsoForMonth: (m: string) => string }[] = [];
  for (const [frame, ids] of byFrame) {
    const debtFrame = ccInstallmentDebtDailyClpForAccounts(ids, dates);
    if (debtFrame) debts.push(debtFrame.map((v, i) => frameOwedStrict(v, frame, unit, dates[i]!)));
    const tailFrame = gridEnd > todayYmd ? ccInstallmentPlanTailClpForAccounts(ids, todayYmd, gridEnd) : null;
    if (tailFrame) tails.push(tailFrame.map((p) => tailPointIn(p, frame, unit)));
    barCards.push(
      ...facturacionBarCards(ids).map((card) => ({
        closeIsoForMonth: card.closeIsoForMonth,
        points: card.points.map((p) => barAtMid(p, card.accountId, frame, unit, card.closeIsoForMonth(p.month))),
      }))
    );
  }
  if (debts.length === 0) return null;
  const firstYmd = dates[0] ?? todayYmd;
  return {
    cc_owed: owedLine(allIds, series),
    cc_installment_debt: sumNullableDailySeries(debts, dates.length),
    ...(tails.length > 0 ? { cc_plan_tail: sumCcPlanTails(tails) } : {}),
    cc_facturacion_bars: roundBars(facturacionBarsOnMonthCloseDates(barCards), unit).filter((b) => b.as_of_date >= firstYmd),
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
