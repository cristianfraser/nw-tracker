import { groupHasPropertyOverlay, groupSubtreeHoldsNettingNode } from "./navTreeModel.js";
import { accountIsDebt } from "./accountProfile.js";
import { cacheKeyAccountDailySeriesResponse, cacheKeyGroupDailySeriesResponse } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { cardDebtGapsField, cardsCountedInGroup } from "./cards/cardDebtGaps.js";
import { ccDailyHistorialBlockForCard, ccDailyHistorialBlockForGroup } from "./ccDailyHistorialBlock.js";
import { dailyPerfLevelsForAccount, dailyPerfLevelsForGroup } from "./dailyPerfLevels.js";
import {
  dailyReferenceLinesForChartHost,
  deptoPropertyChartOverlayDailyLines,
  propertyAccountIdsOfGroup,
} from "./dailyReferenceLines.js";
import { groupDailySeriesAccounts, type BucketDailySeries, type DailySeriesAccountLine } from "./dailySeries.js";
import { nodeValueSeriesFromSums } from "./nodeValue.js";
import {
  type ChartBucketPlan,
  pageChartPlan,
} from "./groupChartBuckets.js";
import { resolveAccountDailySeries, resolveGroupDailySeries } from "./groupDailySeries.js";
import { accountDailyPctPoints, groupDailyPctPoints, type DailyPctPoint } from "./dailyPctSeries.js";
import { isLiabilityOnlyScope, withDailyYtdPct } from "./periodPctDailyChain.js";
import { listAccountsForGroupTab } from "./valuationTimeseries.js";
import { HeavyWork, timeHeavy } from "./heavyWork.js";
import { getNavChartGroupNodeBySlug } from "./navTree.js";
import { chartHostSlugForValuationGroup, listReferenceGroupsForChartHost } from "./portfolioGroupReference.js";
import { buildProportionalFromValueArrays } from "./proportionalSeries.js";
import { coverageDebtBuckets } from "./coverageDebtBuckets.js";
import { buildCoverageAmounts, buildReferenceCoverage, referenceCoverageGaps, sumAlignedValues } from "./referenceCoverage.js";
import type { TsUnit } from "./valuationTimeseries.js";

/**
 * `GET /api/daily-series?portfolio_group=` for one group: the bucket series with its chart lines,
 * the reference overlays, composition shares, coverage, bucket lines, the card historial block
 * and (on request) the P/L levels; null for a group without accounts. Cached under the daily
 * namespace (its invalidations, a live tick only where it read a moved price, API writes); built
 * afresh inside a transaction.
 */
export function groupDailySeriesResponse(portfolioGroup: string, unit: TsUnit, days: number, wantPerfLevels: boolean) {
  const build = () => buildGroupDailySeriesResponse(portfolioGroup, unit, days, wantPerfLevels);
  return getAggregationCached(
    cacheKeyGroupDailySeriesResponse(`${portfolioGroup}|${unit}|${days}|${wantPerfLevels ? "perf" : "plain"}`),
    build
  );
}

function buildGroupDailySeriesResponse(portfolioGroup: string, unit: TsUnit, days: number, wantPerfLevels: boolean) {
  const series = timeHeavy(`${HeavyWork.dailyGroupSeries} ${portfolioGroup} ${unit} ${days}`, () =>
    resolveGroupDailySeries(portfolioGroup, unit, days)
  );
  if (!series) return null;
  // Bucket lines when the page has bucket nodes — same plans (synthetic ids/names) as
  // the monthly grouped blocks, so the client reuses those blocks' series metadata.
  // Pasivos pages use the liabilities plan (mortgage and card buckets, single-mode); nav
  // pages additionally get the "Sin agrupar" plan (one nav level deeper) when it differs,
  // so hub pages (e.g. Inversiones) show second-level buckets with Agrupado off instead
  // of the raw per-leaf lines.
  const navNode = getNavChartGroupNodeBySlug(portfolioGroup);
  const chartPlan = navNode ? pageChartPlan(navNode) : null;
  const plan = chartPlan?.kind === "liabilities" ? chartPlan.plan : chartPlan?.grouped ?? null;
  const ungroupedCandidate = chartPlan?.kind === "nav" ? chartPlan.ungrouped : null;
  // Leaf pages resolve both modes to the same buckets — skip the redundant twin payload
  // (the client reuses `grouped_accounts` for the ungrouped view; same plan, same ids).
  const ungroupedPlan: ChartBucketPlan | null =
    ungroupedCandidate &&
    ungroupedCandidate.orderedKeys.join("|") !== (plan?.orderedKeys.join("|") ?? "")
      ? ungroupedCandidate
      : null;
  // Chart-host overlays («Disponible» on Pasivos, «Tarjeta de crédito» on Efectivo): the
  // monthly block carries them in `lines`, so the daily view needs the same values on the
  // same grid. Values only — the client pairs them with that block's line metadata.
  const chartHost = chartHostSlugForValuationGroup(portfolioGroup);
  const referenceLines = chartHost
    ? timeHeavy(`${HeavyWork.dailyReferenceLines} ${chartHost} ${unit} ${days}`, () =>
        dailyReferenceLinesForChartHost(
          chartHost,
          unit,
          days,
          series.points.map((p) => p.as_of_date)
        )
      )
    : null;
  // Composition shares (composition chart, day grain): per-account and, when the
  // page has bucket nodes, per grouped bucket line. Names/ids come from the same line
  // metadata the valuation chart uses; the client colors by account_id.
  const dailyDates = series.points.map((p) => p.as_of_date);
  const shareLines = (
    lines: { account_id: number; name: string | null; values: (number | null)[] }[] | undefined
  ) =>
    (lines ?? [])
      .filter((l) => Number.isFinite(l.account_id))
      .map((l) => ({
        dataKey: String(l.account_id),
        name: l.name ?? String(l.account_id),
        account_id: l.account_id,
        values: l.values,
      }));
  // A bucket's share line carries its plan label (the «Others (n)» band's key, count and members).
  const bucketShareLines = (lines: DailySeriesAccountLine[], bucketPlan: ChartBucketPlan | null) => {
    const metaById = new Map(
      bucketPlan ? bucketPlan.orderedKeys.map((k) => [bucketPlan.meta[k]!.accountId, bucketPlan.meta[k]!]) : []
    );
    return shareLines(lines).map((l) => {
      const m = metaById.get(l.account_id);
      if (!m) return l;
      return {
        ...l,
        ...(m.name_i18n_key ? { name_i18n_key: m.name_i18n_key } : {}),
        ...(m.name_i18n_params ? { name_i18n_params: m.name_i18n_params } : {}),
        ...(m.color_rgb ? { color_rgb: m.color_rgb } : {}),
        ...(m.member_names ? { member_names: m.member_names } : {}),
      };
    });
  };
  const proportional = series.accounts?.length
    ? buildProportionalFromValueArrays(dailyDates, shareLines(series.accounts))
    : undefined;
  // `deposit_cums_raw` is builder-internal (feeds the grouped-bucket aportes below) —
  // never serialized.
  // The payload's closings are net of the linked cards where the group's total is; everything
  // built from `series` below (bucket lines, P/L levels, the card block) reads the members' own.
  const { deposit_cums_raw: _rawDeps, ...seriesPayload } = withLinkedCardsNetted(portfolioGroup, unit, series);
  // Liabilities coverage by the same overlays (Pasivos), the daily twin of the monthly
  // `reference_coverage` block: the total owed (mortgage + cards) on each day.
  const liabilityLines = (series.accounts ?? []).filter(
    (l) => l.account_id > 0 && accountIsDebt(l.account_id)
  );
  const coverageReferences =
    chartHost && referenceLines?.length && liabilityLines.length
      ? listReferenceGroupsForChartHost(chartHost).flatMap((d) => {
          const line = referenceLines.find((r) => r.dataKey === d.dataKey);
          return line
            ? [
                {
                  dataKey: d.dataKey,
                  name: d.label,
                  ...(d.label_i18n_key ? { name_i18n_key: d.label_i18n_key } : {}),
                  ...(d.color_rgb ? { color_rgb: d.color_rgb } : {}),
                  values: line.values,
                },
              ]
            : [];
        })
      : null;
  const owed = sumAlignedValues(
    liabilityLines.map((l) => l.values),
    dailyDates.length
  );
  const referenceCoverage = coverageReferences ? buildReferenceCoverage(dailyDates, owed, coverageReferences) : null;
  // Its amount view: the same lines as money, the total owed and the page's debt buckets.
  const referenceCoverageAmounts =
    referenceCoverage && coverageReferences
      ? buildCoverageAmounts(
          dailyDates,
          owed,
          coverageDebtBuckets(
            portfolioGroup,
            liabilityLines.map((l) => l.account_id)
          ).map((b) => ({
            ...b.meta,
            values: sumAlignedValues(
              liabilityLines.filter((l) => b.accountIds.includes(l.account_id)).map((l) => l.values),
              dailyDates.length
            ),
          })),
          coverageReferences
        )
      : null;
  const withRefs = {
    ...(referenceLines?.length ? { ...seriesPayload, reference_lines: referenceLines } : seriesPayload),
    ...(proportional ? { proportional } : {}),
    ...(referenceCoverage ? { reference_coverage: referenceCoverage } : {}),
    ...(referenceCoverageAmounts ? { reference_coverage_amounts: referenceCoverageAmounts } : {}),
    ...(referenceCoverage ? referenceCoverageGaps(liabilityLines.map((l) => l.account_id)) : {}),
  };
  const bucketLines = (bucketPlan: ChartBucketPlan | null) => {
    if (!bucketPlan) return null;
    const lines = groupDailySeriesAccounts(series, bucketPlan);
    return lines?.length ? lines : null;
  };
  const grouped = bucketLines(plan);
  const ungrouped = bucketLines(ungroupedPlan);
  // Real-estate chart: the monthly block appends synthetic «hipoteca»/«valor» lines —
  // emit their daily twins so the M↔D toggle keeps them. Appended AFTER the proportional
  // shares and bucket plans are built: reference overlays are not holdings, so they must
  // not enter composition shares or bucket sums (the monthly path excludes them the same
  // way, via the `valueSeriesType === "data"` filter).
  const groupOverlays =
    groupHasPropertyOverlay(portfolioGroup) && withRefs.accounts?.length
      ? deptoPropertyChartOverlayDailyLines(propertyAccountIdsOfGroup(portfolioGroup), dailyDates, unit)
      : [];
  // Pasivos root / credit-card group pages: the day-period CC historial lines
  // (owed, plan debt, plan tail) summed over the masters the merged monthly ledger sums, plus
  // each card's facturación bars on its close dates, in the series' unit
  // (`ccDailyHistorialBlock.ts`).
  const ccDaily = ccDailyHistorialBlockForGroup(portfolioGroup, series);
  const groupMembers = listAccountsForGroupTab(portfolioGroup).filter((r) => r.account_id > 0);
  return {
    ...withRefs,
    ...cardDebtGapsField(cardsCountedInGroup(portfolioGroup, groupMembers.map((r) => r.account_id))),
    points: withYtdPctUnlessLiabilities(
      withRefs.points,
      isLiabilityOnlyScope(groupMembers.map((r) => r.account_id), accountIsDebt),
      days === 0 ? series.points : () => groupDailyPctPoints(portfolioGroup, unit) ?? []
    ),
    ...(wantPerfLevels ? { perf_levels: dailyPerfLevelsForGroup(portfolioGroup, unit, series) } : {}),
    ...(groupOverlays.length ? { accounts: [...withRefs.accounts!, ...groupOverlays] } : {}),
    ...(ccDaily ?? {}),
    ...(grouped
      ? {
          grouped_accounts: grouped,
          grouped_proportional: buildProportionalFromValueArrays(dailyDates, bucketShareLines(grouped, plan)),
        }
      : {}),
    ...(ungrouped
      ? {
          ungrouped_accounts: ungrouped,
        }
      : {}),
  };
}

/**
 * The series with each day's closing net of the linked cards, for a group whose total is (cash
 * savings, Efectivo, net worth): the daily twin of the month rows' closing
 * (`netLinkedCreditCardFromCashConsolidated`). As there, the cards are an offset on the closing
 * only — flow, P/L and % stay the members' own, and so do the account lines. Only this response
 * is netted: the shared series behind it (% chains, reference overlays) keeps the members' sum.
 */
function withLinkedCardsNetted(portfolioGroup: string, unit: TsUnit, series: BucketDailySeries): BucketDailySeries {
  if (!groupSubtreeHoldsNettingNode(portfolioGroup)) return series;
  const dates = [series.baseline.as_of_date, ...series.points.map((p) => p.as_of_date)];
  const sums = [series.baseline.value, ...series.points.map((p) => p.value)];
  const netted = nodeValueSeriesFromSums(sums, dates, unit, { netsLinkedCards: true });
  return {
    ...series,
    baseline: { ...series.baseline, value: netted[0]! },
    points: series.points.map((p, i) => {
      const value = netted[i + 1]!;
      const prev = netted[i]!;
      return { ...p, value, delta: value != null && prev != null ? value - prev : null };
    }),
  };
}

export type AccountDailySeriesRow = {
  account_id: number;
  name: string;
  bucket_slug: string;
  import_key: string | null;
};

/**
 * `GET /api/daily-series?account_id=` for one account: its bucket series with its chart line, the
 * property's «hipoteca»/«valor» overlays, a card's historial block (CLP only) and (on request) the
 * P/L levels. Cached beside the group responses (same invalidations; the account's name is in
 * the payload, so API writes drop it too); built afresh inside a transaction.
 */
export function accountDailySeriesResponse(
  row: AccountDailySeriesRow,
  unit: TsUnit,
  days: number,
  wantPerfLevels: boolean
) {
  const build = () => buildAccountDailySeriesResponse(row, unit, days, wantPerfLevels);
  return getAggregationCached(
    cacheKeyAccountDailySeriesResponse(`${row.account_id}|${row.bucket_slug}|${unit}|${days}|${wantPerfLevels ? "perf" : "plain"}`),
    build
  );
}

function buildAccountDailySeriesResponse(
  row: AccountDailySeriesRow,
  unit: TsUnit,
  days: number,
  wantPerfLevels: boolean
) {
  const accountId = row.account_id;
  // Excluded-from-totals accounts still get their own daily series on their page.
  const series = resolveAccountDailySeries(row, unit, days);
  const { deposit_cums_raw: _rawDepsAcct, ...accountSeriesRaw } = series;
  const accountSeriesBase = {
    ...accountSeriesRaw,
    points: withYtdPctUnlessLiabilities(
      accountSeriesRaw.points,
      accountIsDebt(accountId),
      days === 0 ? series.points : () => accountDailyPctPoints(row, unit)
    ),
  };
  const accountSeriesPayload = wantPerfLevels
    ? {
        ...accountSeriesBase,
        perf_levels: dailyPerfLevelsForAccount(accountId, row.bucket_slug, unit, series),
      }
    : accountSeriesBase;
  // Property account page: the monthly block carries synthetic «hipoteca»/«valor» reference
  // lines beside the property line — emit their daily twins (matched by account id in the
  // client's metadata borrow) or the overlays vanish in day mode.
  if (accountBucketKindSlug(row.bucket_slug) === "property" && accountSeriesPayload.accounts?.length) {
    const overlays = deptoPropertyChartOverlayDailyLines(
      [accountId],
      series.points.map((p) => p.as_of_date),
      unit
    );
    if (overlays.length) {
      accountSeriesPayload.accounts = [...accountSeriesPayload.accounts, ...overlays];
    }
  }
  // CC masters: attach the day-period historial series — owed, plan debt («deuda en cuotas»),
  // the future plan tail (today+1 .. plan end) and the facturación bars on their close dates —
  // so the account page's daily historial has both lines and the bars and covers the same
  // window as its monthly/yearly forms. In the card's billing frame whatever the series' unit
  // (`ccDailyHistorialBlock`: a native surface, read from the card's series in its frame).
  if (accountBucketKindSlug(row.bucket_slug) === "credit_card") {
    const ccDaily = ccDailyHistorialBlockForCard(accountId, series, (frame) => resolveAccountDailySeries(row, frame, days));
    if (ccDaily) return { ...accountSeriesPayload, ...ccDaily };
  }
  return accountSeriesPayload;
}

/**
 * The detalle's daily points with each day's YTD % (`withDailyYtdPct`), from the scope's
 * full-history daily returns: the series itself when it is the full history (`days` 0), else the
 * cached return-only series of the same scope (`dailyPctSeries.ts`). A scope of liabilities only
 * keeps the one-step rule and gets none.
 */
function withYtdPctUnlessLiabilities<T extends { as_of_date: string }>(
  points: readonly T[],
  liabilitiesOnly: boolean,
  fullPoints: readonly DailyPctPoint[] | (() => readonly DailyPctPoint[])
): (T & { ytd_pct?: number | null })[] {
  if (liabilitiesOnly) return [...points];
  return withDailyYtdPct(points, typeof fullPoints === "function" ? fullPoints() : fullPoints);
}
