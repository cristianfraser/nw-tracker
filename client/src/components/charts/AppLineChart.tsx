import {
  Children,
  cloneElement,
  isValidElement,
  useId,
  useMemo,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { Line, LineChart } from "recharts";
import { useElementSize } from "./useElementSize";
import { CHART_ENTRANCE_MS, ChartEntranceClockContext, entranceFrameProps } from "./chartEntrance";
import { useChartEntranceInputs } from "./useChartEntranceInputs";
import { RECHARTS_MONEY_CHART_MARGIN } from "./chartLayout";
import { appTooltipElement, type AppTooltipSpec } from "./ChartTooltip";
import { useChartStyle } from "./chartStyle";
import { RoughChartDefs, roughGrainFilterId, roughModeFor, roughSeed } from "./roughShapes";
import { RoughAxisLines, injectRoughShapes, roughAxisSides, useRoughShapeCache } from "./roughChartInjection";
import { useChartTheme } from "../../chartTheme";
import { PlotAreaBox } from "./chartBands";
import { usePlacedLegend } from "./PlacedLegend";

function tailClipKeySet(tailClippedKeys: ReadonlySet<string> | readonly string[] | null | undefined): Set<string> {
  if (tailClippedKeys == null) return new Set();
  return tailClippedKeys instanceof Set ? tailClippedKeys : new Set(tailClippedKeys);
}

function injectLineConnectNullsForTailClip(node: ReactNode, clipKeys: ReadonlySet<string>): ReactNode {
  return Children.map(node, (child) => {
    if (!isValidElement<{ dataKey?: unknown; children?: ReactNode }>(child)) return child;
    if (child.type === Line) {
      const dk = child.props.dataKey;
      const dkStr = typeof dk === "string" ? dk : String(dk ?? "");
      const breakTail = clipKeys.has(dkStr);
      return cloneElement(child as ReactElement<ComponentProps<typeof Line>>, {
        connectNulls: !breakTail,
      });
    }
    const ch = child.props.children;
    if (ch != null) {
      const mapped = injectLineConnectNullsForTailClip(ch, clipKeys);
      if (mapped !== ch) {
        return cloneElement(child, { children: mapped } as { children: ReactNode });
      }
    }
    return child;
  });
}

export type AppLineChartProps = Omit<ComponentProps<typeof LineChart>, "data"> & {
  data: Record<string, string | number | null>[];
  /** Set `connectNulls={false}` on matching `<Line dataKey=…>` descendants so clipped tails don’t bridge. */
  tailClippedKeys?: ReadonlySet<string> | readonly string[] | null;
  /** Docked collision-aware tooltip (see {@link AppTooltipSpec}). Omit for no tooltip. */
  tooltip?: AppTooltipSpec | null;
  /** Animate the lines again when this changes, beyond the shape changes the wrapper sees itself ((`useStableChartInputs`)). */
  animationKey?: string | null;
  /** How long the lines' entrance lasts (ms; default {@link CHART_ENTRANCE_MS}). The wrapper does the rest (`chartEntrance.ts`). */
  entranceMs?: number;
  /** Chart children drawn only once most of the entrance has played (the ATH marker). */
  afterEntrance?: ReactNode;
  children: ReactNode;
};

/**
 * App wrapper around Recharts {@link LineChart}: fills its box, owns the default margin and the docked
 * tooltip; injects `connectNulls` on `<Line>` children whose `dataKey` appears in `tailClippedKeys`.
 *
 * Measures its own layout box (`useElementSize`) instead of using `ResponsiveContainer`, whose first
 * size is the on-screen box: inside a transform (the demo's tilted About preview) that is the
 * shrunken size, and the chart kept it after the transform ended until something else resized it.
 */
export function AppLineChart({
  data: rawData,
  tailClippedKeys,
  tooltip,
  margin,
  animationKey,
  entranceMs = CHART_ENTRANCE_MS,
  afterEntrance,
  children: rawChildren,
  ...rest
}: AppLineChartProps) {
  // The entrance's phase is state, read before the inputs that report the values it waits for.
  const { plotBox } = useChartTheme();
  const { data, children, entrance } = useChartEntranceInputs(rawData, rawChildren, animationKey, entranceMs);
  const clipSet = useMemo(() => tailClipKeySet(tailClippedKeys), [tailClippedKeys]);
  const rough = roughModeFor(useChartStyle());
  const grainFilterId = roughGrainFilterId(useId());
  const roughShapes = useRoughShapeCache(rough, grainFilterId);
  const mappedChildren = useMemo(() => {
    const clipped = clipSet.size === 0 ? children : injectLineConnectNullsForTailClip(children, clipSet);
    // The hand-drawn chart styles (roughShapes.tsx): every series drawn by rough.js; `plain` never clones.
    return rough ? injectRoughShapes(clipped, rough, grainFilterId, roughShapes) : clipped;
  }, [children, clipSet, rough, grainFilterId, roughShapes]);
  const placed = usePlacedLegend(mappedChildren);
  const axisSides = useMemo(() => (rough?.extras ? roughAxisSides(children) : []), [children, rough]);
  const { ref, width, height } = useElementSize<HTMLDivElement>();
  const frame = entranceFrameProps(entrance.phase, entranceMs);
  return (
    <div ref={ref} className={frame.className} style={frame.style}>
      {width > 0 && height > 0 ? (
        <ChartEntranceClockContext.Provider value={entrance.startedAt}>
        <LineChart width={width} height={height} data={data} margin={margin ?? RECHARTS_MONEY_CHART_MARGIN} {...rest}>
          {plotBox ? <PlotAreaBox /> : null}
          {tooltip ? appTooltipElement(tooltip) : null}
          {rough ? <RoughChartDefs mode={rough} grainFilterId={grainFilterId} /> : null}
          {placed}
          {entrance.afterEntranceShown ? afterEntrance : null}
          {axisSides.length ? <RoughAxisLines sides={axisSides} seed={roughSeed("axis", rough?.seedSalt)} multiStroke={rough?.multiStrokeExtras ?? true} /> : null}
        </LineChart>
        </ChartEntranceClockContext.Provider>
      ) : null}
    </div>
  );
}
