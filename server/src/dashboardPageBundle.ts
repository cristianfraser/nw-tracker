import { buildInversionesPerfMonthly } from "./inversionesPerfSeries.js";
import { cacheKeyDashboardBundlePart, cacheKeyDashboardPageBundle } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { attachColorsToValuationPayload } from "./chartColorRgb.js";
import { buildDashboardPagePayload } from "./dashboardPagePayload.js";
import { withPortfolioGroupIndex } from "./portfolioGroupTree.js";
import { getDashboardValuationTimeseries, type TsUnit } from "./valuationTimeseries.js";
import { attachNetWorthAth } from "./netWorthAllTimeHigh.js";
import { buildFxCoverage } from "./fxCoverage.js";
import {
  clearFxConversionWarnings,
  recordFxConversionWarning,
  takeFxConversionWarnings,
  type FxConversionWarning,
} from "./fxConversionWarnings.js";
import { timeHeavy, timeHeavyAsync, HeavyWork } from "./heavyWork.js";
import { buildUpcomingPayments } from "./upcomingPayments.js";
import { withUpcomingIncoming } from "./calendar/upcomingIncoming.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { buildLatestMovementsWithOrder, LATEST_MOVEMENTS_MAX_LIMIT } from "./latestMovements.js";
import { recordLatestMovementOrder } from "./latestMovementOrderLog.js";



export type DashboardPageBundle = Awaited<ReturnType<typeof buildDashboardPageBundleInner>>;

/**
 * One server-side build for the home dashboard (replaces 5 parallel HTTP calls from the client).
 * Served from the aggregation cache (`dashboard.page_bundle|<unit>`): the warmer repopulates
 * both units after every invalidation, so interactive requests normally return the prebuilt
 * object. The cached value is the in-flight promise — concurrent cold requests share one
 * build; a rejected build evicts itself so the next request retries instead of replaying the
 * cached error (`cacheRegistry.ts`).
 * @heavy Cold build runs account rows, full valuation TS, group perf charts, and flows deposits.
 */
export function buildDashboardPageBundle(unit: TsUnit): Promise<DashboardPageBundle> {
  return getAggregationCached(cacheKeyDashboardPageBundle(unit), () => buildDashboardPageBundleInner(unit));
}

/** Let queued I/O (a request, a health check) run before the next heavy piece. */
const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * The pieces run one after another with a macrotask between them: each is synchronous work on
 * the one thread, and chained as microtasks they would hold the event loop for the whole
 * bundle (a cold build takes many seconds — long enough for a host's health check to fail).
 *
 * Each piece reads its own portfolio tree index (`withPortfolioGroupIndex`): one held across a
 * macrotask would serve a tree a write in the gap changed to the later pieces, and the entries
 * they cache on the way would outlive that write. The bundle itself is a cached promise from the
 * start, so a drop in a gap takes it whole.
 */
async function buildDashboardPageBundleInner(unit: TsUnit) {
  clearFxConversionWarnings();
  const dash = await timeHeavyAsync(HeavyWork.dashboardPayload, () => buildDashboardPagePayload(unit));
  await nextMacrotask();
  const tsRaw = withPortfolioGroupIndex(() =>
    timeHeavy(HeavyWork.dashboardValuationTimeseries, () =>
      attachNetWorthAth(attachColorsToValuationPayload(getDashboardValuationTimeseries(unit)), unit)
    )
  );
  await nextMacrotask();
  // The class P/L combo, from the inversiones consolidation.
  const inversionesPerf = withPortfolioGroupIndex(() =>
    timeHeavy(HeavyWork.groupMonthlyPerformance, () => buildInversionesPerfMonthly(unit))
  );
  await nextMacrotask();
  const today = chileCalendarTodayYmd();
  // Read inside the incoming part's build too, so that entry links this one's inputs and drops
  // with it.
  const cachedUpcoming = () =>
    cachedWithFxWarnings(cacheKeyDashboardBundlePart("upcoming", unit, today), () => buildUpcomingPayments(today, unit));
  withPortfolioGroupIndex(() => cachedUpcoming());
  await nextMacrotask();
  // Every rate pair a conversion into the unit walks (`rates.ts`), from each held currency. Read
  // before the money coming in is added: that reads the flows overview (the expected salary), a
  // cached payload whose conversions would otherwise reach this bundle's warnings only when it is
  // built fresh.
  const fxCoverage = withPortfolioGroupIndex(() => ({
    ...getAggregationCached(cacheKeyDashboardBundlePart("fx_coverage", unit, today), () => buildFxCoverage(unit)),
    conversion_warnings: takeFxConversionWarnings(),
  }));
  await nextMacrotask();
  const upcomingWithIncoming = withPortfolioGroupIndex(() =>
    cachedWithFxWarnings(cacheKeyDashboardBundlePart("upcoming", unit, `${today}|incoming`), () =>
      withUpcomingIncoming(cachedUpcoming(), today, unit)
    )
  );
  await nextMacrotask();
  // «Últimos movimientos», the whole window the tile scrolls through: in this bundle, so the
  // list, «Upcoming» and the strip always show one state of the data (a payment, the bill it
  // settles and the balance it moves change on the page together). Its own entry: it reads no
  // live price, so a price tick that rebuilds the bundle serves it as it is.
  const latestMovements = withPortfolioGroupIndex(() =>
    getAggregationCached(cacheKeyDashboardBundlePart("latest_movements", unit, today), () => {
      const { response, keyed } = buildLatestMovementsWithOrder(LATEST_MOVEMENTS_MAX_LIMIT, unit);
      recordLatestMovementOrder("request", keyed);
      return response;
    })
  );
  return {
    dash,
    ts: tsRaw,
    fx_coverage: fxCoverage,
    inversionesPerf,
    upcoming_payments: upcomingWithIncoming,
    latest_movements: latestMovements,
  };
}

/**
 * A cached bundle piece that keeps the fx conversion warnings its build raised: a read replays
 * them into this bundle's warnings, as a fresh build would have raised them.
 */
function cachedWithFxWarnings<T>(key: string, build: () => T): T {
  const entry = getAggregationCached(key, () => {
    const before = new Set(takeFxConversionWarnings().map(warningKey));
    const value = build();
    const raised = takeFxConversionWarnings().filter((w) => !before.has(warningKey(w)));
    return { value, raised };
  });
  for (const w of entry.raised) recordFxConversionWarning(w);
  return entry.value;
}

function warningKey(w: FxConversionWarning): string {
  return `${w.code}|${w.date}|${w.context ?? ""}`;
}
