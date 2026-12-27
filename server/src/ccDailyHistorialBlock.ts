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
 * A card's own block is a native surface (docs/history/card-billing-frame-plan.md): built and served in
 * the card's billing frame whatever unit the series was asked in, its owed line read from the
 * card's series in the frame (the owed sub-balances valued in the frame on each day), so it equals
 * the card page's monthly historial on every month-end. A group's block is in the series' unit:
 * the owed lines come from the series itself; the plan debt and the plan tail are built in each
 * card's billing frame and converted at each point's day at the debt side, as a card's owed
 * converts (a day with no rate on file throws; the tail's future days read today's rate); the bars
 * are the group's monthly bars: each card's bar in the unit as its group row builds it (per stream,
 * at the stored mid on its own close day), then summed. A group converts each member from its own frame (its card payload's
 * `billing_currency`). `other_streams` stays each stream's own amounts. Either block names
 * the currency its figures are in (`cc_currency`).
 */
import { cardFrameOwedIn } from "./cardValueInUnit.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import {
  ccInstallmentDebtDailyFrameForAccounts,
  ccInstallmentPlanEndYmd,
  ccInstallmentPlanTailFrameForAccounts,
  sumCcPlanTails,
  sumNullableDailySeries,
  type CcPlanTailPoint,
} from "./ccInstallmentDebtDaily.js";
import { closeEvidenceForBillingMonth } from "./cards/facturacion.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturacionBarParts } from "./ccBillingViews.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  buildCcHistorialChartSeries,
  facturacionBarsOnMonthCloseDates,
  type CcFacturacionBarPoint,
  type CcHistorialChartPoint,
} from "./creditCardChartSeries.js";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { cardStatementGapSpans } from "./cards/cardStatementGaps.js";
import { memberHistorialInUnit, resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import type { BucketDailySeries } from "./dailySeries.js";
import { roundToCurrency } from "./displayUnits.js";
import type { CurrencyCode } from "./rates.js";

export type CcDailyHistorialBlock = {
  /** The currency of every figure of the block: a card's billing frame, a group's series unit. */
  cc_currency: CurrencyCode;
  /** Per-day owed (`cc_currency`), index-aligned with `points`: Σ of the scope's CC-master lines. */
  cc_owed: (number | null)[];
  /** Per-day plan debt («deuda en cuotas», `cc_currency`), index-aligned with `points`. */
  cc_installment_debt: (number | null)[];
  /** Future daily tail (`today+1 .. plan end`, `cc_currency`); absent once every plan has settled. */
  cc_plan_tail?: CcPlanTailPoint[];
  /**
   * One bar per billing month — the Σ of the members' bars, as the monthly chart stacks them —
   * on the latest close among the members that billed it; ascending, from the series' first day.
   * A date can lie past the grid (an open month closing after the plan tail ends); the chart
   * extends its axis to reach it.
   */
  cc_facturacion_bars: CcFacturacionBarPoint[];
  /** The days no statement of one of the cards answers for (`cards/cardStatementGaps.ts`); absent when there is none. */
  cc_statement_gaps?: StatementGapSpanDto[];
};

function statementGapsOfBlock(masterIds: readonly number[]): Pick<CcDailyHistorialBlock, "cc_statement_gaps"> {
  const spans = cardStatementGapSpans(masterIds);
  return spans.length > 0 ? { cc_statement_gaps: spans } : {};
}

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
 * A card's monthly points in `unit` with its bars as the group's monthly bars draw them
 * (`memberHistorialInUnit`: a facturación's bar built per stream like its row, so it adds up to the
 * row's total in the unit; a month with no facturación converted at its day's mid). A missing rate throws.
 */
function cardPointsInUnit(
  card: { accountId: number; points: CcHistorialChartPoint[] },
  frame: CurrencyCode,
  unit: CurrencyCode
): CcHistorialChartPoint[] {
  if (unit === frame) return card.points;
  return memberHistorialInUnit(creditCardInstallmentsResponse(card.accountId), unit, chileCalendarTodayYmd());
}

/** The summed bars of the members that bill in `frame`, each card in `unit` (`cardPointsInUnit`), then summed per month. */
export function framedFacturacionBars(
  cards: readonly { accountId: number; points: CcHistorialChartPoint[]; closeIsoForMonth: (m: string) => string }[],
  frame: CurrencyCode,
  unit: CurrencyCode
): CcFacturacionBarPoint[] {
  return facturacionBarsOnMonthCloseDates(
    cards.map((card) => ({ closeIsoForMonth: card.closeIsoForMonth, points: cardPointsInUnit(card, frame, unit) }))
  );
}

function roundBars(bars: CcFacturacionBarPoint[], unit: CurrencyCode): CcFacturacionBarPoint[] {
  const rn = (v: number | null) => (v == null ? null : roundToCurrency(v, unit));
  return bars.map((b) => ({
    ...b,
    facturado_cuotas: rn(b.facturado_cuotas),
    facturado_rest: rn(b.facturado_rest),
    other_streams_total: rn(b.other_streams_total),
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
        facturacionBarParts(accountId, bundle.facturaciones)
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
 * unit; the block is in that unit), every master billing in `frame`. A master with no line in the
 * series — a nav-omitted retired master the config still lists — adds nothing to `cc_owed`; its
 * (settled) plan still walks the debt/tail sums.
 */
export function blockForFrame(
  masterIds: readonly number[],
  series: BucketDailySeries,
  frame: CurrencyCode
): CcDailyHistorialBlock | null {
  const unit: CurrencyCode = series.unit;
  const dates = series.points.map((p) => p.as_of_date);
  const debtFrame = ccInstallmentDebtDailyFrameForAccounts(masterIds, frame, dates);
  if (!debtFrame) return null;
  const debt = debtFrame.map((v, i) => frameOwedStrict(v, frame, unit, dates[i]!));
  const todayYmd = dates.at(-1) ?? chileCalendarTodayYmd();
  const tailFrame = ccInstallmentPlanTailFrameForAccounts(masterIds, frame, todayYmd);
  const tail = tailFrame ? tailFrame.map((p) => tailPointIn(p, frame, unit)) : null;
  const firstYmd = dates[0] ?? todayYmd;
  const bars = framedFacturacionBars(facturacionBarCards(masterIds), frame, unit)
    .filter((b) => b.as_of_date >= firstYmd);
  return {
    cc_currency: unit,
    cc_owed: owedLine(masterIds, series),
    cc_installment_debt: debt,
    ...(tail ? { cc_plan_tail: tail } : {}),
    cc_facturacion_bars: unit === frame ? bars : roundBars(bars, unit),
    ...statementGapsOfBlock(masterIds),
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
 * A card's own block, in its billing frame whatever unit `series` is in: built over `series` when
 * that is the frame, else over the card's series in the frame (`seriesIn`, the same scope and days,
 * so the same grid). Its `cc_currency` is the frame.
 */
export function ccDailyHistorialBlockForCard(
  accountId: number,
  series: BucketDailySeries,
  seriesIn: (unit: CurrencyCode) => BucketDailySeries
): CcDailyHistorialBlock | null {
  const frame = cardBillingCurrency(accountId);
  const frameSeries = series.unit === frame ? series : seriesIn(frame);
  if (frameSeries.unit !== frame) {
    throw new Error(`CC daily block of card ${accountId}: asked for its series in ${frame}, got ${frameSeries.unit}`);
  }
  const grid = (s: BucketDailySeries) => s.points.map((p) => p.as_of_date).join(",");
  if (frameSeries !== series && grid(frameSeries) !== grid(series)) {
    throw new Error(`CC daily block of card ${accountId}: its ${frame} series is on another grid than the ${series.unit} one`);
  }
  return blockForFrame([accountId], frameSeries, frame);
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
    const debtFrame = ccInstallmentDebtDailyFrameForAccounts(ids, frame, dates);
    if (debtFrame) debts.push(debtFrame.map((v, i) => frameOwedStrict(v, frame, unit, dates[i]!)));
    const tailFrame = gridEnd > todayYmd ? ccInstallmentPlanTailFrameForAccounts(ids, frame, todayYmd, gridEnd) : null;
    if (tailFrame) tails.push(tailFrame.map((p) => tailPointIn(p, frame, unit)));
    barCards.push(
      ...facturacionBarCards(ids).map((card) => ({
        closeIsoForMonth: card.closeIsoForMonth,
        points: cardPointsInUnit(card, frame, unit),
      }))
    );
  }
  if (debts.length === 0) return null;
  const firstYmd = dates[0] ?? todayYmd;
  return {
    cc_currency: unit,
    cc_owed: owedLine(allIds, series),
    cc_installment_debt: sumNullableDailySeries(debts, dates.length),
    ...(tails.length > 0 ? { cc_plan_tail: sumCcPlanTails(tails) } : {}),
    cc_facturacion_bars: roundBars(facturacionBarsOnMonthCloseDates(barCards), unit).filter((b) => b.as_of_date >= firstYmd),
    ...statementGapsOfBlock(allIds),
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
