import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import { describe, expect, it } from "vitest";
import { buildSidebarNavFromApi } from "./sidebarNavFromApi";
import {
  sidebarNodeMatchesPath,
  sidebarNodeSubtreeContainsPath,
  sortNavTreeLeavesFirst,
  type SidebarNavNode,
} from "./sidebarNavTree";
import type { NavTreeNodeDto, SidebarNavResponse } from "./types";

function navNode(
  node_id: string,
  slug: string,
  children: NavTreeNodeDto[] = []
): NavTreeNodeDto {
  return {
    node_id,
    slug,
    label: slug,
    route_path: `/${slug}`,
    children,
  } as NavTreeNodeDto;
}

describe("sidebar active path", () => {
  const parent: SidebarNavNode = {
    id: "inversiones",
    label: "Inversiones",
    to: "/groups/inversiones",
    children: [
      {
        id: "brokerage",
        label: "Brokerage",
        to: "/groups/inversiones/brokerage",
        children: [
          {
            id: "mutual_funds",
            label: "Mutual funds",
            to: "/groups/inversiones/brokerage/mutual_funds",
          },
        ],
      },
    ],
  };

  it("highlights only the exact route match", () => {
    const leafPath = "/groups/inversiones/brokerage/mutual_funds";
    expect(sidebarNodeMatchesPath(leafPath, parent.children![0]!.children![0]!)).toBe(true);
    expect(sidebarNodeMatchesPath(leafPath, parent.children![0]!)).toBe(false);
    expect(sidebarNodeMatchesPath(leafPath, parent)).toBe(false);
  });

  it("still treats subtree for expand-only checks", () => {
    const leafPath = "/groups/inversiones/brokerage/mutual_funds";
    expect(sidebarNodeSubtreeContainsPath(leafPath, parent)).toBe(true);
    expect(sidebarNodeSubtreeContainsPath(leafPath, parent.children![0]!)).toBe(true);
  });
});

describe("sortNavTreeLeavesFirst", () => {
  it("places leaves before branches", () => {
    const sorted = sortNavTreeLeavesFirst([
      { children: [{ id: 1 }] },
      { children: [] },
      { children: [{ id: 1 }, { id: 2 }] },
      {},
    ]);
    expect(sorted.map((n) => (n.children?.length ?? 0) > 0)).toEqual([false, false, true, true]);
  });
});

describe("buildSidebarNavFromApi", () => {
  it("sorts flows children with leaves before expandable gastos", () => {
    const payload: SidebarNavResponse = {
      schema_version: DTO_SCHEMA_VERSIONS.sidebar_nav,
      dashboard: navNode("dash", "dashboard"),
      main: [],
      flows: navNode("flows", "flows", [
        navNode("gastos", "gastos", [navNode("depto", "depto_inmuebles")]),
        navNode("ingresos", "ingresos"),
        navNode("depositos", "depositos"),
      ]),
      calendar: null,
      projections: null,
      wealth_percentile: null,
      tax_return: null,
      rates: navNode("rates", "rates"),
      net_worth: null,
    };
    const tree = buildSidebarNavFromApi(payload);
    const flows = tree.find((n) => n.id === "flows");
    expect(flows?.children?.map((c) => c.id)).toEqual(["ingresos", "depositos", "gastos"]);
  });

  it("marks main net-worth buckets with a square, deeper groups with none, and the expenses row with a triangle", () => {
    const leaf = (id: number) => ({ ...navNode(`acc.${id}`, `account_${id}`), account_id: id, color_rgb: "1,2,3" });
    const group = (id: string, children: NavTreeNodeDto[]) => ({ ...navNode(id, id, children), color_rgb: "10,20,30" });
    // SOXX: a sub-bucket listed beside Acciones' stocks, which opens like any group.
    const soxx = group("soxx", [leaf(3)]);
    const acciones = group("acciones", [leaf(1), soxx]);
    const payload: SidebarNavResponse = {
      schema_version: DTO_SCHEMA_VERSIONS.sidebar_nav,
      dashboard: null,
      // Inversiones is a hub the strip spreads into its children, so Brokerage is a main bucket too.
      main: [{ ...group("inversiones", [group("brokerage", [acciones])]), group_kind: "nav_bucket" }],
      flows: group("flows", [navNode("ingresos", "ingresos"), { ...navNode("gastos", "flows_expenses"), route_path: "/flows/expenses" }]),
      calendar: null,
      projections: null,
      wealth_percentile: null,
      tax_return: null,
      rates: null,
      net_worth: null,
    };
    const tree = buildSidebarNavFromApi(payload);
    const inversiones = tree.find((n) => n.id === "inversiones")!;
    const brokerageRow = inversiones.children![0]!;
    const accionesRow = brokerageRow.children![0]!;
    expect(inversiones.marker?.shape).toBe("square");
    expect(brokerageRow.marker?.shape).toBe("square");
    expect(accionesRow.marker).toBeUndefined();
    expect(accionesRow.children!.map((c) => [c.id, c.marker?.shape ?? null])).toEqual([
      ["acc.1", null],
      ["soxx", null],
    ]);
    const flows = tree.find((n) => n.id === "flows")!;
    expect(flows.marker).toBeUndefined();
    // The expenses row shows its favicon's triangle, in the favicon's red.
    expect(flows.children!.map((c) => [c.id, c.marker ?? null])).toEqual([
      ["ingresos", null],
      ["gastos", { shape: "triangle-down", color: "var(--series-expense, #ef4444)" }],
    ]);
  });

  it("flags leaf groups (rows include accounts or tracked places) so they start closed", () => {
    const account = (id: number) => ({ ...navNode(`acc.${id}`, `account_${id}`), account_id: id });
    const place = { ...navNode("exp.home", "exp_home"), expense_account_id: 7 };
    const soxx = navNode("soxx", "soxx", [account(3)]);
    const payload: SidebarNavResponse = {
      schema_version: DTO_SCHEMA_VERSIONS.sidebar_nav,
      dashboard: null,
      main: [
        navNode("inversiones", "inversiones", [
          navNode("brokerage", "brokerage", [navNode("acciones", "acciones", [account(1), soxx])]),
          navNode("savings", "savings", [account(2)]),
        ]),
      ],
      flows: navNode("flows", "flows", [navNode("ingresos", "ingresos"), navNode("gastos", "gastos", [place])]),
      calendar: null,
      projections: null,
      wealth_percentile: null,
      tax_return: null,
      rates: null,
      net_worth: null,
    };
    const flagged: string[] = [];
    const walk = (nodes: SidebarNavNode[]) => {
      for (const n of nodes) {
        if (n.holdsAccounts) flagged.push(n.id);
        if (n.children) walk(n.children);
      }
    };
    walk(buildSidebarNavFromApi(payload));
    expect(flagged.sort()).toEqual(["acciones", "gastos", "savings", "soxx"]);
  });

  it("hides chart_inactive buckets from the sidebar at any depth", () => {
    const mutualFunds = { ...navNode("mutual_funds", "brokerage_mutual_funds"), chart_inactive: true };
    const acciones = navNode("acciones", "brokerage_acciones", [navNode("acc.1", "account_1")]);
    const inactiveRoot = { ...navNode("dead_root", "dead_root"), chart_inactive: true };
    const payload: SidebarNavResponse = {
      schema_version: DTO_SCHEMA_VERSIONS.sidebar_nav,
      dashboard: null,
      main: [
        navNode("inversiones", "inversiones", [
          navNode("brokerage", "brokerage", [mutualFunds, acciones]),
        ]),
        inactiveRoot,
      ],
      flows: null,
      calendar: null,
      projections: null,
      wealth_percentile: null,
      tax_return: null,
      rates: null,
      net_worth: null,
    };
    const tree = buildSidebarNavFromApi(payload);
    expect(tree.map((n) => n.id)).toEqual(["inversiones"]);
    const brokerage = tree[0]?.children?.find((c) => c.id === "brokerage");
    expect(brokerage?.children?.map((c) => c.id)).toEqual(["acciones"]);
  });
});
