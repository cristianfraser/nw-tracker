import { useChartTheme } from "../../chartTheme";

/**
 * The plot area's box, for a theme that draws one (`--chart-bg`, `--chart-frame`: a CSS
 * background and border, which SVG shapes cannot take). Nothing in the default look. Goes before
 * everything the plot draws, at the plot's rectangle.
 */
export function PlotFrame({ x, y, width, height }: { x: number; y: number; width: number; height: number }) {
  const { plotBox } = useChartTheme();
  if (!plotBox || !(width > 0) || !(height > 0)) return null;
  return (
    <foreignObject x={x} y={y} width={width} height={height} pointerEvents="none">
      <div className="chart-plot-frame" />
    </foreignObject>
  );
}
