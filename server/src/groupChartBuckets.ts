import { DEFAULT_NEUTRAL_RGB } from "nw-tracker-contracts/defaultPalette";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { orderingCloseYmd } from "./periodAnchorDates.js";
import { portfolioStartYmd } from "./portfolioStart.js";
export type { ChartBucketLineMetaDto, NavNodeChartBucketsDto } from "./navTreeTypes.js";
import type { ChartBucketLineMetaDto, NavNodeChartBucketsDto, NavTreeNodeDto } from "./navTreeTypes.js";
import { isNwBucketSlug } from "./navTreeModel.js";

/**
 * Server-side chart bucketing for portfolio-group / Pasivos pages — the single source of the
 * "Agrupado" bucket lines (previously re-derived on the client from already-clipped series, which
 * corrupted the grouped totals). Bucket nodes are selected from the same {@link NavTreeNodeDto}
 * tree the sidebar uses; the aggregation itself runs on the **unclipped** valuation block and the
 * display clip is applied afterwards (see valuationTimeseries.ts).
 */
export type ChartBucketMeta = {
  key: string;
  /** Synthetic negative account id for the bucket line (nav: -720-i, liab: -810-i). */
  accountId: number;
  dataKey: string;
  depKey: string;
  barDataKey: string;
  name: string;
  /** i18n key resolved by the client at render (nav node `label_i18n_key`); `null` → use `name`. */
  name_i18n_key: string | null;
  /** Params of `name_i18n_key` (the «Others (n)» band's `count`). */
  name_i18n_params?: Record<string, string>;
  color_rgb: string | null;
  /** The «Others» band only: the folded bands' names, heaviest first (the tooltip lists them). */
  member_names?: string[];
};

export type ChartBucketPlan = {
  orderedKeys: string[];
  meta: Record<string, ChartBucketMeta>;
  /** Map a timeseries/perf account id to its bucket key (`null` = keep as its own line/bar). */
  idToBucket: (accountId: number) => string | null;
};

export function isNavBucketNode(n: NavTreeNodeDto): boolean {
  return n.group_kind === "nav_bucket";
}

export function isLiabilityGroupNavNode(n: NavTreeNodeDto): boolean {
  return n.group_kind === "liability_group";
}

/** The net-worth bucket a nav node IS (its `nw_bucket` role), or null. */
export function resolveDashboardBucketFromNavNode(n: NavTreeNodeDto): string | null {
  return n.account_id == null && isNwBucketSlug(n.slug) ? n.slug : null;
}

/** Group node that becomes one chart series / strip card (single source; client picks emitted structure). */
export function isChartBucketCardNode(n: NavTreeNodeDto): boolean {
  if (!n.route_path?.trim() || isLiabilityGroupNavNode(n)) return false;
  // A hub that is not itself a net-worth bucket (Inversiones) is spread into its children.
  if (isNavBucketNode(n) && !isNwBucketSlug(n.slug)) return false;
  if (n.account_id != null || n.expense_account_id != null) return false;
  if (resolveDashboardBucketFromNavNode(n) != null) return true;
  if (n.asset_group_slug === "liabilities") return true;
  if (n.portfolio_group_id != null && (n.api_group || n.api_subgroup)) return true;
  if (n.portfolio_group_id != null && n.kind_slug) return true;
  return false;
}

function isChartBucketAccountNode(n: NavTreeNodeDto): boolean {
  return n.account_id != null && n.account_id > 0 && Boolean(n.route_path?.trim());
}

/** Group children for a chart bucket row; flattens `nav_bucket` hubs that are not net-worth buckets. */
export function chartBucketGroupChildren(root: NavTreeNodeDto): NavTreeNodeDto[] {
  const out: NavTreeNodeDto[] = [];
  for (const child of root.children ?? []) {
    if (isNavBucketNode(child) && !isNwBucketSlug(child.slug)) {
      out.push(...chartBucketGroupChildren(child));
      continue;
    }
    if (isChartBucketCardNode(child)) out.push(child);
  }
  return out;
}

function chartBucketAccountChildren(root: NavTreeNodeDto): NavTreeNodeDto[] {
  return (root.children ?? []).filter(isChartBucketAccountNode);
}

/** A nav node's CLP mark on a day: its account, or the sum over a group's subtree. */
function navNodeMarkClp(n: NavTreeNodeDto, ymd: string): number {
  const ids = n.account_id != null && n.account_id > 0 ? [n.account_id] : collectSubtreeAccountIds(n);
  let sum = 0;
  let any = false;
  for (const id of ids) {
    const mark = accountMarkClpAtYmd(id, ymd);
    if (mark != null && Number.isFinite(mark.value_clp)) {
      sum += mark.value_clp;
      any = true;
    }
  }
  return any ? sum : Number.NEGATIVE_INFINITY;
}

/**
 * Graph ordering for account-node buckets, and for the first-level children of a bucket that
 * holds accounts beside sub-buckets: yesterday's close (CLP mark; a group's is its subtree's)
 * descending, then label. A group-only bucket keeps the hand-set nav order — matching the
 * per-account row ordering (see groupTabOrdering.ts). Yesterday's, not today's (2026-11-04): an
 * order read from live prices made the sidebar and every page using it depend on every price,
 * so each move refetched them (`X-Live-Inputs`); the order now holds for the day.
 */
function sortNavNodesByMarkDesc(nodes: NavTreeNodeDto[]): NavTreeNodeDto[] {
  const yesterday = orderingCloseYmd();
  const value = new Map<NavTreeNodeDto, number>();
  for (const n of nodes) value.set(n, navNodeMarkClp(n, yesterday));
  return [...nodes].sort((a, b) => {
    const va = value.get(a)!;
    const vb = value.get(b)!;
    if (va !== vb) return vb - va;
    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });
}

/**
 * A bucket's first-level chart children when it holds accounts beside sub-buckets (Acciones:
 * its stocks and the Portafolio IPSA unit) — each one line, by balance. `null` for a bucket
 * that holds only one kind (the rules below apply there).
 */
function mixedChartChildren(navNode: NavTreeNodeDto): NavTreeNodeDto[] | null {
  const groupKids = chartBucketGroupChildren(navNode);
  const accountKids = chartBucketAccountChildren(navNode);
  if (groupKids.length === 0 || accountKids.length === 0) return null;
  return sortNavNodesByMarkDesc([...groupKids, ...accountKids]);
}

/** Nav nodes that each become one chart series in "Agrupado" mode (single source; client picks). */
export function stripChartBucketNavNodes(navNode: NavTreeNodeDto): NavTreeNodeDto[] {
  const mixed = mixedChartChildren(navNode);
  if (mixed) return mixed;

  const groupKids = chartBucketGroupChildren(navNode);
  const accountKids = chartBucketAccountChildren(navNode);

  if (groupKids.length >= 2) return groupKids;

  if (groupKids.length === 1) {
    const sole = groupKids[0]!;
    const soleMixed = mixedChartChildren(sole);
    if (soleMixed) return soleMixed;
    const innerAccounts = chartBucketAccountChildren(sole);
    if (innerAccounts.length >= 2) return sortNavNodesByMarkDesc(innerAccounts);
    const innerGroups = chartBucketGroupChildren(sole);
    if (innerGroups.length >= 2) return innerGroups;
    return [sole];
  }

  if (accountKids.length >= 2) return sortNavNodesByMarkDesc(accountKids);
  return [];
}

/** A grouped child's own chart children when «Sin agrupar» opens it; null = it stays one band. */
function openedChartChildren(child: NavTreeNodeDto): NavTreeNodeDto[] | null {
  const mixed = mixedChartChildren(child);
  if (mixed) return mixed;
  const innerGroups = chartBucketGroupChildren(child);
  if (innerGroups.length >= 2) return innerGroups;
  const innerAccounts = chartBucketAccountChildren(child);
  if (innerAccounts.length >= 2) return sortNavNodesByMarkDesc(innerAccounts);
  return null;
}

/**
 * The most bands a group page's per-position charts stack («Valor por posición», the composition
 * chart, «P/L mensual»): past it the heaviest `CHART_BAND_BUDGET − 1` keep their band and the rest
 * is one «Others (n)» band (`withBandBudget`).
 */
export const CHART_BAND_BUDGET = 12;

/**
 * A band's weight for the budget: the peak of its members' summed CLP mark (absolute) over the
 * month-ends from the portfolio start through yesterday's close, plus that close — so a position
 * sold years ago that was large keeps its band, and every display unit ranks alike. Yesterday's
 * close, never today's: the plan feeds the cached sidebar nav (`chart_buckets`), which must not
 * read live prices (see `sortNavNodesByMarkDesc`). Month-end marks are the history tier's.
 */
export function navNodePeakClp(node: NavTreeNodeDto): number {
  return navNodePeakClpOn(node, peakGridYmds());
}

/** The dates a band's peak is read on (`navNodePeakClp`); the sidebar warm reads them ahead. */
export function peakGridYmds(): string[] {
  return monthEndsThrough(portfolioStartYmd(), orderingCloseYmd());
}

/** {@link navNodePeakClp} on a grid built once per plan. */
function navNodePeakClpOn(node: NavTreeNodeDto, grid: readonly string[]): number {
  const ids = collectSubtreeAccountIds(node);
  if (ids.length === 0) return 0;
  let peak = 0;
  for (const ymd of grid) {
    let sum = 0;
    for (const id of ids) {
      const mark = accountMarkClpAtYmd(id, ymd);
      if (mark != null && Number.isFinite(mark.value_clp)) sum += mark.value_clp;
    }
    if (Math.abs(sum) > peak) peak = Math.abs(sum);
  }
  return peak;
}

/** Month-ends from `startYmd`'s month through `endYmd` (excluded when after it), then `endYmd`. */
function monthEndsThrough(startYmd: string, endYmd: string): string[] {
  if (startYmd > endYmd) return [];
  const out: string[] = [];
  let y = Number(startYmd.slice(0, 4));
  let m = Number(startYmd.slice(5, 7));
  for (;;) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const ymd = `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
    if (ymd >= endYmd) break;
    out.push(ymd);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  out.push(endYmd);
  return out;
}

/** A band's weight (`navNodePeakClp`, or a test's). */
export type BandPeak = (node: NavTreeNodeDto) => number;

/** Memoizes a peak per node for one plan (the grouped and ungrouped plans rank the same nodes). */
function memoPeak(peakOf: BandPeak): BandPeak {
  const memo = new Map<NavTreeNodeDto, number>();
  return (n) => {
    let v = memo.get(n);
    if (v === undefined) {
      v = peakOf(n);
      memo.set(n, v);
    }
    return v;
  };
}

/** Heaviest first by peak, then slug: deterministic. */
function byPeakDesc(nodes: readonly NavTreeNodeDto[], peakOf: BandPeak): NavTreeNodeDto[] {
  return [...nodes].sort((a, b) => {
    const d = peakOf(b) - peakOf(a);
    if (d !== 0) return d;
    return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
  });
}

/**
 * Which bands keep their own band under the budget: all of them when they fit, else the heaviest
 * `budget − 1` (`kept`, in their given order) and the rest (`folded`, heaviest first).
 */
export function bandsWithinBudget(
  nodes: readonly NavTreeNodeDto[],
  peakOf: BandPeak,
  budget: number = CHART_BAND_BUDGET
): { kept: NavTreeNodeDto[]; folded: NavTreeNodeDto[] } {
  if (nodes.length <= budget) return { kept: [...nodes], folded: [] };
  const ranked = byPeakDesc(nodes, peakOf);
  const keep = new Set(ranked.slice(0, budget - 1));
  return { kept: nodes.filter((n) => keep.has(n)), folded: ranked.filter((n) => !keep.has(n)) };
}

/**
 * "Sin agrupar": one nav level deeper than agrupado — each grouped child opens into its own chart
 * children while the band count stays within the budget: all of them when everything fits, else
 * the heaviest first (a child whose children would not fit stays one band). A page already past
 * the budget opens nothing (its plan folds as the grouped one does).
 */
function navChartBucketNavNodesUngrouped(navNode: NavTreeNodeDto, peakOf: BandPeak): NavTreeNodeDto[] {
  const groupedKids = stripChartBucketNavNodes(navNode);
  const opened = new Map<NavTreeNodeDto, NavTreeNodeDto[]>();
  for (const child of groupedKids) {
    const inner = openedChartChildren(child);
    if (inner) opened.set(child, inner);
  }
  const allOpen = groupedKids.reduce((n, c) => n + (opened.get(c)?.length ?? 1), 0);
  const open = new Set<NavTreeNodeDto>();
  if (allOpen <= CHART_BAND_BUDGET) {
    for (const c of opened.keys()) open.add(c);
  } else if (groupedKids.length <= CHART_BAND_BUDGET) {
    let count = groupedKids.length;
    for (const child of byPeakDesc([...opened.keys()], peakOf)) {
      const grown = count - 1 + opened.get(child)!.length;
      if (grown > CHART_BAND_BUDGET) continue;
      open.add(child);
      count = grown;
    }
  }
  return groupedKids.flatMap((c) => (open.has(c) ? opened.get(c)! : [c]));
}

export function navChartBucketNavNodes(
  navNode: NavTreeNodeDto,
  grouped: boolean,
  peakOf: BandPeak = navNodePeakClp
): NavTreeNodeDto[] {
  return grouped ? stripChartBucketNavNodes(navNode) : navChartBucketNavNodesUngrouped(navNode, peakOf);
}

/** ≥2 buckets in this mode → the client shows grouped lines; otherwise raw per-account lines. */
export function shouldAggregateNavCharts(navNode: NavTreeNodeDto, grouped: boolean): boolean {
  return navChartBucketNavNodes(navNode, grouped).length >= 2;
}

export function isLiabilitiesChartNavNode(navNode: NavTreeNodeDto): boolean {
  return (
    navNode.asset_group_slug === "liabilities" ||
    navNode.slug.startsWith("liabilities_") ||
    isLiabilityGroupNavNode(navNode)
  );
}

export function shouldAggregateLiabilitiesCharts(navNode: NavTreeNodeDto): boolean {
  return isLiabilitiesChartNavNode(navNode) && stripChartBucketNavNodes(navNode).length >= 2;
}

/** Operational account ids under a nav subtree (own id + operational alias + liability source id). */
function collectSubtreeAccountIds(node: NavTreeNodeDto): number[] {
  const ids: number[] = [];
  const visit = (n: NavTreeNodeDto) => {
    if (n.account_id != null && n.account_id > 0) {
      ids.push(n.account_id);
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(node);
  return ids;
}

/**
 * Members of a liability bucket: a liability group's own member list (`member_account_ids`, which
 * keeps the cards the nav tree hides — retired masters); an account bucket is itself. No
 * account-name heuristics.
 */
function liabilityBucketAccountIds(node: NavTreeNodeDto): number[] {
  if (node.account_id == null && node.member_account_ids) return [...node.member_account_ids];
  return collectSubtreeAccountIds(node);
}

function buildBucketPlanFromNodes(
  bucketNodes: readonly NavTreeNodeDto[],
  opts: { idBase: number; keyPrefix: "nav" | "liab"; memberIds: (node: NavTreeNodeDto) => number[] }
): ChartBucketPlan {
  const orderedKeys: string[] = [];
  const meta: Record<string, ChartBucketMeta> = {};
  const accountIdToKey = new Map<number, string>();

  bucketNodes.forEach((child, index) => {
    const key = child.slug;
    const safe = key.replace(/[^a-z0-9]/gi, "_");
    const dataKey = `${opts.keyPrefix}_${safe}`;
    orderedKeys.push(key);
    meta[key] = {
      key,
      accountId: opts.idBase - index,
      dataKey,
      depKey: `${dataKey}_dep`,
      barDataKey: `pl_${dataKey}`,
      name: child.label,
      name_i18n_key: child.label_i18n_key,
      color_rgb: child.color_rgb ?? null,
    };
    for (const id of opts.memberIds(child)) {
      if (!accountIdToKey.has(id)) accountIdToKey.set(id, key);
    }
  });

  return {
    orderedKeys,
    meta,
    idToBucket: (id) => accountIdToKey.get(id) ?? null,
  };
}

function navPlanFromNodes(nodes: readonly NavTreeNodeDto[]): ChartBucketPlan {
  return buildBucketPlanFromNodes(nodes, {
    idBase: -720,
    keyPrefix: "nav",
    memberIds: collectSubtreeAccountIds,
  });
}

/**
 * Every band the mode's nav nodes make, with no budget (one per node; the glance table and the
 * chart-line row order read it). The charts read `pageChartPlan`, which folds past the budget.
 */
export function buildNavChartBucketPlan(navNode: NavTreeNodeDto, grouped: boolean): ChartBucketPlan {
  return navPlanFromNodes(navChartBucketNavNodes(navNode, grouped));
}

/** The «Others» band's key (no slug starts with `__`), synthetic line id and colour. */
export const OTHERS_BAND_KEY = "__others";
const NAV_OTHERS_BAND_ACCOUNT_ID = -719;
export const OTHERS_BAND_I18N_KEY = "charts.othersBand";
/** Slate 400: a neutral that reads as «the rest» on the light and the dark theme alike. */
export const OTHERS_BAND_COLOR_RGB = DEFAULT_NEUTRAL_RGB;

/**
 * The plan of `nodes` under the band budget: the full plan when they fit; else the heaviest
 * `CHART_BAND_BUDGET − 1` keep their band — same key, synthetic id, data keys and order as in the
 * full plan — and the rest become one «Others (n)» band, last, whose members are theirs (an
 * account keeps the bucket it had, so the bands still add up to the Total).
 */
function navPlanWithinBudget(nodes: readonly NavTreeNodeDto[], peakOf: BandPeak): ChartBucketPlan {
  const full = navPlanFromNodes(nodes);
  const { folded } = bandsWithinBudget(nodes, peakOf);
  if (folded.length === 0) return full;
  const foldedKeys = new Set(folded.map((n) => n.slug));
  const dataKey = `nav_${OTHERS_BAND_KEY}`;
  const others: ChartBucketMeta = {
    key: OTHERS_BAND_KEY,
    accountId: NAV_OTHERS_BAND_ACCOUNT_ID,
    dataKey,
    depKey: `${dataKey}_dep`,
    barDataKey: `pl_${dataKey}`,
    name: `Others (${folded.length})`,
    name_i18n_key: OTHERS_BAND_I18N_KEY,
    name_i18n_params: { count: String(folded.length) },
    color_rgb: OTHERS_BAND_COLOR_RGB,
    member_names: folded.map((n) => n.label),
  };
  const orderedKeys = [...full.orderedKeys.filter((k) => !foldedKeys.has(k)), OTHERS_BAND_KEY];
  const meta: Record<string, ChartBucketMeta> = { [OTHERS_BAND_KEY]: others };
  for (const k of orderedKeys) if (k !== OTHERS_BAND_KEY) meta[k] = full.meta[k]!;
  return {
    orderedKeys,
    meta,
    idToBucket: (id) => {
      const k = full.idToBucket(id);
      return k != null && foldedKeys.has(k) ? OTHERS_BAND_KEY : k;
    },
  };
}

export function buildLiabilitiesChartBucketPlan(navNode: NavTreeNodeDto): ChartBucketPlan {
  return buildBucketPlanFromNodes(stripChartBucketNavNodes(navNode), {
    idBase: -810,
    keyPrefix: "liab",
    memberIds: liabilityBucketAccountIds,
  });
}

/**
 * A page's grouped chart structure — the ONE decision every grouped payload reads (the valuation
 * blocks, the monthly P/L bars, the daily series, the sidebar's chart skeleton): a Pasivos page has
 * one liabilities plan; any other page a plan per Agrupado mode with ≥2 buckets. Null when the page
 * draws no grouped chart.
 */
export type PageChartPlan =
  | { kind: "liabilities"; plan: ChartBucketPlan }
  | { kind: "nav"; grouped: ChartBucketPlan | null; ungrouped: ChartBucketPlan | null };

export function pageChartPlan(navNode: NavTreeNodeDto, peakOf?: BandPeak): PageChartPlan | null {
  if (isLiabilitiesChartNavNode(navNode)) {
    // Pasivos stacks a handful of cards and loans: no budget (`coverageDebtBuckets` reads it whole).
    return shouldAggregateLiabilitiesCharts(navNode)
      ? { kind: "liabilities", plan: buildLiabilitiesChartBucketPlan(navNode) }
      : null;
  }
  let grid: string[] | null = null;
  const peak = memoPeak(peakOf ?? ((n) => navNodePeakClpOn(n, (grid ??= peakGridYmds()))));
  const groupedNodes = navChartBucketNavNodes(navNode, true, peak);
  const ungroupedNodes = navChartBucketNavNodes(navNode, false, peak);
  const grouped = groupedNodes.length >= 2 ? navPlanWithinBudget(groupedNodes, peak) : null;
  const ungrouped = ungroupedNodes.length >= 2 ? navPlanWithinBudget(ungroupedNodes, peak) : null;
  return grouped || ungrouped ? { kind: "nav", grouped, ungrouped } : null;
}

function planLineMetaDtos(plan: ChartBucketPlan): ChartBucketLineMetaDto[] {
  return plan.orderedKeys.map((key) => {
    const m = plan.meta[key]!;
    return {
      data_key: m.dataKey,
      account_id: m.accountId,
      dep_key: m.depKey,
      bar_data_key: m.barDataKey,
      name: m.name,
      name_i18n_key: m.name_i18n_key,
      ...(m.name_i18n_params ? { name_i18n_params: m.name_i18n_params } : {}),
      color_rgb: m.color_rgb,
      ...(m.member_names ? { member_names: m.member_names } : {}),
    };
  });
}

/**
 * Grouped chart structure for a nav node, emitted on the sidebar-nav payload so the client's
 * loading skeleton renders the same bucket lines the real payload will carry. Emission conditions
 * mirror `buildGroupedChartPayload` (valuationTimeseries.ts) exactly: a mode is present here iff
 * the real payload emits that grouped block, so payload-presence toggles agree skeleton↔real.
 */
export function chartBucketsDtoForNavNode(navNode: NavTreeNodeDto): NavNodeChartBucketsDto | null {
  const plan = pageChartPlan(navNode);
  if (!plan) return null;
  if (plan.kind === "liabilities") return { liab: planLineMetaDtos(plan.plan) };
  return {
    ...(plan.grouped ? { grouped: planLineMetaDtos(plan.grouped) } : {}),
    ...(plan.ungrouped ? { ungrouped: planLineMetaDtos(plan.ungrouped) } : {}),
  };
}
