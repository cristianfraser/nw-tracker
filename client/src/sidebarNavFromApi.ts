import i18n from "./i18n";
import { mutedPillBackgroundRgb, parseRgbTriplet } from "./chartColors";
import { EXPENSES_FAVICON_SPEC, EXPENSES_ROUTE } from "./favicon";
import { isFlattenedStripHub, isLiabilityGroupNavNode } from "./portfolioNavFromApi";
import type { NavTreeNodeDto, SidebarNavResponse } from "./types";
import { sortNavTreeLeavesFirst, type SidebarNavMarker, type SidebarNavNode } from "./sidebarNavTree";
import { seriesColor } from "./chartTheme";

/**
 * Label keys the SERVER emits via `label_i18n_key` (seedNavTree.ts and friends),
 * resolved dynamically by resolveNavTreeLabel below. Listed as literals so the
 * key-integrity test (i18n/keyIntegrity.test.ts) sees the locale keys reachable;
 * `sidebarNavLabelKeys.test.ts` checks it against the server's sources and master.json.
 */
export const SERVER_NAV_LABEL_I18N_KEYS = [
  "brokerage.groups.acciones",
  "brokerage.groups.ai_semis",
  "brokerage.groups.bonds",
  "brokerage.groups.hormuz",
  "brokerage.groups.long_term",
  "brokerage.groups.opciones",
  "dashboard.buckets.cash_eqs",
  "dashboard.buckets.cash_savings",
  "dashboard.buckets.real_estate",
  "dashboard.cards.brokerage",
  "dashboard.cards.liabilities",
  "dashboard.cards.netWorth",
  "dashboard.cards.retirement",
  "liabilities.creditCard",
  "liabilities.mortgage",
  "liabilities.ref.disponible",
  "liabilities.ref.disponibleTotal",
  "marketTicker.uf",
  "marketTicker.usdLive",
  "retirement.afpAfc",
  "retirement.apv",
  "retirement.chile",
  "retirement.hsa",
  "retirement.rothIra",
  "retirement.us",
  "retirement.us401k",
  "sidebar.calendar",
  "sidebar.checking_accounts",
  "sidebar.flows",
  "sidebar.flowsDeposits",
  "sidebar.flowsExpenses",
  "sidebar.flowsExpensesGroceries",
  "sidebar.flowsExpensesRealEstate",
  "sidebar.flowsIncome",
  "sidebar.flowsPl",
  "sidebar.inversiones",
  "sidebar.projections",
  "sidebar.rates",
  "sidebar.taxReturn",
  "sidebar.wealthPercentile",
  "sidebar.watchlist",
  "watchlist.riskyNorrisProxy",
] as const;

export function resolveNavTreeLabel(dto: Pick<NavTreeNodeDto, "label" | "label_i18n_key">): string {
  if (dto.label_i18n_key) {
    const translated = i18n.t(dto.label_i18n_key);
    if (translated !== dto.label_i18n_key) return translated;
  }
  return dto.label;
}

/** Inactive buckets stay in the payload for group pages; the sidebar and subnav tabs hide them. */
export function visibleNavChildren(dtos: NavTreeNodeDto[]): NavTreeNodeDto[] {
  return dtos.filter((c) => c.chart_inactive !== true);
}

/**
 * A row's mark: the expenses row shows its favicon's triangle; a main net-worth bucket with rows
 * under it (`group`) its colour square, in its card pill's colour.
 */
function navNodeMarker(dto: NavTreeNodeDto, group: boolean): SidebarNavMarker | undefined {
  if (dto.route_path === EXPENSES_ROUTE) return { shape: "triangle-down", color: seriesColor("expense", EXPENSES_FAVICON_SPEC.color) };
  if (!group || dto.account_id != null || dto.expense_account_id != null) return undefined;
  const rgb = parseRgbTriplet(dto.color_rgb);
  return rgb ? { shape: "square", color: mutedPillBackgroundRgb(rgb) } : undefined;
}

/**
 * A sub-group listed beside accounts (Portafolio IPSA among Acciones' stocks) keeps the seeded
 * order and opens into its own rows like any group.
 * `markers`: a main bucket — a net-worth section, or a child of a hub the dashboard strip spreads
 * into its children's cards (Inversiones → Brokerage, Retiro) — with rows under it carries its
 * colour square; every group below one shows only its chevron.
 */
function mapNode(dto: NavTreeNodeDto, markers = false): SidebarNavNode {
  const childMarkers = markers && isFlattenedStripHub(dto);
  const visible = visibleNavChildren(dto.children);
  const mixed =
    visible.some((c) => c.account_id != null) && visible.some((c) => c.account_id == null);
  const childDtos =
    visible.length === 0
      ? undefined
      : mixed
        ? visible.map((c) => mapNode(c, childMarkers))
        : sortNavTreeLeavesFirst(visible).map((c) => mapNode(c, childMarkers));
  const children = childDtos && childDtos.length > 0 ? childDtos : undefined;
  const holdsAccounts =
    children != null && visible.some((c) => c.account_id != null || c.expense_account_id != null);
  return {
    id: dto.node_id,
    label: resolveNavTreeLabel(dto),
    to: dto.route_path,
    end: dto.nav_end ? true : undefined,
    activePrefix: dto.active_prefix ?? undefined,
    marker: navNodeMarker(dto, markers && children != null),
    children,
    holdsAccounts: holdsAccounts || undefined,
  };
}

/**
 * The nav tree's colours as the charts put them side by side: the dashboard's strip first (each
 * section, and the children of a hub it spreads), then the composition's and the debts', then every
 * group's children, from the top down.
 */
export function entityColorFamilies(payload: SidebarNavResponse): string[][] {
  const colors = (nodes: readonly NavTreeNodeDto[]) =>
    nodes.flatMap((n) => (n.color_rgb && n.color_rgb !== "255,255,255" ? [n.color_rgb] : []));
  const spread = (nodes: readonly NavTreeNodeDto[]): NavTreeNodeDto[] =>
    nodes.flatMap((n) => (isFlattenedStripHub(n) ? [n, ...spread(n.children)] : [n]));
  const sections = spread(payload.main).filter((n) => !isFlattenedStripHub(n));
  // The composition stacks every section's groups in one chart.
  const composition = sections.filter((n) => !isLiabilityGroupNavNode(n)).flatMap((n) => visibleNavChildren(n.children));
  // The upcoming payments stack the cards and the loans together.
  const leaves = (n: NavTreeNodeDto): NavTreeNodeDto[] => (n.children.length === 0 ? [n] : n.children.flatMap(leaves));
  const debts = payload.main.filter(isLiabilityGroupNavNode).flatMap(leaves);
  // The net-worth buckets alone first, so that each has its hue's main colour (liabilities red).
  const buckets = payload.main.flatMap((n) => (isFlattenedStripHub(n) ? [n, ...n.children] : [n]));
  const families = [colors(buckets), colors(composition), colors(spread(payload.main)), colors(debts)];
  for (let level: readonly NavTreeNodeDto[] = payload.main; level.length > 0; level = level.flatMap((n) => n.children)) {
    families.push(...level.map((n) => colors(n.children)).filter((f) => f.length > 0));
  }
  return families;
}

/** Build sidebar nodes from `GET /api/meta/sidebar-nav`. */
export function buildSidebarNavFromApi(payload: SidebarNavResponse): SidebarNavNode[] {
  const out: SidebarNavNode[] = [];
  if (payload.dashboard) {
    out.push({ ...mapNode(payload.dashboard), label: i18n.t("sidebar.dashboard") });
  }
  for (const n of visibleNavChildren(payload.main)) out.push(mapNode(n, true));
  if (payload.projections) out.push(mapNode(payload.projections));
  if (payload.wealth_percentile) out.push(mapNode(payload.wealth_percentile));
  if (payload.tax_return) out.push(mapNode(payload.tax_return));
  if (payload.flows) out.push(mapNode(payload.flows));
  if (payload.calendar) out.push(mapNode(payload.calendar));
  if (payload.rates) out.push(mapNode(payload.rates));
  return out;
}
