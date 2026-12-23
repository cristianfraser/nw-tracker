import { Children, Fragment, cloneElement, isValidElement, useLayoutEffect, useMemo, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { DefaultLegendContent, Legend, YAxis, usePlotArea } from "recharts";
import { cn } from "../../cn";
import { useChartTheme, useLegendPlacement, type LegendPlacement } from "../../chartTheme";

type LegendProps = ComponentProps<typeof Legend>;

/** Over the hover's guide (19), under the tooltip (20): `ChartTooltip.tsx`. */
const LEGEND_Z_INDEX = 19;

/** From the axes to the edge of the `inside` box, in px. */
const INSIDE_INSET_PX = 6;

/**
 * The theme's legend placement (`--chart-legend-placement`), for the two chart wrappers: called on
 * the chart's children last, after what looks for a `Legend` among them. `below` hands the children
 * back untouched. Elsewhere every `Legend` is a {@link PlacedLegend}, and a strip's height is kept
 * free under the value axis (its bottom padding), so the strip never covers a mark.
 */
export function usePlacedLegend(children: ReactNode): ReactNode {
  const placement = useLegendPlacement();
  const [stripHeight, setStripHeight] = useState(0);
  return useMemo(() => {
    if (placement === "below") return children;
    const padding = { bottom: placement === "inside" ? 0 : stripHeight };
    const map = (node: ReactNode): ReactNode =>
      Children.map(node, (child) => {
        if (!isValidElement(child)) return child;
        if (child.type === Legend) {
          return <PlacedLegend legend={child.props as LegendProps} placement={placement} onStripHeight={setStripHeight} />;
        }
        if (child.type === YAxis) return cloneElement(child as ReactElement<ComponentProps<typeof YAxis>>, { padding });
        if (child.type !== Fragment) return child;
        return cloneElement(child, undefined, map((child.props as { children?: ReactNode }).children));
      });
    return map(children);
  }, [children, placement, stripHeight]);
}

/**
 * A chart's legend drawn over its plot, on whole pixels. Recharts gives it no room (`align` center
 * with `verticalAlign` middle takes none). Its box is its own: the chart's hover starts outside it
 * (charts.css hides the tooltip while the pointer is on it).
 */
function PlacedLegend({
  legend,
  placement,
  onStripHeight,
}: {
  legend: LegendProps;
  placement: Exclude<LegendPlacement, "below">;
  onStripHeight: (px: number) => void;
}) {
  const plot = usePlotArea();
  const strip = placement !== "inside";
  // A theme switch changes the strip's font: measured again in its own commit.
  const theme = useChartTheme();
  const [el, observe] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (el == null || !strip) return;
    const measure = () => onStripHeight(el.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      // The legend gone (or no longer a strip): the axis takes its room back.
      onStripHeight(0);
    };
  }, [el, strip, onStripHeight, theme]);
  if (!plot) return null;

  const left = Math.round(plot.x);
  const top = Math.round(plot.y);
  const right = Math.round(plot.x + plot.width);
  const bottom = Math.round(plot.y + plot.height);
  // The strip sits inside the frame's 1px line, and has at most a top edge of its own.
  const position = strip
    ? {
        left: left + 1,
        width: right - left - 2,
        top: bottom - 1,
        transform: "translateY(-100%)",
        borderWidth: placement === "joined-below" ? "1px 0 0" : 0,
      }
    : { left: left + INSIDE_INSET_PX, top: top + INSIDE_INSET_PX, width: "max-content", maxWidth: right - left - 2 * INSIDE_INSET_PX };
  const { content, wrapperStyle, ...rest } = legend;
  return (
    <Legend
      {...rest}
      layout={strip ? "horizontal" : "vertical"}
      align="center"
      verticalAlign="middle"
      wrapperStyle={{ ...wrapperStyle, ...position, paddingTop: 0, zIndex: LEGEND_Z_INDEX }}
      // A new element each render: a legend that reads its chart's state (a hidden series, a
      // focused line) renders with it.
      content={
        <PlacedLegendBody bodyRef={observe} placement={placement}>
          {content}
        </PlacedLegendBody>
      }
    />
  );
}

/** Recharts clones it with the legend's own props, which go on to the chart's content. */
function PlacedLegendBody({
  bodyRef,
  placement,
  children: content,
  ...legend
}: {
  bodyRef: (el: HTMLDivElement | null) => (() => void) | void;
  placement: LegendPlacement;
  children: LegendProps["content"];
}) {
  const props = legend as ComponentProps<typeof DefaultLegendContent>;
  return (
    <div ref={bodyRef} className={cn("chart-legend-placed", `chart-legend-placed--${placement}`)}>
      {isValidElement(content) ? content : typeof content === "function" ? content(props) : <DefaultLegendContent {...props} />}
    </div>
  );
}
