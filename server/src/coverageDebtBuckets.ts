import { getAccountColorRgb, storedAccountColorRgb } from "./accountDrawnColors.js";
import { averageRgbTriplets } from "./chartColorRgb.js";
import { db } from "./db.js";
import { pageChartPlan } from "./groupChartBuckets.js";
import { getNavChartGroupNodeBySlug } from "./navTree.js";
import type { ProportionalSeriesLineMeta } from "./proportionalSeries.js";

/** One debt bucket of a liabilities page (the mortgage group, the credit cards) and its accounts. */
export type CoverageDebtBucket = { meta: ProportionalSeriesLineMeta; accountIds: number[] };

/**
 * The debt buckets a liabilities page stacks under its total owed: the page's own chart buckets
 * (`pageChartPlan`, the plan its grouped valuation lines follow), each with the liability
 * accounts it holds, in page order; a bucket holding none is left out. An account no bucket holds
 * is an entry of its own after them (as the grouped chart block keeps it a line), so the stack
 * always adds up to the total. Throws on a page with no liabilities plan.
 */
export function coverageDebtBuckets(groupSlug: string, liabilityAccountIds: readonly number[]): CoverageDebtBucket[] {
  const navNode = getNavChartGroupNodeBySlug(groupSlug);
  const chartPlan = navNode ? pageChartPlan(navNode) : null;
  if (chartPlan?.kind !== "liabilities") {
    throw new Error(`coverage debt buckets: ${groupSlug} has no liabilities chart plan`);
  }
  const { plan } = chartPlan;
  const idsByKey = new Map<string, number[]>();
  const loose: number[] = [];
  for (const id of liabilityAccountIds) {
    const key = plan.idToBucket(id);
    if (key == null) loose.push(id);
    else idsByKey.set(key, [...(idsByKey.get(key) ?? []), id]);
  }
  const looseBuckets = loose.map((id): CoverageDebtBucket => {
    const account = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string } | undefined;
    if (!account) throw new Error(`coverage debt buckets: account ${id} not found`);
    return { meta: { dataKey: `debt:account:${id}`, name: account.name, color_rgb: getAccountColorRgb(id), account_id: id }, accountIds: [id] };
  });
  const buckets = plan.orderedKeys.flatMap((key) => {
    const accountIds = idsByKey.get(key);
    if (!accountIds) return [];
    const m = plan.meta[key]!;
    const color_rgb = m.color_rgb ?? averageRgbTriplets(accountIds.map((id) => storedAccountColorRgb(id))) ?? null;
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
  return [...buckets, ...looseBuckets];
}
