import { describe, expect, it } from "vitest";
import {
  ALLOCATION_STACK,
  DASHBOARD_ARRANGEMENT,
  DASHBOARD_LAYOUT,
  DASHBOARD_ORDER,
  GRID,
  dashboardPreviewEndTile,
  dashboardTileOnFirstScreen,
  dashboardAllocationStackSpans,
  dashboardTileSmallSpan,
  dashboardTileWideSpan,
  type DashboardTileId,
  type TileRect,
} from "./dashboardLayout";

const ids = Object.keys(DASHBOARD_LAYOUT) as DashboardTileId[];

function overlaps(a: TileRect, b: TileRect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe("dashboard layout", () => {
  it("lists every tile once in each tier's order; the phone stacks them in its order", () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const tier of ["l", "s", "m"] as const) {
      expect([...DASHBOARD_ORDER[tier]].sort(), tier).toEqual([...ids].sort());
      expect(new Set(DASHBOARD_ORDER[tier]).size, tier).toBe(ids.length);
    }
    const ys = DASHBOARD_ORDER.m.map((id) => DASHBOARD_LAYOUT[id].m.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    expect(new Set(ys).size).toBe(ys.length);
  });

  it("orders the phone: the cards, the two lists (movements first), «Flujos», then the charts and tables", () => {
    expect(DASHBOARD_ORDER.m).toEqual([
      "title",
      "strip",
      "latest-movements",
      "cc-upcoming",
      "flows-periods",
      "net-worth-chart",
      "flows-chart",
      "perf-combo",
      "allocation",
      "returns",
      "detail",
      "wealth-flows",
      "export",
      "accounts",
    ]);
  });

  it("keeps both desktop tiers on today's tree: the band's two stacks, the flows pair, the allocation stack", () => {
    const desktop = [
      "title",
      { stack: "main", items: ["strip", "net-worth-chart"] },
      { stack: "rail", items: [{ stack: "flows-pair", items: ["flows-periods", "cc-upcoming"] }, "latest-movements"] },
      "flows-chart",
      "perf-combo",
      { stack: "allocation", items: ["allocation", "returns"] },
      "detail",
      "wealth-flows",
      "export",
      "accounts",
    ];
    expect(DASHBOARD_ARRANGEMENT.l).toEqual(desktop);
    expect(DASHBOARD_ARRANGEMENT.s).toEqual(desktop);
    // The phone has no wrapper: its order is a flat list.
    expect(DASHBOARD_ARRANGEMENT.m.every((item) => typeof item === "string")).toBe(true);
  });

  it("puts each tier's first screen at the start of its order; the phone's net-worth chart below its fold", () => {
    for (const tier of ["l", "s", "m"] as const) {
      const flags = DASHBOARD_ORDER[tier].map((id) => dashboardTileOnFirstScreen(tier, id));
      const firstBelow = flags.indexOf(false);
      expect(firstBelow, tier).toBeGreaterThan(0);
      expect(flags.slice(firstBelow).every((f) => !f), tier).toBe(true);
    }
    expect(dashboardTileOnFirstScreen("l", "net-worth-chart")).toBe(true);
    expect(dashboardTileOnFirstScreen("m", "net-worth-chart")).toBe(false);
    expect(dashboardTileOnFirstScreen("m", "cc-upcoming")).toBe(true);
    // The About preview ends on a tile every fold renders.
    for (const tier of ["l", "s", "m"] as const) expect(dashboardTileOnFirstScreen(tier, dashboardPreviewEndTile(tier)), tier).toBe(true);
  });

  it("reads both desktop tiers column by column: the main band, the rail, then each row's columns", () => {
    // Big desktop: `.page-main`, `.page-rail`, then below the band each row left to right, the
    // stack's tiles (allocation over Rentabilidad) before the tile beside it; the small desktop
    // has no band, only the rows.
    for (const tier of ["l", "s"] as const) {
      const group = (r: TileRect) =>
        tier === "s" ? 0 : r.y === 0 ? 0 : r.x === 0 && r.w === 8 ? 1 : r.x === 8 && r.w === 4 ? 2 : 3;
      const rowTop = (id: DashboardTileId) =>
        DASHBOARD_LAYOUT[ALLOCATION_STACK.includes(id) ? ALLOCATION_STACK[0] : id][tier].y;
      const drawn = [...ids].sort((a, b) => {
        const ra = DASHBOARD_LAYOUT[a][tier];
        const rb = DASHBOARD_LAYOUT[b][tier];
        return group(ra) - group(rb) || rowTop(a) - rowTop(b) || ra.x - rb.x || ra.y - rb.y;
      });
      expect(drawn, tier).toEqual(DASHBOARD_ORDER[tier]);
    }
  });

  it("puts Rentabilidad right under the allocation tile on every tier", () => {
    const [top, below] = ALLOCATION_STACK;
    expect([top, below]).toEqual(["allocation", "returns"]);
    for (const tier of ["l", "s", "m"] as const) {
      const a = DASHBOARD_LAYOUT[top][tier];
      const r = DASHBOARD_LAYOUT[below][tier];
      expect({ x: r.x, w: r.w, y: r.y }, tier).toEqual({ x: a.x, w: a.w, y: a.y + a.h });
    }
  });

  it("spans the whole content width on the phone, and on the small desktop but for half-width rows", () => {
    const stackSpans = dashboardAllocationStackSpans();
    expect(stackSpans).toEqual({ wide: 6, small: GRID.cols.s / 2 });
    for (const id of ids) {
      expect(DASHBOARD_LAYOUT[id].m).toMatchObject({ x: 0, w: GRID.cols.m });
      const r = DASHBOARD_LAYOUT[id].s;
      if (r.w === GRID.cols.s) {
        expect(r.x, id).toBe(0);
        expect(dashboardTileSmallSpan(id), id).toBeUndefined();
        continue;
      }
      expect(r.w, id).toBe(GRID.cols.s / 2);
      // Something fills the other half of its rows: a pair partner, or the stack beside it.
      const partner = ids.find((o) => o !== id && DASHBOARD_LAYOUT[o].s.w === r.w && DASHBOARD_LAYOUT[o].s.x !== r.x && overlaps(DASHBOARD_LAYOUT[o].s, { ...r, x: DASHBOARD_LAYOUT[o].s.x }));
      expect(partner, id).toBeDefined();
      expect(dashboardTileSmallSpan(id), id).toBe(ALLOCATION_STACK.includes(id) ? undefined : GRID.cols.s / 2);
    }
  });

  it("puts every big-desktop tile in the top band, a half-width column or across all columns, without overlap", () => {
    for (const id of ids) {
      const r = DASHBOARD_LAYOUT[id].l;
      const placement =
        r.x === 0 && r.w === 8
          ? "main"
          : r.x === 8 && r.w === 4
            ? "rail"
            : (r.x === 0 || r.x === 6) && r.w === 6
              ? "half"
              : r.x === 0 && r.w === 12
                ? "wide"
                : null;
      expect(placement, id).not.toBeNull();
      expect(dashboardTileWideSpan(id), id).toBe(
        (placement === "half" && !ALLOCATION_STACK.includes(id)) || (placement === "wide" && id !== "title") ? r.w : undefined
      );
    }
    for (const a of ids) for (const b of ids) if (a < b) expect(overlaps(DASHBOARD_LAYOUT[a].l, DASHBOARD_LAYOUT[b].l), `${a} / ${b}`).toBe(false);
    const bandEnd = Math.max(...ids.filter((id) => DASHBOARD_LAYOUT[id].l.w < 6 || DASHBOARD_LAYOUT[id].l.w === 8).map((id) => DASHBOARD_LAYOUT[id].l.y + DASHBOARD_LAYOUT[id].l.h));
    // Below the band a half-width column always has a neighbour in its rows.
    for (const id of ids) {
      const r = DASHBOARD_LAYOUT[id].l;
      if (r.w === 6) {
        expect(r.y, id).toBeGreaterThanOrEqual(bandEnd);
        const partner = ids.find((o) => o !== id && DASHBOARD_LAYOUT[o].l.w === 6 && DASHBOARD_LAYOUT[o].l.x !== r.x && overlaps(DASHBOARD_LAYOUT[o].l, { ...r, x: DASHBOARD_LAYOUT[o].l.x }));
        expect(partner, id).toBeDefined();
      }
      if (r.w === 12 && id !== "title") expect(r.y, id).toBeGreaterThanOrEqual(bandEnd);
    }
  });
});
