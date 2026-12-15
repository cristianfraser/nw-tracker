import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { placeAccount } from "./accountPlacement.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import {
  bandsWithinBudget,
  buildNavChartBucketPlan,
  CHART_BAND_BUDGET,
  chartBucketsDtoForNavNode,
  OTHERS_BAND_COLOR_RGB,
  OTHERS_BAND_I18N_KEY,
  OTHERS_BAND_KEY,
  pageChartPlan,
  type BandPeak,
  type ChartBucketPlan,
} from "./groupChartBuckets.js";
import { getGroupMonthlyPlSeries } from "./groupMonthlyPlSeries.js";
import { getNavChartGroupNodeBySlug, type NavTreeNodeDto } from "./navTree.js";
import { getGroupValuationTimeseries } from "./valuationTimeseries.js";

/**
 * The band budget of a group page's per-position charts (`CHART_BAND_BUDGET`): past it the
 * heaviest keep their band and the rest is one «Others (n)» band, in every tree shape.
 */
const PREFIX = "vitest_cbb";
const NOTE = "vitest-chart-band-budget";

/** Real accounts with nothing on file (a mark of null), so the shape tests read no other row. */
const bareIds: number[] = [];

function accountNode(id: number, slug: string): NavTreeNodeDto {
  return { ...baseNode(slug), account_id: id, portfolio_group_id: null, route_path: `/accounts/${id}` };
}

function groupNode(slug: string, children: NavTreeNodeDto[]): NavTreeNodeDto {
  return { ...baseNode(slug), children };
}

function baseNode(slug: string): NavTreeNodeDto {
  return {
    node_id: slug,
    slug,
    label: `L ${slug}`,
    label_i18n_key: null,
    route_path: `/g/${slug}`,
    active_prefix: null,
    nav_end: false,
    show_leaf_hyphen: false,
    account_id: null,
    portfolio_group_id: 1,
    expense_account_id: null,
    expense_account_slug: null,
    asset_group_slug: null,
    api_group: "brokerage",
    api_subgroup: slug,
    color_rgb: "10,20,30",
    color: null,
    kind_slug: null,
    dashboard_bucket_slug: null,
    exclude_from_parent_total: false,
    investment_glance: true,
    cash_glance: false,
    group_kind: "bucket",
    children: [],
  };
}

/** Account `i` of the shape tests (`a<i>`). */
function accounts(from: number, count: number): NavTreeNodeDto[] {
  return bareIds.slice(from, from + count).map((id, k) => accountNode(id, `a${from + k}`));
}

/** Peaks from a slug table (a group's is the sum of its accounts'). */
function peaks(table: Record<string, number>): BandPeak {
  const of = (n: NavTreeNodeDto): number =>
    n.account_id != null ? (table[n.slug] ?? 0) : (table[n.slug] ?? n.children.reduce((s, c) => s + of(c), 0));
  return of;
}

function nav(plan: ReturnType<typeof pageChartPlan>): { grouped: ChartBucketPlan | null; ungrouped: ChartBucketPlan | null } {
  if (plan?.kind !== "nav") throw new Error("expected a nav plan");
  return plan;
}

describe("chart band budget: tree shapes", () => {
  beforeAll(() => {
    const ag = (db.prepare(`SELECT id FROM asset_groups WHERE slug = 'brokerage_acciones'`).get() as { id: number }).id;
    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, ?, ?)`);
    for (let i = 0; i < 40; i++) {
      bareIds.push(Number(ins.run(ag, `${PREFIX} bare ${i}`, `${NOTE}|bare|${i}`).lastInsertRowid));
    }
  });

  afterAll(() => {
    db.prepare(`DELETE FROM accounts WHERE import_key LIKE '${NOTE}|bare|%'`).run();
    clearAggregationCache();
  });

  it("a flat group of 20 accounts keeps the heaviest 11 and folds 9 into «Others»", () => {
    const root = groupNode("root", accounts(0, 20));
    // a0 is the heaviest by peak, a19 the lightest; ties broken by slug.
    const table = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`a${i}`, 1000 - i]));
    const { grouped, ungrouped } = nav(pageChartPlan(root, peaks(table)));
    expect(grouped!.orderedKeys).toHaveLength(CHART_BAND_BUDGET);
    expect(grouped!.orderedKeys.at(-1)).toBe(OTHERS_BAND_KEY);
    expect(new Set(grouped!.orderedKeys.slice(0, 11))).toEqual(new Set(Array.from({ length: 11 }, (_, i) => `a${i}`)));
    const others = grouped!.meta[OTHERS_BAND_KEY]!;
    expect(others.name_i18n_key).toBe(OTHERS_BAND_I18N_KEY);
    expect(others.name_i18n_params).toEqual({ count: "9" });
    expect(others.color_rgb).toBe(OTHERS_BAND_COLOR_RGB);
    expect(others.member_names).toEqual(Array.from({ length: 9 }, (_, i) => `L a${11 + i}`));
    // Every folded account maps to «Others»; a kept band keeps the full plan's synthetic id.
    expect(grouped!.idToBucket(bareIds[19]!)).toBe(OTHERS_BAND_KEY);
    expect(grouped!.idToBucket(bareIds[0]!)).toBe("a0");
    const full = buildNavChartBucketPlan(root, true);
    expect(grouped!.meta.a0!.accountId).toBe(full.meta.a0!.accountId);
    expect(new Set(Object.values(grouped!.meta).map((m) => m.accountId)).size).toBe(CHART_BAND_BUDGET);
    // A flat list has nothing to open: «Sin agrupar» is the same plan.
    expect(ungrouped!.orderedKeys).toEqual(grouped!.orderedKeys);
  });

  it("ranks by peak, not by today's size, and breaks ties by slug", () => {
    const nodes = accounts(0, 14);
    const sameSize = bandsWithinBudget(nodes, () => 5);
    expect(sameSize.kept.map((n) => n.slug)).toEqual(
      [...nodes.map((n) => n.slug)].sort().slice(0, 11).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    );
    // a13 was the biggest once (sold since): it keeps its band.
    const table: Record<string, number> = Object.fromEntries(nodes.map((n, i) => [n.slug, 100 + i]));
    table.a13 = 1_000_000;
    table.a12 = 1;
    const { kept, folded } = bandsWithinBudget(nodes, peaks(table));
    expect(kept.map((n) => n.slug)).toContain("a13");
    expect(folded.map((n) => n.slug)).toEqual(["a0", "a1", "a12"].sort((a, b) => table[b]! - table[a]!));
  });

  it("a small group is unchanged", () => {
    const root = groupNode("root", accounts(0, 5));
    const { grouped } = nav(pageChartPlan(root, () => 1));
    const full = buildNavChartBucketPlan(root, true);
    expect(grouped!.orderedKeys).toEqual(full.orderedKeys);
    expect(grouped!.orderedKeys).not.toContain(OTHERS_BAND_KEY);
  });

  it("sub-groups beside loose accounts: a light sub-group folds whole into «Others»", () => {
    const gA = groupNode("gA", accounts(0, 3));
    const gB = groupNode("gB", accounts(3, 3));
    const root = groupNode("root", [gA, gB, ...accounts(6, 14)]);
    const table: Record<string, number> = { gA: 10_000, gB: 1 };
    for (let i = 6; i < 20; i++) table[`a${i}`] = 1000 - i;
    const { grouped } = nav(pageChartPlan(root, peaks(table)));
    expect(grouped!.orderedKeys).toHaveLength(CHART_BAND_BUDGET);
    expect(grouped!.orderedKeys).toContain("gA");
    expect(grouped!.orderedKeys).not.toContain("gB");
    for (const id of bareIds.slice(3, 6)) expect(grouped!.idToBucket(id)).toBe(OTHERS_BAND_KEY);
    for (const id of bareIds.slice(0, 3)) expect(grouped!.idToBucket(id)).toBe("gA");
    expect(grouped!.meta[OTHERS_BAND_KEY]!.member_names).toContain("L gB");
  });

  it("nested: «Sin agrupar» opens the heaviest sub-groups while the bands fit", () => {
    const gA = groupNode("gA", accounts(0, 5));
    const gB = groupNode("gB", accounts(5, 5));
    const gC = groupNode("gC", accounts(10, 5));
    const root = groupNode("root", [gA, gB, gC]);
    const { grouped, ungrouped } = nav(pageChartPlan(root, peaks({ gA: 1, gB: 300, gC: 200 })));
    expect(grouped!.orderedKeys).toEqual(["gA", "gB", "gC"]);
    // All open would be 15 bands: gB opens (7), then gC (11); gA stays one band.
    expect(ungrouped!.orderedKeys).toEqual(["gA", ...Array.from({ length: 10 }, (_, i) => `a${5 + i}`)]);
    expect(ungrouped!.orderedKeys).not.toContain(OTHERS_BAND_KEY);
  });

  it("nested: everything opens when it fits", () => {
    const root = groupNode("root", [groupNode("gA", accounts(0, 4)), groupNode("gB", accounts(4, 4))]);
    const { ungrouped } = nav(pageChartPlan(root, () => {
      throw new Error("no ranking needed when everything fits");
    }));
    expect(ungrouped!.orderedKeys).toEqual(Array.from({ length: 8 }, (_, i) => `a${i}`));
  });

  it("nested: plays inside plays past the budget fold at every level", () => {
    const subs = Array.from({ length: 14 }, (_, g) =>
      groupNode(`g${g}`, [groupNode(`g${g}x`, accounts(g * 2, 1)), ...accounts(g * 2 + 1, 1)])
    );
    const root = groupNode("root", subs);
    const table = Object.fromEntries(subs.map((s, g) => [s.slug, 100 - g]));
    const { grouped, ungrouped } = nav(pageChartPlan(root, peaks(table)));
    expect(grouped!.orderedKeys).toHaveLength(CHART_BAND_BUDGET);
    expect(grouped!.meta[OTHERS_BAND_KEY]!.member_names).toEqual(["L g11", "L g12", "L g13"]);
    // Already past the budget: nothing opens, «Sin agrupar» folds alike.
    expect(ungrouped!.orderedKeys).toEqual(grouped!.orderedKeys);
    // A mixed sub-group beside accounts opens into its children when «Sin agrupar» has room.
    const small = groupNode("root2", subs.slice(0, 3));
    const { ungrouped: open } = nav(pageChartPlan(small, peaks(table)));
    expect(open!.orderedKeys).toHaveLength(6);
  });
});

/** A data-defined bucket under Acciones holding 14 stored-valuation accounts. */
const UNIT_SLUG = `${PREFIX}_unit`;
const LEAF = `${PREFIX}_leaf__mark`;

describe("chart band budget: payloads", () => {
  const ids: number[] = [];
  const today = chileCalendarTodayYmd();
  const early = chileCalendarAddDays(today, -400);
  const mid = chileCalendarAddDays(today, -300);
  const agId = (slug: string): number =>
    (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;

  beforeAll(() => {
    const insAg = db.prepare(`INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (?, ?, ?, ?)`);
    insAg.run(UNIT_SLUG, "Vitest CBB", 99, agId("brokerage_acciones"));
    insAg.run(LEAF, "Vitest CBB leaf", 99, agId(UNIT_SLUG));
    const insAcc = db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, ?, ?)`);
    const val = db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`);
    for (let i = 0; i < 14; i++) {
      const id = Number(insAcc.run(agId(LEAF), `${PREFIX} stock ${i}`, `${NOTE}|stock|${i}`).lastInsertRowid);
      ids.push(id);
      val.run(id, mid, (i + 1) * 1_000_000);
    }
    // Stock 0 is the smallest today but was the biggest a year ago: its peak keeps its band.
    val.run(ids[0]!, early, 9_000_000_000);
    db.prepare(
      `INSERT INTO portfolio_groups (
         parent_id, slug, label, sort_order, route_path, active_prefix, api_group, api_subgroup,
         asset_group_slug, sidebar_section, group_kind, kind_slug
       )
       SELECT id, ?, 'Vitest CBB', 26, ?, ?, 'brokerage', ?, ?, 'nested', 'bucket', ?
       FROM portfolio_groups WHERE slug = 'brokerage_acciones'`
    ).run(
      UNIT_SLUG,
      `/inversiones/brokerage/acciones/${PREFIX}`,
      `/inversiones/brokerage/acciones/${PREFIX}`,
      UNIT_SLUG,
      UNIT_SLUG,
      UNIT_SLUG
    );
    for (const id of ids) placeAccount(id);
    clearAggregationCache();
  });

  afterAll(() => {
    const mine = `SELECT id FROM accounts WHERE import_key LIKE '${NOTE}|stock|%'`;
    db.prepare(`DELETE FROM valuations WHERE account_id IN (${mine})`).run();
    db.prepare(`UPDATE accounts SET primary_portfolio_group_id = NULL WHERE id IN (${mine})`).run();
    db.prepare(`DELETE FROM portfolio_groups WHERE slug = ?`).run(UNIT_SLUG);
    db.prepare(`DELETE FROM accounts WHERE id IN (${mine})`).run();
    db.prepare(`DELETE FROM asset_groups WHERE slug = ?`).run(LEAF);
    db.prepare(`DELETE FROM asset_groups WHERE slug = ?`).run(UNIT_SLUG);
    clearAggregationCache();
  });

  it("folds by peak, and the sidebar skeleton states the same bands", () => {
    const node = getNavChartGroupNodeBySlug(UNIT_SLUG)!;
    const { grouped } = nav(pageChartPlan(node));
    expect(grouped!.orderedKeys).toHaveLength(CHART_BAND_BUDGET);
    // Kept: stock 0 (peak) and stocks 4..13; folded: stocks 1..3, heaviest first.
    expect(grouped!.idToBucket(ids[0]!)).not.toBe(OTHERS_BAND_KEY);
    for (const id of ids.slice(1, 4)) expect(grouped!.idToBucket(id)).toBe(OTHERS_BAND_KEY);
    expect(grouped!.meta[OTHERS_BAND_KEY]!.member_names).toEqual([3, 2, 1].map((i) => `${PREFIX} stock ${i}`));
    const dto = chartBucketsDtoForNavNode(node)!;
    expect(dto.grouped!.map((b) => b.account_id)).toEqual(grouped!.orderedKeys.map((k) => grouped!.meta[k]!.accountId));
    expect(dto.grouped!.at(-1)).toMatchObject({
      name_i18n_key: OTHERS_BAND_I18N_KEY,
      name_i18n_params: { count: "3" },
      color_rgb: OTHERS_BAND_COLOR_RGB,
    });
  });

  it("valuation bands add up to the member lines and to today's Total, «Others» included", () => {
    type Line = { dataKey: string; account_id: number; valueSeriesType: string; member_names?: string[] };
    type Block = { accounts: Line[]; points: Record<string, unknown>[] };
    const ts = getGroupValuationTimeseries(UNIT_SLUG, "clp", undefined, { groupedBlocks: true }) as {
      accounts_in_group: Block;
      nav_grouped_blocks?: { grouped?: Block };
      nav_grouped_proportional?: { series: { dataKey: string; name_i18n_key?: string | null; member_names?: string[] }[] };
    };
    const block = ts.nav_grouped_blocks!.grouped!;
    const bands = block.accounts.filter((a) => a.valueSeriesType === "data" && a.dataKey !== "__group_val_total");
    expect(bands).toHaveLength(CHART_BAND_BUDGET);
    expect(bands.at(-1)!.member_names).toHaveLength(3);
    const num = (v: unknown): number => (typeof v === "number" ? v : 0);
    const memberKeys = ids.map(String);
    expect(block.points).toHaveLength(ts.accounts_in_group.points.length);
    block.points.forEach((p, i) => {
      const raw = ts.accounts_in_group.points[i]!;
      const bandSum = bands.reduce((s, b) => s + num(p[b.dataKey]), 0);
      expect(bandSum).toBeCloseTo(memberKeys.reduce((s, k) => s + num(raw[k]), 0), 4);
    });
    const last = block.points.at(-1)!;
    expect(bands.reduce((s, b) => s + num(last[b.dataKey]), 0)).toBeCloseTo(num(last.__group_val_total), 4);
    const shares = ts.nav_grouped_proportional!.series;
    expect(shares).toHaveLength(CHART_BAND_BUDGET);
    expect(shares.at(-1)).toMatchObject({ name_i18n_key: OTHERS_BAND_I18N_KEY });
  });

  it("P/L bars add up to the month's Δ, «Others» included", () => {
    const pl = getGroupMonthlyPlSeries(UNIT_SLUG, "clp", { groupedBlocks: true });
    const bars = pl.nav_grouped_bars!.grouped!;
    expect(bars.bar_accounts).toHaveLength(CHART_BAND_BUDGET);
    expect(bars.bar_accounts.at(-1)).toMatchObject({ name_i18n_params: { count: "3" }, color_rgb: OTHERS_BAND_COLOR_RGB });
    for (const p of bars.points) {
      const sum = bars.bar_accounts.reduce((s, b) => s + (typeof p[b.bar_data_key] === "number" ? (p[b.bar_data_key] as number) : 0), 0);
      expect(sum).toBeCloseTo(Number(p.delta_total), 4);
    }
  });
});
