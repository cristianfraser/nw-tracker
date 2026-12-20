import { describe, expect, it } from "vitest";
import { nestCardBreakdownLines } from "./dashboardCardBreakdown";
import { buildNavCardBreakdown } from "./navCardBreakdown";
import type { DashboardAccountRow, NavTreeNodeDto } from "./types";
import { navNodeFixture } from "./test/navNodeFixture";
import { navCardMetricsFixture } from "./test/navCardMetricsFixture";

function leafAccount(id: number, slug: string): NavTreeNodeDto {
  return navNodeFixture({
    slug,
    label: slug,
    route_path: `/account/${id}`,
    account_id: id,
    children: [],
  });
}

function groupNode(
  slug: string,
  children: NavTreeNodeDto[] = [],
  route = `/g/${slug}`,
  label = slug
): NavTreeNodeDto {
  return navNodeFixture({
    slug,
    label,
    route_path: route,
    portfolio_group_id: 1,
    api_group: "retirement",
    children,
  });
}

function dashRow(
  id: number,
  clp: number,
  bucketSlug: string,
  name = `Account ${id}`
): DashboardAccountRow {
  const kind = bucketSlug.includes("__") ? bucketSlug.slice(bucketSlug.lastIndexOf("__") + 2) : bucketSlug;
  return {
    account_id: id,
    name,
    category_slug: kind,
    category_label: kind,
    group_slug: "retirement",
    group_label: "Retiro",
    dashboard_bucket_slug: "retirement",
    bucket_slug: bucketSlug,
    current_value: clp,
    deposits: 0,
    exclude_from_group_totals: 0,
  } as DashboardAccountRow;
}

/** Mirrors `DashboardCardBreakdown` single-account collapse. */
type LabelTree = { label: string; children: LabelTree[] };

function breakdownLabelTree(lines: ReturnType<typeof buildNavCardBreakdown>): LabelTree[] {
  const toTree = (node: ReturnType<typeof nestCardBreakdownLines>[number]): LabelTree => ({
    label: node.label,
    children: node.children.map(toTree),
  });
  return lines ? nestCardBreakdownLines(lines).map(toTree) : [];
}

describe("buildNavCardBreakdown retirement", () => {
  it("lists flat AFP and AFC accounts under AFP+AFC bucket", () => {
    const retirement: NavTreeNodeDto = navNodeFixture({
      slug: "retirement",
      label: "Retiro",
      route_path: "/inversiones/retiro",
      portfolio_group_id: 1,
      api_group: "retirement",
      children: [
        navNodeFixture({
          slug: "retirement_afp_afc",
          label: "AFP + AFC",
          route_path: "/inversiones/retiro/afp-afc",
          portfolio_group_id: 2,
          api_group: "retirement",
          children: [leafAccount(1, "afp"), leafAccount(2, "afc")],
        }),
        navNodeFixture({
          slug: "retirement_apv",
          label: "APV",
          route_path: "/inversiones/retiro/apv",
          portfolio_group_id: 3,
          api_group: "retirement",
          children: [],
        }),
      ],
    });

    const lines = buildNavCardBreakdown(retirement, {
      accounts: [
        dashRow(1, 20_000_000, "retirement_afp_afc__afp", "AFP UNO"),
        dashRow(2, 8_000_000, "retirement_afp_afc__afc", "AFC Banco"),
      ],
      card_metrics_by_slug: navCardMetricsFixture({ retirement_afp_afc: 28_000_000 }),
    });

    expect(lines).not.toBeNull();
    // The group line is the server's balance, never a Σ of the rows here.
    expect(lines!.find((l) => l.label === "AFP + AFC")?.value).toBe(28_000_000);
    const afpLine = lines!.find((l) => l.label === "AFP UNO" && l.depth === 1);
    const afcLine = lines!.find((l) => l.label === "AFC Banco" && l.depth === 1);
    expect(afpLine?.value).toBe(20_000_000);
    expect(afcLine?.value).toBe(8_000_000);
  });

  it("nests the APV and AFP+AFC bucket rows over their accounts, largest first", () => {
    const retirement = groupNode("retirement", [
      groupNode(
        "retirement_afp_afc",
        [
          groupNode("retirement_afp_afc__afp", [leafAccount(1, "afp")], "/afp-afc/afp", "afp"),
          groupNode("retirement_afp_afc__afc", [leafAccount(2, "afc")], "/afp-afc/afc", "afc"),
        ],
        "/afp-afc",
        "AFP + AFC"
      ),
      groupNode(
        "retirement_apv",
        [
          groupNode("retirement_apv_a", [leafAccount(3, "apv-a")], "/apv/apv-a", "apv-a"),
          groupNode("retirement_apv_b", [leafAccount(4, "apv-b")], "/apv/apv-b", "apv-b"),
        ],
        "/apv",
        "APV"
      ),
    ], "/retiro", "Retiro");

    const lines = buildNavCardBreakdown(retirement, {
      accounts: [
        dashRow(1, 20_000_000, "retirement_afp_afc__afp", "AFP UNO"),
        dashRow(2, 8_000_000, "retirement_afp_afc__afc", "AFC Banco"),
        dashRow(3, 45_000_000, "retirement_apv_a__apv", "apv-a"),
        dashRow(4, 20_000_000, "retirement_apv_b__apv", "apv-b"),
      ],
      card_metrics_by_slug: navCardMetricsFixture({
        retirement_afp_afc: 28_000_000,
        retirement_afp_afc__afp: 20_000_000,
        retirement_afp_afc__afc: 8_000_000,
        retirement_apv: 65_000_000,
        retirement_apv_a: 45_000_000,
        retirement_apv_b: 20_000_000,
      }),
    });

    const leaf = (label: string): LabelTree => ({ label, children: [] });
    const group = (label: string, children: LabelTree[]): LabelTree => ({ label, children });
    expect(breakdownLabelTree(lines)).toEqual([
      group("APV", [group("apv-a", [leaf("apv-a")]), group("apv-b", [leaf("apv-b")])]),
      group("AFP + AFC", [group("afp", [leaf("AFP UNO")]), group("afc", [leaf("AFC Banco")])]),
    ]);
  });

  it("opens a sub-group beside accounts into its own lines, one level deeper", () => {
    const brokerage = groupNode("brokerage", [
      groupNode(
        "stocks",
        [
          groupNode("ai_semis", [leafAccount(1, "nvda"), leafAccount(2, "amd")], "/stocks/ai", "AI / semis"),
          leafAccount(3, "aapl"),
        ],
        "/stocks",
        "Stocks"
      ),
      groupNode("hormuz", [leafAccount(4, "lng"), leafAccount(5, "oilk")], "/hormuz", "Hormuz"),
    ], "/brokerage", "Brokerage");

    const lines = buildNavCardBreakdown(brokerage, {
      accounts: [
        dashRow(1, 50, "brokerage_ai__nvda", "NVDA"),
        dashRow(2, 30, "brokerage_ai__amd", "AMD"),
        dashRow(3, 10, "brokerage_stocks__aapl", "AAPL"),
        dashRow(4, 20, "brokerage_hormuz__lng", "LNG"),
        dashRow(5, 5, "brokerage_hormuz__oilk", "OILK"),
      ],
      card_metrics_by_slug: navCardMetricsFixture({ stocks: 90, ai_semis: 80, hormuz: 25 }),
    });

    const leaf = (label: string): LabelTree => ({ label, children: [] });
    const group = (label: string, children: LabelTree[]): LabelTree => ({ label, children });
    expect(breakdownLabelTree(lines)).toEqual([
      group("Stocks", [group("AI / semis", [leaf("NVDA"), leaf("AMD")]), leaf("AAPL")]),
      group("Hormuz", [leaf("LNG"), leaf("OILK")]),
    ]);
  });

  it("carries each line's day from the server: an account's card day, a group's members' day and % over them", () => {
    const brokerage = groupNode("brokerage", [
      groupNode("stocks", [leafAccount(3, "aapl")], "/stocks", "Stocks"),
      groupNode("hormuz", [leafAccount(4, "lng"), leafAccount(5, "oilk")], "/hormuz", "Hormuz"),
    ], "/brokerage", "Brokerage");
    const pct = (v: number | null) => ({ value: v });
    const lines = buildNavCardBreakdown(brokerage, {
      accounts: [
        dashRow(3, 10, "brokerage_stocks__aapl", "AAPL"),
        { ...dashRow(4, 20, "brokerage_hormuz__lng", "LNG"), day_change: { delta: -3, pct: -0.13 } },
        { ...dashRow(5, 5, "brokerage_hormuz__oilk", "OILK"), day_change: { delta: 0, pct: 0 } },
      ],
      card_metrics_by_slug: navCardMetricsFixture(
        { stocks: 10, hormuz: { members: 25, members_day: -3 } },
        { hormuz: { row_pct: { day: pct(-0.107), month: pct(null), year: pct(null), total: pct(null) } } }
      ),
    });
    const dayOf = new Map(lines?.map((l) => [l.label, l.day]));
    expect(dayOf.get("Hormuz")).toEqual({ delta: -3, pct: -0.107 });
    expect(dayOf.get("LNG")).toEqual({ delta: -3, pct: -0.13 });
    expect(dayOf.get("OILK")).toEqual({ delta: 0, pct: 0 });
    // A row with no day on file: no figure drawn.
    expect(dayOf.has("AAPL")).toBe(true);
    expect(dayOf.get("AAPL")).toBeUndefined();
  });

  it("marks only stale account lines and all-stale groups", () => {
    const retirement = groupNode("retirement", [
      groupNode(
        "retirement_apv",
        [
          groupNode("retirement_apv_a", [leafAccount(3, "apv-a")], "/apv/apv-a", "apv-a"),
          groupNode("retirement_apv_b", [leafAccount(4, "apv-b")], "/apv/apv-b", "apv-b"),
        ],
        "/apv",
        "APV"
      ),
      groupNode(
        "retirement_afp_afc",
        [leafAccount(1, "afp")],
        "/afp-afc",
        "AFP + AFC"
      ),
    ], "/retiro", "Retiro");

    const lines = buildNavCardBreakdown(retirement, {
      accounts: [
        { ...dashRow(1, 20_000_000, "retirement_afp_afc__afp", "AFP UNO"), sync_stale: false },
        { ...dashRow(3, 45_000_000, "retirement_apv_a__apv", "apv-a"), sync_stale: true },
        { ...dashRow(4, 20_000_000, "retirement_apv_b__apv", "apv-b"), sync_stale: false },
      ],
      card_metrics_by_slug: navCardMetricsFixture({
        retirement_afp_afc: 20_000_000,
        retirement_apv: 65_000_000,
        retirement_apv_a: 45_000_000,
        retirement_apv_b: 20_000_000,
      }),
    });

    const apvGroup = lines!.find((l) => l.label === "APV" && l.depth === 0);
    const apvA = lines!.find((l) => l.label === "apv-a");
    const apvB = lines!.find((l) => l.label === "apv-b");
    const afpLine = lines!.find((l) => l.label === "AFP UNO");

    expect(apvGroup?.sync_stale).toBe(false);
    expect(apvA?.sync_stale).toBe(true);
    expect(apvB?.sync_stale).toBe(false);
    expect(afpLine?.sync_stale).toBe(false);
  });
});

/** Each account's own line (a block is its head line over it) and the closing line. */
function accountAndMoreLabels(lines: NonNullable<ReturnType<typeof buildNavCardBreakdown>>): string[] {
  return lines.filter((l) => l.depth === 1 || l.more).map((l) => l.label);
}

describe("buildNavCardBreakdown cap (STRIP_BREAKDOWN_MAX_LINES)", () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8];
  const card = (): NavTreeNodeDto =>
    navNodeFixture({
      slug: "stocks",
      label: "Stocks",
      route_path: "/inversiones/stocks",
      portfolio_group_id: 1,
      api_group: "brokerage",
      children: ids.map((i) => leafAccount(i, `s${i}`)),
    });
  const rows = () => ids.map((i) => dashRow(i, i * 100, "brokerage__stock", `Stock ${i}`));
  const metrics = (cap?: { shown: string[]; hidden: string[]; hidden_value: number | null }) =>
    navCardMetricsFixture({ stocks: 3600 }, cap ? { stocks: { breakdown_cap: cap } } : {});

  it("draws the server's shown blocks in value order and one closing line with its sum", () => {
    const lines = buildNavCardBreakdown(card(), {
      accounts: rows(),
      card_metrics_by_slug: metrics({
        shown: ["a:8", "a:7", "a:6", "a:5", "a:4"],
        hidden: ["a:3", "a:2", "a:1"],
        hidden_value: 600,
      }),
    })!;
    expect(accountAndMoreLabels(lines)).toEqual([
      "Stock 8",
      "Stock 7",
      "Stock 6",
      "Stock 5",
      "Stock 4",
      "+3 más",
    ]);
    const more = lines.at(-1)!;
    expect(more).toMatchObject({ value: 600, depth: 0, more: true });
    expect(more.to).toBeUndefined();
    // The left-out blocks' lines ride on the closing line, in value order, for it to open in place.
    expect(accountAndMoreLabels(more.hidden_lines ?? [])).toEqual(["Stock 3", "Stock 2", "Stock 1"]);
  });

  it("throws when the server sent no cap for more blocks than fit, or other blocks than its own", () => {
    expect(() =>
      buildNavCardBreakdown(card(), { accounts: rows(), card_metrics_by_slug: metrics() })
    ).toThrow(/no cap/);
    expect(() =>
      buildNavCardBreakdown(card(), {
        accounts: rows(),
        card_metrics_by_slug: metrics({
          shown: ["a:8", "a:7", "a:6", "a:5", "a:4"],
          hidden: ["a:3", "a:2", "a:99"],
          hidden_value: 600,
        }),
      })
    ).toThrow(/differ from the server/);
  });

  it("the pending frame cuts by the node's strip_block_order and draws the closing line blank", () => {
    const node = { ...card(), strip_block_order: ["a:3", "a:8", "a:1", "a:5", "a:2", "a:7", "a:4", "a:6"] };
    const lines = buildNavCardBreakdown(node, {
      accounts: rows().map((r) => ({ ...r, current_value: 0 })),
      card_metrics_by_slug: metrics(),
      pending: true,
    })!;
    expect(accountAndMoreLabels(lines)).toEqual(["Stock 3", "Stock 8", "Stock 1", "Stock 5", "Stock 2", "+3 más"]);
    expect(lines.at(-1)!.value).toBeNull();
    expect(() =>
      buildNavCardBreakdown(card(), { accounts: rows(), card_metrics_by_slug: metrics(), pending: true })
    ).toThrow(/strip_block_order/);
  });

  it("a card within the cap is drawn whole, with no closing line", () => {
    const small = navNodeFixture({
      slug: "stocks",
      label: "Stocks",
      route_path: "/inversiones/stocks",
      portfolio_group_id: 1,
      api_group: "brokerage",
      children: [1, 2, 3].map((i) => leafAccount(i, `s${i}`)),
    });
    const lines = buildNavCardBreakdown(small, {
      accounts: rows().slice(0, 3),
      card_metrics_by_slug: metrics(),
    })!;
    expect(lines.some((l) => l.more)).toBe(false);
    expect(accountAndMoreLabels(lines)).toEqual(["Stock 3", "Stock 2", "Stock 1"]);
  });
});

describe("buildNavCardBreakdown nested cap (the lines under a group's head line)", () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8];
  const card = (extra: Partial<NavTreeNodeDto> = {}): NavTreeNodeDto =>
    navNodeFixture({
      slug: "brokerage",
      label: "Brokerage",
      route_path: "/inversiones",
      portfolio_group_id: 1,
      api_group: "brokerage",
      children: [
        navNodeFixture({
          slug: "acciones",
          label: "Acciones",
          route_path: "/inversiones/acciones",
          portfolio_group_id: 2,
          api_group: "brokerage",
          children: ids.map((i) => leafAccount(i, `s${i}`)),
        }),
        navNodeFixture({
          slug: "cripto",
          label: "Cripto",
          route_path: "/inversiones/cripto",
          portfolio_group_id: 3,
          api_group: "brokerage",
          children: [leafAccount(9, "c9"), leafAccount(10, "c10")],
        }),
      ],
      ...extra,
    });
  const rows = () => [
    ...ids.map((i) => dashRow(i, i * 100, "brokerage__stock", `Stock ${i}`)),
    dashRow(9, 50, "brokerage__crypto", "Coin 9"),
    dashRow(10, 40, "brokerage__crypto", "Coin 10"),
  ];
  const metrics = (nested?: { shown: string[]; hidden: string[]; hidden_value: number | null }) =>
    navCardMetricsFixture(
      { brokerage: 3690, acciones: 3600, cripto: 90 },
      nested ? { brokerage: { breakdown_nested_caps: { acciones: nested } } } : {}
    );
  const cap = { shown: ["a:8", "a:7", "a:6", "a:5", "a:4"], hidden: ["a:3", "a:2", "a:1"], hidden_value: 600 };

  it("draws the heaviest five under the head line and a closing line holding the rest", () => {
    const lines = buildNavCardBreakdown(card(), { accounts: rows(), card_metrics_by_slug: metrics(cap) })!;
    expect(lines.filter((l) => l.depth < 2).map((l) => l.label)).toEqual([
      "Acciones",
      "Stock 8",
      "Stock 7",
      "Stock 6",
      "Stock 5",
      "Stock 4",
      "+3 más",
      "Cripto",
      "Coin 9",
      "Coin 10",
    ]);
    const more = lines.find((l) => l.more)!;
    expect(more).toMatchObject({ value: 600, depth: 1, more: true });
    expect(more.to).toBeUndefined();
    expect((more.hidden_lines ?? []).map((l) => [l.label, l.depth])).toEqual([
      ["Stock 3", 1],
      ["Stock 2", 1],
      ["Stock 1", 1],
    ]);
  });

  it("throws on a missing cap, or other accounts than the server's", () => {
    expect(() =>
      buildNavCardBreakdown(card(), { accounts: rows(), card_metrics_by_slug: metrics() })
    ).toThrow(/no cap/);
    expect(() =>
      buildNavCardBreakdown(card(), {
        accounts: rows(),
        card_metrics_by_slug: metrics({ ...cap, hidden: ["a:3", "a:2", "a:99"] }),
      })
    ).toThrow(/differ from the server/);
  });

  it("the pending frame cuts by strip_nested_order and draws the closing line blank", () => {
    const node = card({ strip_nested_order: { acciones: [3, 8, 1, 5, 2, 7, 4, 6].map((i) => `a:${i}`) } });
    const lines = buildNavCardBreakdown(node, {
      accounts: rows().map((r) => ({ ...r, current_value: 0 })),
      card_metrics_by_slug: metrics(),
      pending: true,
    })!;
    expect(lines.slice(1, 7).map((l) => l.label)).toEqual(["Stock 3", "Stock 8", "Stock 1", "Stock 5", "Stock 2", "+3 más"]);
    expect(lines.find((l) => l.more)).toMatchObject({ value: null, depth: 1, more: true });
    expect(() =>
      buildNavCardBreakdown(card(), { accounts: rows(), card_metrics_by_slug: metrics(), pending: true })
    ).toThrow(/strip_nested_order/);
  });
});

describe("buildNavCardBreakdown: an account's line follows its own row, not the tree's fetch", () => {
  // A purchase moves a fund's pesos to its dollar account: the peso account empties. The tree and
  // the rows are two requests, so for a moment one holds the state before the write, the other after.
  const savings = (leaves: number[], leftOut: number[]) =>
    navNodeFixture({
      ...groupNode("savings", leaves.map((id) => leafAccount(id, `acc_${id}`)), "/g/savings", "Savings"),
      ...(leftOut.length ? { inactive_account_children: leftOut.map((id) => leafAccount(id, `acc_${id}`)) } : {}),
    });
  const card = (leaves: number[], leftOut: number[]) =>
    groupNode("cash", [savings(leaves, leftOut), groupNode("bank", [leafAccount(1, "acc_1")], "/g/bank", "Bank")]);
  const metrics = navCardMetricsFixture({ savings: 1_400, bank: 200 });
  const labels = (lines: ReturnType<typeof buildNavCardBreakdown>) => (lines ?? []).map((l) => l.label);

  it("keeps the emptied account's line while the rows still hold its balance (tree newer)", () => {
    const lines = buildNavCardBreakdown(card([44, 103], [100]), {
      accounts: [
        dashRow(44, 400, "cash_savings__reserva", "Reserve"),
        dashRow(100, 500, "cash_savings__fund_clp", "Fund pesos"),
        dashRow(103, 500, "cash_savings__fund_usd", "Fund dollars"),
        dashRow(1, 200, "checking__corriente", "Checking"),
      ],
      card_metrics_by_slug: metrics,
    });
    expect(labels(lines)).toContain("Fund pesos");
  });

  it("drops the emptied account's line once its row says so, though the tree still lists it (rows newer)", () => {
    const lines = buildNavCardBreakdown(card([44, 100, 103], []), {
      accounts: [
        dashRow(44, 400, "cash_savings__reserva", "Reserve"),
        { ...dashRow(100, 0, "cash_savings__fund_clp", "Fund pesos"), chart_inactive: true },
        dashRow(103, 1_000, "cash_savings__fund_usd", "Fund dollars"),
        dashRow(1, 200, "checking__corriente", "Checking"),
      ],
      card_metrics_by_slug: metrics,
    });
    expect(labels(lines)).not.toContain("Fund pesos");
    expect(labels(lines)).toContain("Fund dollars");
  });
});
