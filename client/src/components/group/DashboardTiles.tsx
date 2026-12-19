import { Fragment, useContext, type CSSProperties, type ReactNode } from "react";
import { BelowFoldHiddenContext, type DashboardFold } from "../../dashboardFold";
import {
  DASHBOARD_ARRANGEMENT,
  dashboardTileOnFirstScreen,
  type DashboardArrangementItem,
  type DashboardStackId,
  type DashboardTileId,
} from "../../dashboardLayout";
import type { LayoutTier } from "../../useIsNarrowViewport";
import { ChartEntranceGateContext } from "../charts/chartEntrance";

/**
 * The home dashboard's tiles in the tier's arrangement (dashboardLayout.ts `DASHBOARD_ARRANGEMENT`):
 * each tile keyed by its id, so React moves a tile within its parent instead of remounting it
 * (crossing a line that changes the wrappers — 880 — remounts the tiles once). A tile with no
 * node (the title, Rentabilidad when the server sends none, …) is left out, and so is a wrapper
 * left with nothing in it. Tiles past the tier's first screen follow the fold (dashboardFold.ts):
 * left out (`cut`), or rendered hidden through the context, which adds no DOM, so the grid placement
 * and the element identity survive the switch to `full`.
 */
export function DashboardTiles({
  tier,
  tiles,
  fold,
  allocationStackSpans,
  flowsFeed,
}: {
  tier: LayoutTier;
  tiles: Partial<Record<DashboardTileId, ReactNode>>;
  fold: DashboardFold;
  /** The allocation stack's spans below the band on the big desktop and on the small desktop. */
  allocationStackSpans: { wide: number; small: number };
  /** Beside the «Flujos» periods in the flows pair (the big desktop's activity feed, gap ②). */
  flowsFeed?: ReactNode;
}) {
  const renderItem = (item: DashboardArrangementItem): ReactNode => {
    if (typeof item === "string") {
      const node = tiles[item];
      if (node == null) return null;
      if (dashboardTileOnFirstScreen(tier, item)) return <Fragment key={item}>{node}</Fragment>;
      if (fold === "cut") return null;
      return (
        <FoldPart key={item} hidden={fold === "hidden"}>
          {node}
        </FoldPart>
      );
    }
    const children = item.items.map(renderItem);
    if (children.every((c) => c == null)) return null;
    return renderStack(item.stack, children);
  };

  const renderStack = (stack: DashboardStackId, children: ReactNode[]): ReactNode => {
    switch (stack) {
      case "main":
        return (
          <div key={stack} className="page-main">
            {children}
          </div>
        );
      case "rail":
        return (
          <div key={stack} className="page-rail">
            {children}
          </div>
        );
      case "flows-pair": {
        // One row whenever both fit, «Upcoming» taking what the periods leave (page-grid.css
        // `.dashboard-flows-pair`); stacked in the rail. The feed sits beside the periods.
        const [periods, ...rest] = children;
        return (
          <div key={stack} className="page-tile dashboard-flows-pair">
            {flowsFeed != null && periods != null ? (
              <div key="flows-feed-row" className="dashboard-flows-feed-row">
                {periods}
                {flowsFeed}
              </div>
            ) : (
              periods
            )}
            {rest}
          </div>
        );
      }
      case "allocation":
        // From 880 one column with Rentabilidad under it, beside the detalle table.
        return (
          <div
            key={stack}
            className="page-tile page-tile--wide page-tile--small-span dashboard-tile-stack"
            style={
              {
                "--tile-span-l": allocationStackSpans.wide,
                "--tile-span-s": allocationStackSpans.small,
              } as CSSProperties
            }
          >
            {children}
          </div>
        );
    }
  };

  return <>{DASHBOARD_ARRANGEMENT[tier].map(renderItem)}</>;
}

/**
 * Tiles below the first screen: hidden (invisible, inert) while the fold says so, and their charts'
 * entrances held until they are shown, so a chart never plays its entrance unseen.
 */
export function FoldPart({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  const gateOpen = useContext(ChartEntranceGateContext);
  return (
    <BelowFoldHiddenContext.Provider value={hidden}>
      <ChartEntranceGateContext.Provider value={gateOpen && !hidden}>{children}</ChartEntranceGateContext.Provider>
    </BelowFoldHiddenContext.Provider>
  );
}
