/**
 * Canonical Patrimonio neto consolidated monthly series: Σ of the net-worth buckets
 * (cash_eqs CC-adjusted via per-bucket consolidation).
 */

import { monthKeyFromYmd } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { flowAdjustedPct, groupStartFrameFlow } from "./periodReturns.js";
import { withRunningPlTotals } from "./monthlyPerfRollup.js";
import {
  getGroupConsolidatedMonthlyPerfForRows,
  type ConsolidatedMonthlyPerfRow,
  type TsUnit,
} from "./groupMonthlyPerfConsolidation.js";
import { investmentRootSlugs, nwBucketSlugs } from "./navTreeModel.js";
import { listAccountsForGroupTab } from "./valuationTimeseries.js";

function sumBucketConsolidatedRows(
  bucketRows: readonly ConsolidatedMonthlyPerfRow[][],
  unit: TsUnit
): ConsolidatedMonthlyPerfRow[] {
  const byMonth = new Map<string, ConsolidatedMonthlyPerfRow>();
  const returnLegs = new Map<string, { closing: number; prior: number; differs: boolean }>();

  for (const rows of bucketRows) {
    for (const row of rows) {
      const mk = monthKeyFromYmd(row.as_of_date);
      const existing =
        byMonth.get(mk) ??
        ({
          as_of_date: row.as_of_date,
          closing_value: 0,
          prior_closing: null as number | null,
          net_capital_flow: 0,
          stock_units_inflow: 0,
          nominal_pl: null as number | null,
          pct_month: null,
          ytd_nominal_pl: null,
          cumulative_nominal_pl: null,
          end_charged_flow: 0,
        } satisfies ConsolidatedMonthlyPerfRow);

      if (mk === monthKeyFromYmd(chileCalendarTodayYmd())) {
        existing.as_of_date = row.as_of_date;
      } else if (row.as_of_date > existing.as_of_date) {
        existing.as_of_date = row.as_of_date;
      }

      existing.closing_value += row.closing_value;
      existing.net_capital_flow += row.net_capital_flow;
      existing.stock_units_inflow += row.stock_units_inflow;
      existing.end_charged_flow += row.end_charged_flow;
      // The closes a return counts (`valuationIncomplete.ts`), summed bucket by bucket; kept only where they differ.
      const legs = returnLegs.get(mk) ?? { closing: 0, prior: 0, differs: false };
      legs.closing += row.return_closing_value ?? row.closing_value;
      if (row.prior_closing != null && Number.isFinite(row.prior_closing)) legs.prior += row.return_prior_closing ?? row.prior_closing;
      if (row.return_closing_value !== undefined || row.return_prior_closing !== undefined) legs.differs = true;
      returnLegs.set(mk, legs);

      if (row.prior_closing != null && Number.isFinite(row.prior_closing)) {
        existing.prior_closing = (existing.prior_closing ?? 0) + row.prior_closing;
      }
      if (row.nominal_pl != null && Number.isFinite(row.nominal_pl)) {
        existing.nominal_pl = (existing.nominal_pl ?? 0) + row.nominal_pl;
      }

      byMonth.set(mk, existing);
    }
  }

  for (const [mk, legs] of returnLegs) {
    const row = byMonth.get(mk);
    if (row == null || !legs.differs) continue;
    row.return_closing_value = legs.closing;
    if (row.prior_closing != null) row.return_prior_closing = legs.prior;
  }

  const asc = [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, row]) => {
      const prior = row.prior_closing;
      const net = row.net_capital_flow;
      const nominal = row.nominal_pl;
      // Members that emptied inside a bucket keep their withdrawal charged at the month end.
      const pct = flowAdjustedPct(
        nominal,
        prior == null ? null : (row.return_prior_closing ?? prior),
        groupStartFrameFlow(net, row.end_charged_flow),
        row.return_closing_value ?? row.closing_value,
        unit
      );
      return { ...row, pct_month: pct };
    });

  return withRunningPlTotals(asc).reverse();
}

function loadBucketConsolidatedMonthly(bucket: string, unit: TsUnit): ConsolidatedMonthlyPerfRow[] {
  const tabRows = listAccountsForGroupTab(bucket);
  if (!tabRows.length) return [];
  return getGroupConsolidatedMonthlyPerfForRows(tabRows, bucket, unit);
}

/** Patrimonio neto consolidated monthly (newest first). Single source for card, chart, detalle. */
export function buildNetWorthConsolidatedMonthly(unit: TsUnit = "clp"): ConsolidatedMonthlyPerfRow[] {
  const bucketRows = nwBucketSlugs().map((slug) =>
    loadBucketConsolidatedMonthly(slug, unit)
  );
  return sumBucketConsolidatedRows(bucketRows, unit);
}

/** Inversiones nav hub: Σ of the investment roots' consolidations (same path as child group pages). */
export function buildInversionesConsolidatedMonthly(
  unit: TsUnit = "clp"
): ConsolidatedMonthlyPerfRow[] {
  const bucketRows = investmentRootSlugs().map((slug) =>
    loadBucketConsolidatedMonthly(slug, unit)
  );
  return sumBucketConsolidatedRows(bucketRows, unit);
}

