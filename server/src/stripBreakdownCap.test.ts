import { describe, expect, it } from "vitest";
import { STRIP_BREAKDOWN_MAX_LINES } from "nw-tracker-contracts/dto/apiConstants";
import { buildNavCardMetricsBySlug } from "./dashboardNavCardMetrics.js";
import type { NavTreeNodeDto } from "./navTree.js";
import { capStripBlocks, stripBlockSources, stripNestedLists } from "./stripBreakdownCap.js";
import { dualRow, rowIn } from "./test/navCardDual.js";

function navNode(partial: Partial<NavTreeNodeDto> & { slug: string }): NavTreeNodeDto {
  return {
    node_id: `test-${partial.slug}`,
    label: partial.slug,
    label_i18n_key: null,
    route_path: `/${partial.slug}`,
    active_prefix: null,
    nav_end: false,
    show_leaf_hyphen: true,
    account_id: null,
    portfolio_group_id: 1,
    expense_account_id: null,
    expense_account_slug: null,
    asset_group_slug: null,
    api_group: "brokerage",
    api_subgroup: null,
    color_rgb: null,
    color: null,
    kind_slug: null,
    dashboard_bucket_slug: null,
    exclude_from_parent_total: false,
    investment_glance: false,
    cash_glance: false,
    group_kind: "bucket",
    children: [],
    ...partial,
  };
}

function leaf(id: number, extra: Partial<NavTreeNodeDto> = {}): NavTreeNodeDto {
  return navNode({
    slug: `acc-${id}`,
    account_id: id,
    portfolio_group_id: null,
    api_group: null,
    route_path: `/account/${id}`,
    ...extra,
  });
}

function row(id: number, value: number | null, extra: Record<string, unknown> = {}) {
  return rowIn(dualRow({ account_id: id, current_value_clp: value, ...extra }), "clp");
}

function build(root: NavTreeNodeDto, rows: ReturnType<typeof row>[]) {
  return buildNavCardMetricsBySlug({
    navRoots: [root],
    rows,
    bucketTotals: { buckets: { real_estate: 0, retirement: 0, brokerage: 0, cash_eqs: 0 } },
    unit: "clp",
  });
}

const cardOf = (children: NavTreeNodeDto[]) => navNode({ slug: "stocks", children });

describe("capStripBlocks", () => {
  const sum = (v: readonly (number | null)[]) => v.reduce<number>((a, b) => a + (b ?? 0), 0);

  it("leaves a card whose blocks fit alone", () => {
    const blocks = Array.from({ length: STRIP_BREAKDOWN_MAX_LINES }, (_, i) => ({ key: `a:${i}`, value: i }));
    expect(capStripBlocks(blocks, sum)).toBeNull();
  });

  it("keeps MAX − 1 heaviest, ranks a missing value last and ties by order", () => {
    const blocks = [
      { key: "a:1", value: 5 },
      { key: "a:2", value: null },
      { key: "a:3", value: 5 },
      { key: "a:4", value: 9 },
      { key: "a:5", value: 1 },
      { key: "a:6", value: 7 },
      { key: "a:7", value: 3 },
    ];
    expect(capStripBlocks(blocks, sum)).toEqual({
      shown: ["a:4", "a:6", "a:1", "a:3", "a:7"],
      hidden: ["a:5", "a:2"],
      hidden_value: 1,
    });
  });
});

describe("breakdown_cap on a card's metrics", () => {
  it("is absent while the blocks fit", () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const out = build(cardOf(ids.map((i) => leaf(i))), ids.map((i) => row(i, i * 100)));
    expect(out.stocks!.breakdown_cap).toBeUndefined();
  });

  it("past the cap names the heaviest five and sums the rest from the server's rows", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8];
    const out = build(cardOf(ids.map((i) => leaf(i))), ids.map((i) => row(i, i * 100)));
    expect(out.stocks!.breakdown_cap).toEqual({
      shown: ["a:8", "a:7", "a:6", "a:5", "a:4"],
      hidden: ["a:3", "a:2", "a:1"],
      hidden_value: 600,
    });
  });

  it("does not count accounts the card does not list (zero balance, chart-inactive, out of totals)", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const rows = ids.map((i) => {
      if (i === 9) return row(i, 0);
      if (i === 10) return row(i, 900, { chart_inactive: true });
      if (i === 8) return row(i, 800, { exclude_from_group_totals: 1 });
      return row(i, i * 100);
    });
    const cap = build(cardOf(ids.map((i) => leaf(i))), rows).stocks!.breakdown_cap!;
    expect(cap.shown).toEqual(["a:7", "a:6", "a:5", "a:4", "a:3"]);
    expect(cap.hidden).toEqual(["a:2", "a:1"]);
    expect(cap.hidden_value).toBe(300);
  });

  it("a sub-group is one block by its members' balance, beside loose accounts", () => {
    const sub = navNode({ slug: "ipsa", children: [leaf(20), leaf(21)] });
    const loose = [1, 2, 3, 4, 5, 6, 7].map((i) => leaf(i));
    const rows = [
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => row(i, i * 10)),
      row(20, 300),
      row(21, 200),
    ];
    const cap = build(cardOf([sub, ...loose]), rows).stocks!.breakdown_cap!;
    // ipsa = 500 outweighs every account; the two lightest accounts fall into the tail.
    expect(cap.shown).toEqual(["g:ipsa", "a:7", "a:6", "a:5", "a:4"]);
    expect(cap.hidden).toEqual(["a:3", "a:2", "a:1"]);
    expect(cap.hidden_value).toBe(60);
  });

  it("a real-estate card caps its properties, not its loans", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7];
    const node = navNode({ slug: "real_estate", asset_group_slug: "real_estate", children: ids.map((i) => leaf(i)) });
    const rows = ids.map((i) => row(i, i * 1000, { group_slug: "real_estate" }));
    const cap = build(node, rows).real_estate!.breakdown_cap!;
    expect(cap.shown).toEqual(["a:7", "a:6", "a:5", "a:4", "a:3"]);
    expect(cap.hidden_value).toBe(3000);
  });

  it("the Pasivos root draws two kinds and is never capped", () => {
    const node = navNode({ slug: "liabilities", group_kind: "liability_group", children: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => leaf(i)) });
    expect(stripBlockSources(node).length).toBeGreaterThan(0);
    const out = build(node, [1, 2, 3, 4, 5, 6, 7, 8].map((i) => row(i, i * 100)));
    expect(out.liabilities!.breakdown_cap).toBeUndefined();
  });

  it("chart-inactive nav nodes are no blocks (the sidebar leaves them out)", () => {
    const kids = [1, 2, 3, 4, 5, 6, 7].map((i) => leaf(i, i === 7 ? { chart_inactive: true } : {}));
    expect(stripBlockSources(cardOf(kids)).map((s) => s.key)).toEqual(["a:1", "a:2", "a:3", "a:4", "a:5", "a:6"]);
  });
});

describe("breakdown_nested_caps: the lines under a head line", () => {
  const big = (n: number) => navNode({ slug: "big", children: Array.from({ length: n }, (_, i) => leaf(i + 1)) });
  const small = () => navNode({ slug: "small", children: [leaf(50), leaf(51)] });
  const rowsFor = (n: number) => [
    ...Array.from({ length: n }, (_, i) => row(i + 1, (i + 1) * 100)),
    row(50, 5),
    row(51, 6),
  ];

  it("caps a group's accounts at the same size, keyed by the group's slug", () => {
    const out = build(cardOf([big(9), small()]), rowsFor(9)).stocks!;
    expect(out.breakdown_cap).toBeUndefined();
    expect(out.breakdown_nested_caps).toEqual({
      big: { shown: ["a:9", "a:8", "a:7", "a:6", "a:5"], hidden: ["a:4", "a:3", "a:2", "a:1"], hidden_value: 1000 },
    });
  });

  it("states no nested cap while every list fits", () => {
    expect(build(cardOf([big(6), small()]), rowsFor(6)).stocks!.breakdown_nested_caps).toBeUndefined();
  });

  it("caps at every depth: inner groups of a block, and the accounts of one inner group", () => {
    const inner = Array.from({ length: 7 }, (_, i) =>
      navNode({ slug: `g${i + 1}`, children: [leaf(100 + i)] })
    );
    inner[0] = navNode({ slug: "g1", children: Array.from({ length: 8 }, (_, i) => leaf(200 + i)) });
    const outer = navNode({ slug: "outer", children: inner });
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => row(200 + i, (i + 1) * 10)),
      ...Array.from({ length: 6 }, (_, i) => row(101 + i, (i + 2) * 1000)),
      row(50, 1),
      row(51, 1),
    ];
    const out = build(cardOf([outer, small()]), rows).stocks!;
    const caps = out.breakdown_nested_caps!;
    // g1 holds 8 accounts (members 360); g2..g7 one account each (2000..7000).
    expect(caps.outer!.shown).toEqual(["g:g7", "g:g6", "g:g5", "g:g4", "g:g3"]);
    expect(caps.outer!.hidden).toEqual(["g:g2", "g:g1"]);
    expect(caps.outer!.hidden_value).toBe(2360);
    expect(caps.g1!.shown).toEqual(["a:207", "a:206", "a:205", "a:204", "a:203"]);
    expect(caps.g1!.hidden_value).toBe(60);
  });

  it("a sub-group beside accounts heads its own list, on the card's first level and one deeper", () => {
    const sub = () => navNode({ slug: "ipsa", children: Array.from({ length: 9 }, (_, i) => leaf(300 + i)) });
    const ipsaKeys = Array.from({ length: 9 }, (_, i) => `a:${300 + i}`);
    // On the card's first level: its block opens into its accounts.
    const top = stripNestedLists(cardOf([sub(), leaf(1), leaf(2)]));
    expect(top.map((l) => [l.parentSlug, l.sources.map((x) => x.key)])).toEqual([["ipsa", ipsaKeys]]);
    // One level deeper (beside the accounts of a block): it opens there too.
    const acciones = navNode({ slug: "acciones", children: [sub(), leaf(1), leaf(2)] });
    const deep = stripNestedLists(cardOf([acciones, small()]));
    expect(deep.map((l) => [l.parentSlug, l.sources.map((x) => x.key)])).toEqual([
      ["acciones", ["g:ipsa", "a:1", "a:2"]],
      ["ipsa", ipsaKeys],
      ["small", ["a:50", "a:51"]],
    ]);
  });
});
