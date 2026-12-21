import { cachedAccountDetailBundle } from "./accountDetailBundle.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { whenNoApiRequestsInFlight } from "./apiRequestsInFlight.js";
import { creditCardGroupLedgerResponse, resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { buildDashboardNavContext } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { groupDailySeriesResponse } from "./groupDailySeriesResponse.js";
import {
  groupConsolidatedTablesResponse,
  groupMonthlyPlSeriesResponse,
  groupValuationTsResponse,
} from "./groupPagePayloads.js";
import { getLiabilitiesNavRootNode, getNetWorthNavGroupNode, type NavTreeNodeDto } from "./navTree.js";
import { cachedSidebarNavPayload } from "./sidebarNavChartBuckets.js";
import { usageDb } from "./usageDb.js";
import { chartReferenceSourceSlugs, warmReferenceSourceTotals, type TsUnit } from "./valuationTimeseries.js";
import { warmedDisplayUnits } from "./displayUnits.js";

/**
 * Warm the pages actually opened (the usage log, `usageLog.ts`), most visited first, after the
 * home bundle: each visited group page's cached responses (valuation, tables, monthly P/L, card
 * ledger) and its daily series at the Rango and unit it was asked for, each visited account page's
 * bundle, and the sidebar and nav context every non-home page loads. Each payload waits until no API
 * request is in flight (`apiRequestsInFlight.ts`), so a page being opened is built by its own
 * requests and the warm then finds it cached; a payload already cached costs a lookup.
 */

/** How far back the ranking looks, and how many pages of each kind it warms. */
export const VISITED_WARM_WINDOW_DAYS = 30;
export const VISITED_WARM_MAX_GROUPS = 8;
export const VISITED_WARM_MAX_ACCOUNTS = 5;
/** Daily-series variants warmed per group (Rango × unit × P/L levels), most requested first. */
export const VISITED_WARM_DAILY_PER_GROUP = 2;

export type DailyVariant = { days: number; unit: TsUnit; perfLevels: boolean };

export type VisitedWarmPlan = {
  groups: { slug: string; units: TsUnit[]; daily: DailyVariant[] }[];
  /**
   * Each visited account page in the units account pages were opened in, most requested first. The
   * endpoint log keys on the route pattern, not the account id, so the units are the account
   * bundles' across every account (`/api/accounts/:id/detail-bundle`'s `unit`).
   */
  accounts: { id: number; units: TsUnit[]; granularity: "monthly" | "daily" }[];
  /** Each group page's own nav-context (its strip), in the units the page was opened in. */
  navContexts: { root: string; unit: TsUnit }[];
};

type PageViewCount = { path: string; n: number };
type EndpointCount = { route: string; params: string; n: number };

function paramsOf(params: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of params.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    out.set(i < 0 ? part : part.slice(0, i), i < 0 ? "" : part.slice(i + 1));
  }
  return out;
}

/**
 * The unit a logged request asked for (`unit`, else CLP);
 * null for a unit the warmers do not build (the surface refuses it).
 */
function unitOf(p: Map<string, string>): TsUnit | null {
  const raw = p.get("unit");
  const unit = raw ? raw.toLowerCase() : "clp";
  return (warmedDisplayUnits() as readonly string[]).includes(unit) ? unit : null;
}

/**
 * The pages to warm, from page views (path → group by its nav route, `/account/<id>`) and the
 * endpoint log (which group, Rango and unit each daily series was asked for; the unit of each
 * group's valuation series). Pure: the counts come in, the plan goes out.
 */
export function planVisitedWarm(
  pageViews: readonly PageViewCount[],
  endpoints: readonly EndpointCount[],
  groupSlugByRoute: ReadonlyMap<string, string>
): VisitedWarmPlan {
  const groupScore = new Map<string, number>();
  const units = new Map<string, Map<TsUnit, number>>();
  const daily = new Map<string, Map<string, { v: DailyVariant; n: number }>>();
  const accountScore = new Map<number, number>();
  const addScore = (slug: string, n: number) => groupScore.set(slug, (groupScore.get(slug) ?? 0) + n);

  for (const { path, n } of pageViews) {
    const account = /^\/account\/(\d+)$/.exec(path);
    if (account) {
      const id = Number(account[1]);
      accountScore.set(id, (accountScore.get(id) ?? 0) + n);
      continue;
    }
    const slug = groupSlugByRoute.get(path);
    if (slug != null && slug !== "dashboard") addScore(slug, n);
  }
  let granularityDaily = 0;
  let granularityMonthly = 0;
  const accountUnits = new Map<TsUnit, number>();
  for (const { route, params, n } of endpoints) {
    const p = paramsOf(params);
    if (route === "/api/accounts/:id/detail-bundle") {
      if (p.get("granularity") === "daily") granularityDaily += n;
      else granularityMonthly += n;
      const unit = unitOf(p);
      if (unit != null) accountUnits.set(unit, (accountUnits.get(unit) ?? 0) + n);
      continue;
    }
    const slug = p.get("portfolio_group");
    if (!slug) continue;
    if (route === "/api/dashboard/valuation-timeseries") {
      const unit = unitOf(p);
      if (unit == null) continue;
      const byUnit = units.get(slug) ?? new Map<TsUnit, number>();
      byUnit.set(unit, (byUnit.get(unit) ?? 0) + n);
      units.set(slug, byUnit);
    } else if (route === "/api/daily-series") {
      const days = Number(p.get("days") ?? "");
      if (!Number.isInteger(days) || days < 0) continue;
      const unit = unitOf(p);
      if (unit == null) continue;
      const v: DailyVariant = { days, unit, perfLevels: p.get("perf_levels") === "1" || p.get("perf_levels") === "true" };
      const key = `${v.days}|${v.unit}|${v.perfLevels}`;
      const bySlug = daily.get(slug) ?? new Map();
      const prev = bySlug.get(key);
      bySlug.set(key, { v, n: (prev?.n ?? 0) + n });
      daily.set(slug, bySlug);
    }
  }
  // A group asked for by its endpoints but never seen as a page (an older client) still counts.
  for (const [slug, byUnit] of units) {
    if (!groupScore.has(slug)) addScore(slug, [...byUnit.values()].reduce((a, b) => a + b, 0));
  }

  const byScore = <K>(m: Map<K, number>) =>
    [...m.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const groups = byScore(groupScore)
    .slice(0, VISITED_WARM_MAX_GROUPS)
    .map(([slug]) => {
      const byUnit = units.get(slug);
      const groupUnits = byUnit ? byScore(byUnit).map(([u]) => u) : (["clp"] as TsUnit[]);
      const variants = [...(daily.get(slug)?.values() ?? [])]
        .sort((a, b) => b.n - a.n)
        .slice(0, VISITED_WARM_DAILY_PER_GROUP)
        .map((x) => x.v);
      return { slug, units: groupUnits.length ? groupUnits : (["clp"] as TsUnit[]), daily: variants };
    });
  const granularity = granularityDaily > granularityMonthly ? "daily" : "monthly";
  const rankedAccountUnits = byScore(accountUnits).map(([u]) => u);
  const accountUnitList = rankedAccountUnits.length ? rankedAccountUnits : (["clp"] as TsUnit[]);
  const accounts = byScore(accountScore)
    .slice(0, VISITED_WARM_MAX_ACCOUNTS)
    .map(([id]) => ({ id, units: accountUnitList, granularity: granularity as "monthly" | "daily" }));
  const navContexts = groups.flatMap((g) => g.units.map((unit) => ({ root: g.slug, unit })));
  return { groups, accounts, navContexts };
}

/**
 * The group pages the nav strip serves, by route: every group node of the Pasivos and net-worth
 * trees (the trees `navContextScope` searches), the home page left out (it is the page bundle's).
 */
function navStripGroupSlugByRoute(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (n: NavTreeNodeDto) => {
    if (n.account_id == null && n.expense_account_id == null && n.route_path !== "/") out.set(n.route_path, n.slug);
    for (const c of n.children ?? []) walk(c);
  };
  for (const root of [getLiabilitiesNavRootNode(), getNetWorthNavGroupNode()]) if (root) walk(root);
  return out;
}

export function visitedWarmPlanFromUsageLog(now = new Date()): VisitedWarmPlan {
  const since = new Date(now.getTime() - VISITED_WARM_WINDOW_DAYS * 86_400_000).toISOString();
  const usage = usageDb();
  const pageViews = usage
    .prepare(`SELECT path, COUNT(*) AS n FROM usage_page_views WHERE viewed_at >= ? GROUP BY path`)
    .all(since) as PageViewCount[];
  const endpoints = usage
    .prepare(
      `SELECT route, params, SUM(count) AS n FROM usage_endpoint_hourly
       WHERE hour_start >= ? AND method = 'GET'
         AND route IN ('/api/daily-series', '/api/dashboard/valuation-timeseries', '/api/accounts/:id/detail-bundle')
       GROUP BY route, params`
    )
    .all(since) as EndpointCount[];
  const groupSlugByRoute = navStripGroupSlugByRoute();
  const navSlugs = new Set(groupSlugByRoute.values());
  const knownAccounts = new Set((db.prepare(`SELECT id FROM accounts`).all() as { id: number }[]).map((r) => r.id));
  const plan = planVisitedWarm(pageViews, endpoints, groupSlugByRoute);
  return {
    ...plan,
    // Only the group pages the nav strip serves: a flows page's route, or a slug the log kept from
    // an older nav tree, names a page the warm cannot build (the nav context throws on it).
    groups: plan.groups.filter((g) => navSlugs.has(g.slug)),
    navContexts: plan.navContexts.filter((c) => navSlugs.has(c.root)),
    accounts: plan.accounts.filter((a) => knownAccounts.has(a.id)),
  };
}

/** Runs one payload of the warm once no request is in flight; `label` names it for the warm's timings. */
export type VisitedWarmPiece = { piece<T>(label: string, fn: () => T): Promise<Awaited<T>> };

const untimedPiece: VisitedWarmPiece = {
  async piece<T>(_label: string, fn: () => T): Promise<Awaited<T>> {
    await whenNoApiRequestsInFlight();
    return await fn();
  },
};

/** Build the plan's payloads, each once no request is in flight; returns how many pages it warmed. */
export async function warmVisitedPages(
  plan: VisitedWarmPlan = visitedWarmPlanFromUsageLog(),
  run: VisitedWarmPiece = untimedPiece
): Promise<number> {
  let pages = 0;
  if (plan.groups.length > 0 || plan.accounts.length > 0) {
    await run.piece("sidebar", () => cachedSidebarNavPayload());
  }
  for (const { root, unit } of plan.navContexts) {
    await run.piece(`visited:nav_context:${root}:${unit}`, () => buildDashboardNavContext(unit, root));
  }
  for (const g of plan.groups) {
    for (const unit of g.units) {
      // The groups the page's chart overlays as reference lines (Pasivos: «Disponible»), each its
      // own piece: built inside the page's valuation they were most of its hold.
      for (const source of chartReferenceSourceSlugs(g.slug)) {
        await run.piece(`visited:ref_source:${source}:${unit}`, () => warmReferenceSourceTotals(source, unit));
      }
      await run.piece(`visited:valuation:${g.slug}:${unit}`, () => groupValuationTsResponse(g.slug, unit));
      await run.piece(`visited:tables:${g.slug}:${unit}`, () => groupConsolidatedTablesResponse(g.slug, unit));
      await run.piece(`visited:monthly_pl:${g.slug}:${unit}`, () => groupMonthlyPlSeriesResponse(g.slug, unit));
    }
    const cardIds = resolveCcMasterAccountIds(g.slug);
    if (cardIds.length > 0) {
      // Each card's own ledger first, card by card (the group ledger merges them; the card pages read them too).
      for (const id of cardIds) await run.piece(`visited:card_ledger:${id}`, () => creditCardInstallmentsResponse(id));
      for (const unit of g.units) {
        await run.piece(`visited:cc_ledger:${g.slug}:${unit}`, () => creditCardGroupLedgerResponse(g.slug, unit));
      }
    }
    for (const v of g.daily) {
      await run.piece(`visited:daily:${g.slug}:${v.unit}:${v.days}`, () =>
        groupDailySeriesResponse(g.slug, v.unit, v.days, v.perfLevels)
      );
    }
    pages += 1;
  }
  for (const a of plan.accounts) {
    for (const unit of a.units) {
      await run.piece(`visited:account:${a.id}:${unit}`, () => cachedAccountDetailBundle(a.id, unit, a.granularity));
    }
    pages += 1;
  }
  return pages;
}
