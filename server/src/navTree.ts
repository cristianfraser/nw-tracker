import { dbStateMemo } from "./dbStateMemo.js";
import { accountChartInactive } from "./accountChartInactive.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { loanAccountIdOfProperty } from "./accountRoles.js";
import { isPropertyKind } from "./accountRowProfileFields.js";
import { getAccountColorRgb, resolvePortfolioGroupColorRgb, rgbTripletToCss } from "./chartColorRgb.js";
import { db } from "./db.js";
export type { NavTreeNodeDto } from "./navTreeTypes.js";
import type { NavTreeNodeDto } from "./navTreeTypes.js";
import { getLiabilitiesNavChildren, type LiabilityTreeOptions } from "./liabilityTree.js";
import { isCashGroup, isInvestmentGroup } from "./navTreeModel.js";
import { listSingleSourceReferenceSlugsByChartHost } from "./portfolioGroupReference.js";

export type NavTreeBuildOptions = {
  /** Panel / admin views: keep accounts with long zero valuation tails in the tree. */
  includeChartInactiveAccounts?: boolean;
};

type GroupRow = {
  id: number;
  parent_id: number | null;
  slug: string;
  label: string;
  sort_order: number;
  color_rgb: string | null;
  route_path: string | null;
  active_prefix: string | null;
  nav_end: number;
  show_leaf_hyphen: number;
  label_i18n_key: string | null;
  api_group: string | null;
  api_subgroup: string | null;
  asset_group_slug: string | null;
  sidebar_section: string;
  group_kind: string;
  kind_slug: string | null;
  dashboard_bucket_slug: string | null;
  exclude_from_parent_total: number;
  basket: number;
};

type ItemRow = {
  group_id: number;
  item_kind: "group" | "account" | "expense_account";
  child_group_id: number | null;
  account_id: number | null;
  expense_account_id: number | null;
  sort_order: number;
};

function loadGroups(): GroupRow[] {
  return db
    .prepare(
      `SELECT id, parent_id, slug, label, sort_order, color_rgb, route_path, active_prefix,
              nav_end, show_leaf_hyphen, label_i18n_key, api_group, api_subgroup, asset_group_slug, sidebar_section,
              group_kind, kind_slug, dashboard_bucket_slug, exclude_from_parent_total, basket
       FROM portfolio_groups
       ORDER BY sort_order, id`
    )
    .all() as GroupRow[];
}

function loadItems(): ItemRow[] {
  return db
    .prepare(
      `SELECT group_id, item_kind, child_group_id, account_id, expense_account_id, sort_order
       FROM portfolio_group_items
       ORDER BY sort_order, id`
    )
    .all() as ItemRow[];
}

/**
 * Bucket inactivity for sidebar hiding: account/expense children are active; a group child is
 * active unless itself marked. Asset buckets (`kind_slug`) with no active children are inactive —
 * covers both "all accounts chart-inactive" and "no accounts linked". `nav_bucket` hubs collapse
 * only when they have children and all are inactive (empty hubs stay routable links); reference
 * and liability groups are never marked.
 */
export function navGroupChartInactive(
  groupKind: NavTreeNodeDto["group_kind"],
  kindSlug: string | null,
  children: readonly NavTreeNodeDto[]
): boolean {
  const allInactive = children.every((c) => c.chart_inactive === true);
  if (groupKind === "bucket" && kindSlug != null) return allInactive;
  if (groupKind === "nav_bucket") return children.length > 0 && allInactive;
  return false;
}

/** Drop portfolio group nodes that have no account/expense leaves after inactive filtering. */
function pruneEmptyNavGroups(nodes: NavTreeNodeDto[]): NavTreeNodeDto[] {
  return nodes
    .map((n) => ({ ...n, children: pruneEmptyNavGroups(n.children) }))
    .filter(
      (n) =>
        n.account_id != null ||
        n.expense_account_id != null ||
        n.children.length > 0 ||
        (n.portfolio_group_id != null && Boolean(n.route_path?.trim()))
    );
}

function buildNode(
  group: GroupRow,
  itemsByGroup: Map<number, ItemRow[]>,
  groupsById: Map<number, GroupRow>,
  accountMeta: Map<number, { name: string; color_rgb: string; kind_slug: string | null; exclude_from_totals: boolean }>,
  expenseMeta: Map<number, { label: string; slug: string }>,
  linkedCardSlugsByHost: Map<string, string[]>,
  options: NavTreeBuildOptions = {}
): NavTreeNodeDto {
  const items = itemsByGroup.get(group.id) ?? [];
  const children: NavTreeNodeDto[] = [];
  // The account leaves left out for holding nothing today, kept beside the tree: the strip lists an
  // account by its own dashboard row, so a tree fetched before or after that row cannot hide or show
  // its line ahead of its figures (`stripNavViewForRows`, client `navCardBreakdown.ts`).
  const inactiveAccountChildren: NavTreeNodeDto[] = [];
  const memberIds = new Set<number>();

  for (const item of items) {
    if (item.item_kind === "group" && item.child_group_id != null) {
      const child = groupsById.get(item.child_group_id);
      if (child) {
        const childNode = buildNode(
          child,
          itemsByGroup,
          groupsById,
          accountMeta,
          expenseMeta,
          linkedCardSlugsByHost,
          options
        );
        children.push(childNode);
        for (const id of childNode.member_account_ids ?? []) memberIds.add(id);
      }
    } else if (item.item_kind === "account" && item.account_id != null) {
      memberIds.add(item.account_id);
      // An account that holds nothing today leaves the tree (the sidebar; group pages list it
      // under «Liquidated»): a dollar account too, now that inactive means an empty ledger, not a
      // long zero tail that a new account would also have shown.
      const leftOut = !options.includeChartInactiveAccounts && accountChartInactive(item.account_id);
      const meta = accountMeta.get(item.account_id);
      const color_rgb = meta?.color_rgb ?? getAccountColorRgb(item.account_id);
      const propertyLoanId =
        meta?.kind_slug != null && isPropertyKind(meta.kind_slug) ? loanAccountIdOfProperty(item.account_id) : null;
      (leftOut ? inactiveAccountChildren : children).push({
        node_id: `acc.${item.account_id}`,
        slug: `account_${item.account_id}`,
        label: meta?.name ?? `Account ${item.account_id}`,
        label_i18n_key: null,
        route_path: `/account/${item.account_id}`,
        active_prefix: null,
        nav_end: true,
        show_leaf_hyphen: true,
        account_id: item.account_id,
        portfolio_group_id: null,
        expense_account_id: null,
        expense_account_slug: null,
        asset_group_slug: null,
        api_group: null,
        api_subgroup: null,
        group_kind: "bucket",
        // The account's own kind (`cuenta_corriente`, `credit_card`, …): an account page picks its
        // layout from it before the page's bundle is in (`placeholderCategorySlug`).
        kind_slug: meta?.kind_slug ?? null,
        dashboard_bucket_slug: null,
        // The account's own «leave out of its group's totals» flag: the strip's pending card lines
        // leave it out as the loaded ones do.
        exclude_from_parent_total: meta?.exclude_from_totals ?? false,
        investment_glance: false,
        cash_glance: false,
        // A property's loan, so the pending real-estate card frames its valor / hipoteca lines.
        ...(propertyLoanId != null ? { loan_account_id: propertyLoanId } : {}),
        color_rgb,
        color: rgbTripletToCss(color_rgb),
        children: [],
      });
    } else if (item.item_kind === "expense_account" && item.expense_account_id != null) {
      const meta = expenseMeta.get(item.expense_account_id);
      const slug = meta?.slug ?? String(item.expense_account_id);
      children.push({
        node_id: `exp.${slug}`,
        slug: `expense_${slug}`,
        label: meta?.label ?? slug,
        label_i18n_key: null,
        route_path: `/flows/expenses/real_estate/${slug}`,
        active_prefix: null,
        nav_end: true,
        show_leaf_hyphen: true,
        account_id: null,
        portfolio_group_id: null,
        expense_account_id: item.expense_account_id,
        expense_account_slug: slug,
        asset_group_slug: null,
        api_group: null,
        api_subgroup: null,
        group_kind: "bucket",
        kind_slug: null,
        dashboard_bucket_slug: null,
        exclude_from_parent_total: false,
        investment_glance: false,
        cash_glance: false,
        color_rgb: null,
        color: null,
        children: [],
      });
    }
  }

  const groupKind =
    group.group_kind === "reference" ||
    group.group_kind === "nav_bucket" ||
    group.group_kind === "nav_hub" ||
    group.group_kind === "liability_group"
      ? group.group_kind === "nav_hub"
        ? "nav_bucket"
        : group.group_kind
      : "bucket";

  /** Explicit `portfolio_groups.color_rgb` wins; otherwise same resolver as charts (largest child balance). */
  const resolved = group.color_rgb ?? resolvePortfolioGroupColorRgb(group.id);

  const prunedChildren = pruneEmptyNavGroups(children);
  const chartInactive = navGroupChartInactive(groupKind, group.kind_slug, prunedChildren);
  const linkedCardSlugs = linkedCardSlugsByHost.get(group.slug);

  return {
    node_id: group.slug,
    slug: group.slug,
    label: group.label,
    label_i18n_key: group.label_i18n_key,
    route_path: group.route_path ?? "/",
    active_prefix: group.active_prefix,
    nav_end: group.nav_end === 1,
    show_leaf_hyphen: group.show_leaf_hyphen === 1,
    account_id: null,
    portfolio_group_id: group.id,
    expense_account_id: null,
    expense_account_slug: null,
    asset_group_slug: group.asset_group_slug,
    api_group: group.api_group,
    api_subgroup: group.api_subgroup,
    kind_slug: group.kind_slug,
    dashboard_bucket_slug: group.dashboard_bucket_slug,
    exclude_from_parent_total: group.exclude_from_parent_total === 1,
    basket: group.basket === 1,
    // An investment group page: at or under «Inversiones» (the tree's investment roots and the hub
    // over them), except a basket, which keeps its basket page.
    investment_glance: group.basket !== 1 && isInvestmentGroup(group.slug),
    // The same page in its cash form: a group of the cash bucket.
    cash_glance: group.basket !== 1 && isCashGroup(group.slug),
    color_rgb: resolved,
    color: rgbTripletToCss(resolved),
    group_kind: groupKind,
    ...(chartInactive ? { chart_inactive: true } : {}),
    member_account_ids: [...memberIds].sort((a, b) => a - b),
    ...(inactiveAccountChildren.length ? { inactive_account_children: inactiveAccountChildren } : {}),
    ...(linkedCardSlugs?.length ? { linked_card_slugs: linkedCardSlugs } : {}),
    children: prunedChildren,
  };
}

function loadMetaMaps(items: ItemRow[]) {
  const accountIds = new Set<number>();
  const expenseIds = new Set<number>();
  for (const item of items) {
    if (item.account_id != null) accountIds.add(item.account_id);
    if (item.expense_account_id != null) expenseIds.add(item.expense_account_id);
  }

  const accountMeta = new Map<number, { name: string; color_rgb: string; kind_slug: string | null; exclude_from_totals: boolean }>();
  if (accountIds.size > 0) {
    const ph = [...accountIds].map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT a.id, a.name, a.color_rgb, a.exclude_from_group_totals, g.slug AS bucket_slug
         FROM accounts a LEFT JOIN asset_groups g ON g.id = a.asset_group_id
         WHERE a.id IN (${ph})`
      )
      .all(...accountIds) as {
      id: number;
      name: string;
      color_rgb: string | null;
      exclude_from_group_totals: number | null;
      bucket_slug: string | null;
    }[];
    for (const r of rows) {
      accountMeta.set(r.id, {
        name: r.name,
        color_rgb: r.color_rgb ?? getAccountColorRgb(r.id),
        kind_slug: r.bucket_slug ? accountBucketKindSlug(r.bucket_slug) : null,
        exclude_from_totals: r.exclude_from_group_totals === 1,
      });
    }
  }

  const expenseMeta = new Map<number, { label: string; slug: string }>();
  if (expenseIds.size > 0) {
    const ph = [...expenseIds].map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT id, label, slug FROM expense_accounts WHERE id IN (${ph})`)
      .all(...expenseIds) as { id: number; label: string; slug: string }[];
    for (const r of rows) expenseMeta.set(r.id, { label: r.label, slug: r.slug });
  }

  return { accountMeta, expenseMeta };
}

function buildNavForest(section: string | null): NavTreeNodeDto[] {
  const groups = loadGroups();
  const items = loadItems();
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const itemsByGroup = new Map<number, ItemRow[]>();
  for (const item of items) {
    const arr = itemsByGroup.get(item.group_id) ?? [];
    arr.push(item);
    itemsByGroup.set(item.group_id, arr);
  }
  const { accountMeta, expenseMeta } = loadMetaMaps(items);

  const roots = groups.filter((g) => {
    if (g.parent_id != null) return false;
    if (section == null) return true;
    return g.sidebar_section === section;
  });

  const linkedCardSlugsByHost = listSingleSourceReferenceSlugsByChartHost();

  return roots.map((g) =>
    buildNode(g, itemsByGroup, groupsById, accountMeta, expenseMeta, linkedCardSlugsByHost)
  );
}

/** `portfolio_groups.slug = net_worth` — home page + dashboard hierarchy (first-level bucket groups as children). */
export function getNetWorthNavGroupNode(
  options: NavTreeBuildOptions = {}
): NavTreeNodeDto | null {
  const withInactive = options.includeChartInactiveAccounts === true;
  return dbStateMemo("nav.net_worth", withInactive, () =>
    buildNetWorthNavGroupNode({ includeChartInactiveAccounts: withInactive })
  );
}

function buildNetWorthNavGroupNode(options: NavTreeBuildOptions): NavTreeNodeDto | null {
  const groups = loadGroups();
  const nw = groups.find((g) => g.slug === "net_worth");
  if (!nw) return null;
  const items = loadItems();
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const itemsByGroup = new Map<number, ItemRow[]>();
  for (const item of items) {
    const arr = itemsByGroup.get(item.group_id) ?? [];
    arr.push(item);
    itemsByGroup.set(item.group_id, arr);
  }
  const { accountMeta, expenseMeta } = loadMetaMaps(items);
  return buildNode(
    nw,
    itemsByGroup,
    groupsById,
    accountMeta,
    expenseMeta,
    listSingleSourceReferenceSlugsByChartHost(),
    options
  );
}

/** Full sidebar layout: dashboard, main asset branches, flows, calendar, projections, wealth percentile, rates. */
export function getSidebarNavPayload(): {
  dashboard: NavTreeNodeDto | null;
  net_worth: NavTreeNodeDto | null;
  main: NavTreeNodeDto[];
  flows: NavTreeNodeDto | null;
  calendar: NavTreeNodeDto | null;
  projections: NavTreeNodeDto | null;
  wealth_percentile: NavTreeNodeDto | null;
  tax_return: NavTreeNodeDto | null;
  rates: NavTreeNodeDto | null;
} {
  const linkRoots = buildNavForest("link");
  const mainRoots = buildNavForest("main").map((node) =>
    node.group_kind === "liability_group" ? withLiabilitiesChildren(node) : node
  );
  const flowRoots = buildNavForest("flows");

  return {
    dashboard: linkRoots.find((n) => n.slug === "dashboard") ?? null,
    net_worth: getNetWorthNavGroupNode(),
    main: mainRoots,
    flows: flowRoots.find((n) => n.slug === "flows") ?? flowRoots[0] ?? null,
    calendar: linkRoots.find((n) => n.slug === "calendar") ?? null,
    projections: linkRoots.find((n) => n.slug === "projections") ?? null,
    wealth_percentile: linkRoots.find((n) => n.slug === "wealth_percentile") ?? null,
    tax_return: linkRoots.find((n) => n.slug === "tax_return") ?? null,
    rates: linkRoots.find((n) => n.slug === "rates") ?? null,
  };
}

function findNavNodeBySlugDeep(node: NavTreeNodeDto, slug: string): NavTreeNodeDto | null {
  if (node.slug === slug) return node;
  for (const c of node.children ?? []) {
    const hit = findNavNodeBySlugDeep(c, slug);
    if (hit) return hit;
  }
  return null;
}

/** Pasivos root node (`liabilities`) with its DB-driven children — mirrors {@link getSidebarNavPayload}. */
export function getLiabilitiesNavRootNode(): NavTreeNodeDto | null {
  return dbStateMemo("nav.liabilities_root", 0, () => buildLiabilitiesNavRootNode());
}

/**
 * The Pasivos root with its subtree (`liability_groups`, not portfolio items): its members are its
 * children's, retired cards included.
 */
function withLiabilitiesChildren(node: NavTreeNodeDto, options: LiabilityTreeOptions = {}): NavTreeNodeDto {
  const children = getLiabilitiesNavChildren(options);
  const memberIds = new Set(node.member_account_ids ?? []);
  for (const child of children) for (const id of child.member_account_ids ?? []) memberIds.add(id);
  return { ...node, children, member_account_ids: [...memberIds].sort((a, b) => a - b) };
}

/**
 * The net-worth tree with its Pasivos node holding its subtree (the sidebar's `net_worth` keeps a
 * childless stub): the panel's groups table and tree, where the Pasivos groups' colours are set.
 * With `includeChartInactiveAccounts` (the panel) the Pasivos subtree keeps every card in its group
 * — retired, idle and superseded ones — as a leaf (`getLiabilitiesNavChildren`).
 */
export function getNetWorthNavGroupNodeWithLiabilities(options: NavTreeBuildOptions = {}): NavTreeNodeDto | null {
  const nw = getNetWorthNavGroupNode(options);
  if (!nw) return null;
  const visit = (node: NavTreeNodeDto): NavTreeNodeDto =>
    node.group_kind === "liability_group" && node.account_id == null
      ? withLiabilitiesChildren(node, options)
      : { ...node, children: node.children.map(visit) };
  return visit(nw);
}

function buildLiabilitiesNavRootNode(options: LiabilityTreeOptions = {}): NavTreeNodeDto | null {
  const liab = buildNavForest("main").find((n) => n.group_kind === "liability_group");
  if (!liab) return null;
  return withLiabilitiesChildren(liab, options);
}

/**
 * The Pasivos root as the group charts read it: the sidebar's ({@link getLiabilitiesNavRootNode})
 * with the cards that stopped billing and owe nothing kept as leaves (`keepIdleSettledCards`), so
 * a credit-card group's chart buckets — and every reader of this tree — do not change the day a
 * card becomes idle. Retired cards and chart-inactive accounts leave it as they leave the sidebar.
 */
function getLiabilitiesChartRootNode(): NavTreeNodeDto | null {
  return dbStateMemo("nav.liabilities_chart_root", 0, () => buildLiabilitiesNavRootNode({ keepIdleSettledCards: true }));
}

/**
 * Nav node for a group-chart page slug (`brokerage`, `retirement`, `cash_eqs`, `liabilities`,
 * `liabilities_credit_card`, …). Chart-inactive accounts are kept so bucket membership matches the
 * group valuation block, and so are idle-settled cards in the Pasivos subtree
 * ({@link getLiabilitiesChartRootNode}): a card's history stays in its bucket whatever today says.
 * Used by the server-side chart bucketing (see groupChartBuckets.ts).
 */
export function getNavChartGroupNodeBySlug(slug: string): NavTreeNodeDto | null {
  const clean = slug.trim();
  if (!clean) return null;
  const nw = getNetWorthNavGroupNode({ includeChartInactiveAccounts: true });
  const inNw = nw ? findNavNodeBySlugDeep(nw, clean) : null;
  // The net-worth tree carries a childless `liabilities` stub; the Pasivos subtree is the real one.
  if (inNw && (inNw.children?.length ?? 0) > 0) return inNw;
  const liabRoot = getLiabilitiesChartRootNode();
  const inLiab = liabRoot ? findNavNodeBySlugDeep(liabRoot, clean) : null;
  return inLiab ?? inNw;
}

