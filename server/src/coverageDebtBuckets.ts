import { averageRgbTriplets, getAccountColorRgb } from "./chartColorRgb.js";
import { pageChartPlan } from "./groupChartBuckets.js";
import { getNavChartGroupNodeBySlug } from "./navTree.js";
import type { ProportionalSeriesLineMeta } from "./proportionalSeries.js";

/** One debt bucket of a liabilities page (the mortgage group, the credit cards) and its accounts. */
export type CoverageDebtBucket = { meta: ProportionalSeriesLineMeta; accountIds: number[] };

/**
 * The debt buckets a liabilities page stacks under its total owed: the page's own chart buckets
 * (`pageChartPlan`, the plan its grouped valuation lines follow), each with the liability
 * accounts it holds, in page order; a bucket holding none is left out. Throws on a page with no
 * liabilities plan and on an account no bucket holds: the stack must add up to the total.
 */
export function coverageDebtBuckets(groupSlug: string, liabilityAccountIds: readonly number[]): CoverageDebtBucket[] {
  const navNode = getNavChartGroupNodeBySlug(groupSlug);
  const chartPlan = navNode ? pageChartPlan(navNode) : null;
  if (chartPlan?.kind !== "liabilities") {
    throw new Error(`coverage debt buckets: ${groupSlug} has no liabilities chart plan`);
  }
  const { plan } = chartPlan;
  const idsByKey = new Map<string, number[]>();
  for (const id of liabilityAccountIds) {
    const key = plan.idToBucket(id);
    if (key == null) throw new Error(`coverage debt buckets: account ${id} is in no bucket of ${groupSlug}`);
    idsByKey.set(key, [...(idsByKey.get(key) ?? []), id]);
  }
  return plan.orderedKeys.flatMap((key) => {
    const accountIds = idsByKey.get(key);
    if (!accountIds) return [];
    const m = plan.meta[key]!;
    const color_rgb = m.color_rgb ?? averageRgbTriplets(accountIds.map((id) => getAccountColorRgb(id))) ?? null;
    return [
      {
        meta: {
          dataKey: `debt:${m.dataKey}`,
          name: m.name,
          ...(m.name_i18n_key ? { name_i18n_key: m.name_i18n_key } : {}),
          ...(color_rgb ? { color_rgb } : {}),
        },
        accountIds,
      },
    ];
  });
}
