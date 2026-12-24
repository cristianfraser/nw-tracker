import { describe, expect, it } from "vitest";
import type { NavTreeNodeDto } from "./navTree.js";
import { apportionToCoin } from "./coinApportionment.js";
import { buildNavValueMap as buildNavValueMapInUnit, type NavValueMapNodeDto as NavValueMapDto } from "./navValueMap.js";
import {
  dualBuildNavValueMap as buildNavValueMap,
  dualRow,
  rowIn,
  type DualProxyBreakdown as ProxyBasketBreakdown,
  type DualRow as CardMetricsAccountRow,
  type DualValueMapNode as NavValueMapNodeDto,
} from "./test/navCardDual.js";

type ProxyHoldingBreakdown = ProxyBasketBreakdown["holdings"][number];

function row(partial: Partial<CardMetricsAccountRow> & { account_id: number }): CardMetricsAccountRow {
  return dualRow(partial);
}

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
    api_group: null,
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

const acc = (id: number) =>
  navNode({ slug: `account_${id}`, account_id: id, portfolio_group_id: null, route_path: `/account/${id}` });

function leaves(n: NavValueMapNodeDto): NavValueMapNodeDto[] {
  return n.children ? n.children.flatMap(leaves) : [n];
}

describe("buildNavValueMap", () => {
  const tree = navNode({
    slug: "net_worth",
    children: [
      navNode({ slug: "real_estate", children: [acc(1)] }),
      navNode({
        slug: "brokerage_hub",
        group_kind: "nav_bucket",
        children: [
          // mixed group: accounts beside sub-buckets
          navNode({
            slug: "acciones",
            children: [acc(2), acc(3), navNode({ slug: "ipsa", children: [acc(4), acc(5)] })],
          }),
          navNode({ slug: "crypto", children: [acc(6)] }),
          navNode({ slug: "empty_group", children: [acc(7)] }),
        ],
      }),
      navNode({ slug: "liabilities", group_kind: "liability_group", children: [acc(8)] }),
      navNode({ slug: "ref", group_kind: "reference", children: [] }),
    ],
  });
  const rows = [
    row({ account_id: 1, current_value_clp: 1000, current_value_usd: 1, delta_day_clp: 10, prior_day_close_clp: 990, deposits_day_clp: 0 }),
    row({ account_id: 2, current_value_clp: 300, current_value_usd: 0.3, delta_day_clp: -3, prior_day_close_clp: 303, deposits_day_clp: 0 }),
    row({ account_id: 3, current_value_clp: -50, delta_day_clp: -1 }), // negative: dropped
    row({ account_id: 4, current_value_clp: 200, current_value_usd: 0.2, delta_day_clp: 2, prior_day_close_clp: 198, deposits_day_clp: 0 }),
    row({ account_id: 5, current_value_clp: 100, current_value_usd: 0.1, delta_day_clp: 1, prior_day_close_clp: 99, deposits_day_clp: 0 }),
    row({ account_id: 6, current_value_clp: 150, delta_day_clp: 0, prior_day_close_clp: 150, deposits_day_clp: 0 }),
    row({ account_id: 7, current_value_clp: 0 }), // empty group: dropped
    row({ account_id: 8, current_value_clp: 5000 }), // liabilities: not in the map
  ];
  const linkedCreditCards = { clp: 0, usd: 0 };

  it("frames hold group children; leaf groups are tiles; mixed groups show their accounts", () => {
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards });
    expect(root.frame).toBe(true);
    expect(root.children!.map((c) => c.slug).sort()).toEqual(["brokerage_hub", "real_estate"]);
    const hub = root.children!.find((c) => c.slug === "brokerage_hub")!;
    expect(hub.frame).toBe(true);
    const acciones = hub.children!.find((c) => c.slug === "acciones")!;
    expect(acciones.frame).toBe(true);
    expect(acciones.children!.map((c) => c.slug).sort()).toEqual(["account_2", "account_3", "ipsa"]);
    const ipsa = acciones.children!.find((c) => c.slug === "ipsa")!;
    expect(ipsa.frame).toBe(false);
    expect(ipsa.children).toBeUndefined(); // accounts inside a leaf group are not shown
    expect(ipsa.value_clp).toBe(300);
    // beside accounts it is a group like any other: it carries its accounts to open into
    expect(ipsa.leaf_accounts!.map((c) => c.slug).sort()).toEqual(["account_4", "account_5"]);
    // a leaf group is a tile that carries its accounts, for the page whose first level it is
    const crypto = hub.children!.find((c) => c.slug === "crypto")!;
    expect(crypto.frame).toBe(false);
    expect(crypto.children).toBeUndefined();
    expect(crypto.leaf_accounts!.map((c) => c.slug)).toEqual(["account_6"]);
    const re = root.children!.find((c) => c.slug === "real_estate")!;
    expect(re.frame).toBe(false);
    expect(re.leaf_accounts!.map((c) => c.slug)).toEqual(["account_1"]);
    expect(re.value_clp).toBe(1000);
  });

  it("leaves out what is worth 0, draws a negative account as a debt, leaves liabilities out, no double counting", () => {
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards });
    const slugs = leaves(root).map((l) => l.slug);
    expect(slugs).not.toContain("empty_group");
    expect(slugs).not.toContain("liabilities");
    expect(new Set(slugs).size).toBe(slugs.length);
    // the −50 account is a part of its positive frame, and the tiles add up to the root
    expect(slugs).toContain("account_3");
    expect(root.value_clp).toBe(1000 + 300 - 50 + 300 + 150);
    expect(leaves(root).reduce((s, l) => s + l.value_clp!, 0)).toBe(root.value_clp);
    const acciones = root.children!.find((c) => c.slug === "brokerage_hub")!.children!.find((c) => c.slug === "acciones")!;
    expect(acciones.value_clp).toBe(300 - 50 + 300);
    // largest first, by what each nets to
    expect(acciones.children!.map((c) => c.slug)).toEqual(["account_2", "ipsa", "account_3"]);
    expect(root.value_usd).toBeNull(); // account 6 has no usd value
  });

  it("colours by the node's own flow-adjusted % and carries the period P/L", () => {
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards });
    const a2 = leaves(root).find((l) => l.slug === "account_2")!;
    expect(a2.pct.day.clp).toBeCloseTo(-3 / 303, 10);
    expect(a2.pl.day.clp).toBe(-3);
    const ipsa = leaves(root).find((l) => l.slug === "ipsa")!;
    expect(ipsa.pct.day.clp).toBeCloseTo(3 / 297, 10);
    expect(ipsa.pl.day.clp).toBe(3);
  });

  describe("debts where they are netted", () => {
    const cashBucket = (savings: NavTreeNodeDto[], checkingAccounts: NavTreeNodeDto[]) =>
      navNode({
        slug: "cash_eqs",
        group_kind: "nav_bucket",
        dashboard_bucket_slug: "cash_eqs",
        children: [
          navNode({ slug: "cash_savings", asset_group_slug: "cash_eqs__cash_savings", children: savings }),
          navNode({ slug: "checking_accounts", children: checkingAccounts }),
        ],
      });
    const cashRow = (id: number, clp: number, usd: number) =>
      row({ account_id: id, current_value_clp: clp, current_value_usd: usd, bucket_slug: "cash_eqs__b", dashboard_bucket_slug: "cash_eqs" });
    const cashOnly = navNode({ slug: "net_worth", children: [cashBucket([acc(21)], [acc(22)])] });
    const held = [cashRow(21, 1000, 1), cashRow(22, 500, 0.5)];
    const slugsOf = (n: NavValueMapNodeDto) => n.children!.map((c) => c.slug);

    it("cash above the cards: the bucket is what it nets to, holdings and the cards' debt inside", () => {
      const root = buildNavValueMap({ navRoot: cashOnly, rows: held, linkedCreditCards: { clp: 400, usd: 0.4 } });
      const cash = root.children![0]!;
      expect(cash.value_clp).toBe(1100); // = Σ accounts − linked cards, the card's own value
      expect(cash.value_usd).toBeCloseTo(1.1, 10);
      // the groups under the netting bucket stay raw, as their own cards are
      expect(slugsOf(cash)).toEqual(["cash_savings", "checking_accounts", "debt_linked_cards"]);
      expect(cash.children!.map((c) => c.value_clp)).toEqual([1000, 500, -400]);
      expect(cash.children![2]!).toMatchObject({ kind: "debt", label_i18n_key: "valueMap.linkedCards", route_path: "/cash_eqs", frame: false });
      expect(cash.children![2]!.pct.day.clp).toBeNull();
    });

    it("no cards owed: an all-holdings bucket, no debt tile", () => {
      const root = buildNavValueMap({ navRoot: cashOnly, rows: held, linkedCreditCards: { clp: 0, usd: 0 } });
      expect(slugsOf(root.children![0]!)).toEqual(["cash_savings", "checking_accounts"]);
      expect(root.value_clp).toBe(1500);
    });

    it("cards above the cash: the bucket keeps its frame at what is left to pay, with only the debt inside", () => {
      const navRoot = navNode({ slug: "net_worth", children: [cashOnly.children[0]!, navNode({ slug: "real_estate", children: [acc(23)] })] });
      const root = buildNavValueMap({
        navRoot,
        rows: [...held, row({ account_id: 23, current_value_clp: 5000, current_value_usd: 5 })],
        linkedCreditCards: { clp: 2000, usd: 2 },
      });
      expect(root.value_clp).toBe(5000 + 1500 - 2000);
      expect(slugsOf(root)).toEqual(["real_estate", "cash_eqs"]);
      const cash = root.children![1]!;
      expect(cash.value_clp).toBe(-500);
      expect(slugsOf(cash)).toEqual(["debt_linked_cards"]);
      expect(cash.children![0]!.value_clp).toBe(-2000);
    });

    it("cards equal to the cash: the bucket nets to 0 and is left out, still counted", () => {
      const navRoot = navNode({ slug: "net_worth", children: [cashOnly.children[0]!, navNode({ slug: "real_estate", children: [acc(23)] })] });
      const root = buildNavValueMap({
        navRoot,
        rows: [...held, row({ account_id: 23, current_value_clp: 5000, current_value_usd: 5 })],
        linkedCreditCards: { clp: 1500, usd: 1.5 },
      });
      expect(slugsOf(root)).toEqual(["real_estate"]);
      expect(root.value_clp).toBe(5000);
    });

    it("a property with a loan: its tile is equity plus what the loan owes, the loan's debt beside it", () => {
      const navRoot = navNode({ slug: "net_worth", children: [navNode({ slug: "real_estate", children: [acc(41)] })] });
      const loans = new Map([[41, { account_id: 42, label: "Synthetic loan", label_i18n_key: null, route_path: "/account/42" }]]);
      const root = buildNavValueMapInUnit({
        navRoot,
        rows: [
          rowIn(row({ account_id: 41, current_value_clp: 6000, current_value_usd: 6 }), "clp"),
          rowIn(row({ account_id: 42, current_value_clp: 4000, current_value_usd: 4 }), "clp"),
        ],
        linkedCreditCards: { clp: 0, value: 0 },
        loans,
        unit: "clp",
      });
      const realEstate = root.children![0]!;
      expect(realEstate.value).toBe(6000); // the equity, as the property's card
      expect(realEstate.leaf_accounts!.map((a) => [a.slug, a.kind, a.value])).toEqual([
        ["account_41", "account", 10000],
        ["debt_account_42", "debt", -4000],
      ]);
      expect(realEstate.leaf_accounts![1]!).toMatchObject({ account_id: 42, label: "Synthetic loan", route_path: "/account/42" });
      expect(root.value).toBe(6000);
    });

    it("a loan that owes nothing, or none on record: the property is one tile at its equity", () => {
      const navRoot = navNode({ slug: "net_worth", children: [navNode({ slug: "real_estate", children: [acc(41)] })] });
      const rowsIn = [
        rowIn(row({ account_id: 41, current_value_clp: 6000, current_value_usd: 6 }), "clp"),
        rowIn(row({ account_id: 42, current_value_clp: 0, current_value_usd: 0 }), "clp"),
      ];
      const loans = new Map([[41, { account_id: 42, label: "Synthetic loan", label_i18n_key: null, route_path: "/account/42" }]]);
      for (const l of [loans, undefined]) {
        const root = buildNavValueMapInUnit({ navRoot, rows: rowsIn, linkedCreditCards: { clp: 0, value: 0 }, loans: l, unit: "clp" });
        expect(root.children![0]!.leaf_accounts!.map((a) => [a.slug, a.value])).toEqual([["account_41", 6000]]);
      }
    });

    it("a map rooted under the netting bucket stays raw; rooted at the declaring group with none above, it nets", () => {
      const savings = navNode({ slug: "cash_savings", asset_group_slug: "cash_eqs__cash_savings", children: [acc(21)] });
      const input = { navRoot: savings, rows: [rowIn(cashRow(21, 1000, 1), "clp")], linkedCreditCards: { clp: 400, value: 400 }, unit: "clp" as const };
      const under = buildNavValueMapInUnit({ ...input, nettedAbove: true });
      expect(under.value).toBe(1000);
      expect(under.leaf_accounts!.map((a) => a.slug)).toEqual(["account_21"]);
      const own = buildNavValueMapInUnit(input);
      expect(own.value).toBe(600);
      expect(own.leaf_accounts!.map((a) => [a.slug, a.value])).toEqual([["account_21", 1000], ["debt_linked_cards", -400]]);
    });
  });

  describe("a root that is not worth more than 0", () => {
    const cashBucket = (accounts: NavTreeNodeDto[]) =>
      navNode({
        slug: "cash_eqs",
        group_kind: "nav_bucket",
        dashboard_bucket_slug: "cash_eqs",
        children: [
          navNode({ slug: "cash_savings", asset_group_slug: "cash_eqs__cash_savings", children: [] }),
          navNode({ slug: "checking_accounts", children: accounts }),
        ],
      });
    const checking = (clp: number, usd: number) =>
      row({ account_id: 31, current_value_clp: clp, current_value_usd: usd, bucket_slug: "cash_eqs__b", dashboard_bucket_slug: "cash_eqs" });
    const debtsOnly = navNode({ slug: "net_worth", children: [cashBucket([acc(31)])] });

    it("only debts: the root keeps its negative value and draws the debt, not the holdings it spent", () => {
      // 100 in checking, 500 owed on the linked cards: the fresh install with cards and a bank account.
      const root = buildNavValueMap({ navRoot: debtsOnly, rows: [checking(100, 0.1)], linkedCreditCards: { clp: 500, usd: 0.5 } });
      expect(root).toMatchObject({ slug: "net_worth", frame: true, value_clp: -400 });
      expect(root.value_usd).toBeCloseTo(-0.4, 10);
      expect(root.empty).toBeUndefined();
      expect(root.children!.map((c) => [c.slug, c.value_clp])).toEqual([["cash_eqs", -400]]);
      expect(root.children![0]!.children!.map((c) => [c.slug, c.value_clp])).toEqual([["debt_linked_cards", -500]]);
    });

    it("exactly zero: what is held and what is owed cancel, nothing is drawn and it says so", () => {
      const root = buildNavValueMap({ navRoot: debtsOnly, rows: [checking(500, 0.5)], linkedCreditCards: { clp: 500, usd: 0.5 } });
      expect(root).toMatchObject({ value_clp: 0, value_usd: 0, children: [], empty: "nets_to_zero" });
    });

    it("assets smaller than the debts: under a negative total only the debts are drawn", () => {
      const navRoot = navNode({
        slug: "net_worth",
        children: [cashBucket([acc(31)]), navNode({ slug: "brokerage", children: [acc(32), acc(33)] })],
      });
      const root = buildNavValueMap({
        navRoot,
        rows: [
          checking(100, 0.1),
          row({ account_id: 32, current_value_clp: 250, current_value_usd: 0.25 }),
          row({ account_id: 33, current_value_clp: 50, current_value_usd: 0.05 }),
        ],
        linkedCreditCards: { clp: 900, usd: 0.9 },
      });
      expect(root.value_clp).toBe(100 - 900 + 300);
      expect(root.empty).toBeUndefined();
      expect(root.children!.map((c) => [c.slug, c.value_clp])).toEqual([["cash_eqs", -800]]);
    });

    it("no account under it has a value: no value, and it says so", () => {
      const navRoot = navNode({ slug: "net_worth", children: [navNode({ slug: "brokerage", children: [acc(32)] })] });
      const root = buildNavValueMap({ navRoot, rows: [], linkedCreditCards: { clp: 0, usd: 0 } });
      expect(root).toMatchObject({ value_clp: null, value_usd: null, children: [], empty: "no_value" });
    });

    it("an empty database: the netting bucket reads 0, and there is nothing valued to draw", () => {
      const root = buildNavValueMap({ navRoot: debtsOnly, rows: [], linkedCreditCards: { clp: 0, usd: 0 } });
      expect(root).toMatchObject({ value_clp: 0, children: [], empty: "no_value" });
    });

    it("a root worth more than 0 carries no `empty`", () => {
      expect(buildNavValueMap({ navRoot: tree, rows, linkedCreditCards }).empty).toBeUndefined();
    });

    it("a value that is not a number still throws", () => {
      expect(() =>
        buildNavValueMapInUnit({
          navRoot: debtsOnly,
          rows: [rowIn(checking(100, 0.1), "clp")],
          linkedCreditCards: { clp: Number.NaN, value: Number.NaN },
          unit: "clp",
        })
      ).toThrow();
    });
  });

  it("excluded-from-totals accounts are not tiles", () => {
    const out = buildNavValueMap({
      navRoot: tree,
      rows: rows.map((r) => (r.account_id === 1 ? { ...r, exclude_from_group_totals: 1 } : r)),
      linkedCreditCards,
    });
    expect(leaves(out).map((l) => l.slug)).not.toContain("real_estate");
  });
});

describe("buildNavValueMap in coins — frames add up to what is inside, buckets are the headline's cards", () => {
  // Dollar values with fractions of a cent; the headline's bucket cards are apportioned from the
  // same exact sums, as `buildDashboardBucketValueTotalsInUnit` does.
  const tree = navNode({
    slug: "net_worth",
    children: [
      navNode({ slug: "real_estate", dashboard_bucket_slug: "real_estate", children: [acc(31)] }),
      navNode({
        slug: "investments",
        group_kind: "nav_bucket",
        children: [
          navNode({ slug: "retirement", dashboard_bucket_slug: "retirement", children: [acc(32), acc(33)] }),
          navNode({
            slug: "brokerage",
            dashboard_bucket_slug: "brokerage",
            children: [
              navNode({ slug: "stocks", children: [acc(34), acc(35)] }),
              navNode({ slug: "funds", children: [acc(36)] }),
              navNode({ slug: "nothing_yet", children: [acc(39)] }),
            ],
          }),
        ],
      }),
      navNode({
        slug: "cash_eqs",
        group_kind: "nav_bucket",
        dashboard_bucket_slug: "cash_eqs",
        children: [
          navNode({ slug: "cash_savings", asset_group_slug: "cash_eqs__cash_savings", children: [acc(37)] }),
          navNode({ slug: "checking_accounts", children: [acc(38)] }),
        ],
      }),
    ],
  });
  const usd = (id: number, value: number) =>
    rowIn(row({ account_id: id, current_value_clp: value * 1000, current_value_usd: value }), "usd");
  const rows = [
    usd(31, 1000.004),
    usd(32, 200.006),
    usd(33, 300.006),
    usd(34, 50.003),
    usd(35, 60.004),
    usd(36, 70.004),
    usd(37, 500.006),
    usd(38, 90.003),
    // account 39 has no row: its group has no value at all (absent, not zero)
  ];
  const cardsOwed = 120.007;
  const exact = {
    real_estate: 1000.004,
    retirement: 200.006 + 300.006,
    brokerage: 50.003 + 60.004 + 70.004,
    cash_eqs: 500.006 + 90.003 - cardsOwed,
  };
  const headline = apportionToCoin(Object.values(exact), "usd");
  const headlineBuckets = Object.fromEntries(Object.keys(exact).map((slug, i) => [slug, headline.parts[i]!]));
  const cents = (v: number | null) => Math.round(v! * 100);
  const child = (n: NavValueMapDto, slug: string) => n.children!.find((c) => c.slug === slug)!;
  const map = () =>
    buildNavValueMapInUnit({
      navRoot: tree,
      rows,
      linkedCreditCards: { clp: cardsOwed * 1000, value: cardsOwed },
      headlineBuckets,
      unit: "usd",
    });

  it("every value is whole cents and the root is the headline's net worth", () => {
    const root = map();
    const all: NavValueMapDto[] = [];
    const walk = (n: NavValueMapDto) => {
      all.push(n);
      (n.children ?? []).forEach(walk);
      (n.leaf_accounts ?? []).forEach(walk);
    };
    walk(root);
    for (const n of all) expect(Math.abs(n.value! * 100 - cents(n.value)), n.slug).toBeLessThan(1e-6);
    expect(root.value).toBe(headline.total);
  });

  it("each bucket frame is its headline card, and a hub is the sum of its buckets", () => {
    const root = map();
    const hub = child(root, "investments");
    expect(child(root, "real_estate").value).toBe(headlineBuckets.real_estate);
    expect(child(root, "cash_eqs").value).toBe(headlineBuckets.cash_eqs);
    expect(child(hub, "retirement").value).toBe(headlineBuckets.retirement);
    expect(child(hub, "brokerage").value).toBe(headlineBuckets.brokerage);
    expect(cents(hub.value)).toBe(cents(headlineBuckets.retirement!) + cents(headlineBuckets.brokerage!));
    expect(root.children!.reduce((s, c) => s + cents(c.value), 0)).toBe(cents(root.value));
  });

  it("a frame's children and a leaf's accounts add up to it exactly; an absent group takes no share", () => {
    const root = map();
    const brokerage = child(child(root, "investments"), "brokerage");
    // `nothing_yet` has no account with a value: absent, hidden, and no cent goes to it.
    expect(brokerage.children!.map((c) => c.slug).sort()).toEqual(["funds", "stocks"]);
    expect(brokerage.children!.reduce((s, c) => s + cents(c.value), 0)).toBe(cents(brokerage.value));
    const stocks = child(brokerage, "stocks");
    expect(stocks.leaf_accounts!.reduce((s, a) => s + cents(a.value), 0)).toBe(cents(stocks.value));
    const retirement = child(child(root, "investments"), "retirement");
    expect(retirement.leaf_accounts!.reduce((s, a) => s + cents(a.value), 0)).toBe(cents(retirement.value));
    // Independent rounding would have printed 200.01 + 300.01 under a 500.01 card.
    expect(cents(retirement.value)).toBe(50001);
  });

  it("the cards' debt is a part of the cash frame: the savings tile and its account keep their own value", () => {
    const cash = child(map(), "cash_eqs");
    const savings = child(cash, "cash_savings");
    expect(cash.children!.reduce((s, c) => s + cents(c.value), 0)).toBe(cents(cash.value));
    expect(Math.abs(child(cash, "debt_linked_cards").value! + cardsOwed)).toBeLessThan(0.01);
    expect(Math.abs(savings.value! - 500.006)).toBeLessThan(0.01);
    expect(Math.abs(savings.leaf_accounts![0]!.value! - 500.006)).toBeLessThan(0.01);
  });

  it("refuses a headline bucket that is not the frame's own figure", () => {
    expect(() =>
      buildNavValueMapInUnit({
        navRoot: tree,
        rows,
        linkedCreditCards: { clp: cardsOwed * 1000, value: cardsOwed },
        headlineBuckets: { ...headlineBuckets, retirement: headlineBuckets.retirement! + 5 },
        unit: "usd",
      })
    ).toThrow(/retirement/);
  });
});

describe("buildNavValueMap proxy breakdown", () => {
  const perPeriod = <T,>(v: T): Record<"day" | "month" | "year", T> => ({ day: v, month: v, year: v });
  const holding = (ticker: string, weight: number, r: number | null): ProxyHoldingBreakdown => ({
    ticker,
    price_ticker: ticker,
    weight,
    pct: perPeriod({ clp: r, usd: r }),
    contribution_pct: perPeriod({ clp: r == null ? null : r * weight, usd: r == null ? null : r * weight }),
    days_held: perPeriod({ held: 3, total: 5 }),
  });
  const breakdown = (bucket: string, other_weight: number): ProxyBasketBreakdown => ({
    bucket_slug: bucket,
    positions_date: "2026-10-01",
    other_weight,
    holdings: [holding("SPXS", 0.5, 0.1), holding("FTEC", 0.3, -0.05)],
  });
  // APV frame with two leaf groups, one Fintual account each; a plain brokerage group beside.
  const tree = navNode({
    slug: "net_worth",
    children: [
      navNode({
        slug: "retirement_apv",
        children: [
          navNode({ slug: "retirement_apv_a", children: [acc(46)] }),
          navNode({ slug: "retirement_apv_b", children: [acc(47)] }),
        ],
      }),
      navNode({ slug: "brokerage", children: [acc(2)] }),
    ],
  });
  const rows = [
    row({ account_id: 46, current_value_clp: 600, current_value_usd: 0.6, delta_day_clp: 6, prior_day_close_clp: 594, deposits_day_clp: 0 }),
    row({ account_id: 47, current_value_clp: 400, current_value_usd: 0.4, delta_day_clp: 4, prior_day_close_clp: 396, deposits_day_clp: 0 }),
    row({ account_id: 2, current_value_clp: 300, current_value_usd: 0.3, delta_day_clp: -3, prior_day_close_clp: 303, deposits_day_clp: 0 }),
  ];
  const linkedCreditCards = { clp: 0, usd: 0 };
  const proxyX = {
    bucketByAccountId: new Map([[46, "x"], [47, "x"]]),
    breakdowns: new Map([["x", breakdown("x", 0.2)]]),
  };

  it("merges accounts sharing one basket into the frame's holding tiles, no double count", () => {
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards, proxy: proxyX });
    const apv = root.children!.find((c) => c.slug === "retirement_apv")!;
    expect(apv.kind).toBe("group");
    expect(apv.frame).toBe(true);
    expect(apv.leaf_accounts).toBeUndefined();
    expect(apv.value_clp).toBe(1000);
    expect(apv.value_usd).toBeCloseTo(1, 10);
    expect(apv.pct.day.clp).toBeCloseTo(10 / 990, 10);
    expect(apv.pl.day.clp).toBe(10);
    expect(apv.children!.map((c) => c.slug)).toEqual(["holding_x_spxs", "holding_x_ftec", "holding_x_other"]);
    const spxs = apv.children![0]!;
    expect(spxs.kind).toBe("holding");
    expect(spxs.label).toBe("SPXS");
    expect(spxs.label_i18n_key).toBeNull();
    expect(spxs.account_id).toBeNull();
    expect(spxs.route_path).toBe("/retirement_apv");
    expect(spxs.value_clp).toBe(500);
    expect(spxs.value_usd).toBeCloseTo(0.5, 10);
    expect(spxs.pct.day.clp).toBe(0.1);
    expect(spxs.pl.day.clp).toBeCloseTo((500 * 0.1) / 1.1, 10);
    expect(spxs.pl.day.usd).toBeCloseTo((0.5 * 0.1) / 1.1, 10);
    expect(spxs.holding).toEqual({
      ticker: "SPXS",
      weight: 0.5,
      contribution_pct: perPeriod({ clp: 0.05, usd: 0.05 }),
      days_held: perPeriod({ held: 3, total: 5 }),
    });
    const ftec = apv.children![1]!;
    expect(ftec.value_clp).toBe(300);
    expect(ftec.pl.day.clp).toBeCloseTo((300 * -0.05) / 0.95, 10);
    const other = apv.children![2]!;
    expect(other.kind).toBe("holding");
    expect(other.holding).toBeNull();
    expect(other.label_i18n_key).toBe("valueMap.otherSleeve");
    expect(other.value_clp).toBe(200);
    expect(other.pct.day.clp).toBeNull();
    expect(other.pl.day.clp).toBeNull();
    // the accounts are claimed once: the root is Σ of its frames, nothing counted twice
    expect(root.value_clp).toBe(1300);
    expect(leaves(root).reduce((s, l) => s + l.value_clp!, 0)).toBe(1300);
    expect(leaves(root).map((l) => l.slug)).not.toContain("retirement_apv_a");
  });

  it("rooted at a sibling the full map folds into the basket's frame, each sibling gets its own breakdown", () => {
    const apvNode = tree.children[0]!;
    for (const [i, id, value] of [[0, 46, 600], [1, 47, 400]] as const) {
      const map = buildNavValueMap({ navRoot: apvNode.children[i]!, rows, linkedCreditCards, proxy: proxyX });
      expect(map).toMatchObject({ kind: "group", slug: apvNode.children[i]!.slug, frame: true });
      expect(map.value_clp).toBe(value);
      expect(map.children!.map((c) => c.slug)).toEqual(["holding_x_spxs", "holding_x_ftec", "holding_x_other"]);
      expect(map.children!.map((c) => c.value_clp)).toEqual([value * 0.5, value * 0.3, value * 0.2]);
      const own = rows.find((r) => r.account_id === id)!;
      expect(map.pl.day.clp).toBe(own.delta_day_clp);
    }
  });

  it("accounts on different baskets break down under their own leaf groups", () => {
    const proxy = {
      bucketByAccountId: new Map([[46, "x"], [47, "y"]]),
      breakdowns: new Map([["x", breakdown("x", 0)], ["y", breakdown("y", 0.5)]]),
    };
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards, proxy });
    const apv = root.children!.find((c) => c.slug === "retirement_apv")!;
    expect(apv.children!.map((c) => c.slug)).toEqual(["retirement_apv_a", "retirement_apv_b"]);
    const a = apv.children![0]!;
    expect(a.frame).toBe(true);
    expect(a.value_clp).toBe(600);
    expect(a.children!.map((c) => c.slug)).toEqual(["holding_x_spxs", "holding_x_ftec"]);
    const b = apv.children![1]!;
    expect(b.children!.map((c) => c.slug)).toEqual(["holding_y_spxs", "holding_y_other", "holding_y_ftec"]);
    expect(b.children![1]!.value_clp).toBe(200);
    expect(apv.value_clp).toBe(1000);
    expect(root.value_clp).toBe(1300);
  });

  it("a group mixing a proxied and a plain account keeps its shape", () => {
    const proxy = {
      bucketByAccountId: new Map([[46, "x"]]),
      breakdowns: new Map([["x", breakdown("x", 0.2)]]),
    };
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards, proxy });
    const apv = root.children!.find((c) => c.slug === "retirement_apv")!;
    expect(apv.children!.map((c) => c.slug)).toEqual(["retirement_apv_a", "retirement_apv_b"]);
    // apv_a alone is on the basket: it breaks down by itself; apv_b stays a plain leaf tile
    expect(apv.children![0]!.children!.map((c) => c.kind)).toEqual(["holding", "holding", "holding"]);
    const b = apv.children![1]!;
    expect(b.frame).toBe(false);
    expect(b.children).toBeUndefined();
    expect(b.leaf_accounts!.map((c) => c.slug)).toEqual(["account_47"]);
    expect(root.value_clp).toBe(1300);
  });

  it("no breakdown on record for the basket, or no proxy input: unchanged", () => {
    const plain = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards });
    const noBreakdown = buildNavValueMap({
      navRoot: tree,
      rows,
      linkedCreditCards,
      proxy: { bucketByAccountId: proxyX.bucketByAccountId, breakdowns: new Map() },
    });
    expect(noBreakdown).toEqual(plain);
    const apv = plain.children!.find((c) => c.slug === "retirement_apv")!;
    expect(apv.children!.map((c) => c.slug)).toEqual(["retirement_apv_a", "retirement_apv_b"]);
    expect(apv.children![0]!.leaf_accounts!.map((c) => c.slug)).toEqual(["account_46"]);
  });

  it("the «Otros» tile only when the fund has a non-ETF sleeve", () => {
    const proxy = {
      bucketByAccountId: proxyX.bucketByAccountId,
      breakdowns: new Map([["x", breakdown("x", 0)]]),
    };
    const root = buildNavValueMap({ navRoot: tree, rows, linkedCreditCards, proxy });
    const apv = root.children!.find((c) => c.slug === "retirement_apv")!;
    expect(apv.children!.map((c) => c.slug)).toEqual(["holding_x_spxs", "holding_x_ftec"]);
  });
});
