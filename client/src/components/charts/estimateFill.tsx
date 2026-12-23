import { useId } from "react";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

/** `--chart-estimate` (`styles/tokens.css`): how a chart marks a figure that is still an estimate. */
export function readEstimateMark(get: TraitReader): "fade" | "dither" {
  return oneOf("--chart-estimate", get("--chart-estimate"), ["fade", "dither"]);
}

const estimateMark = themeStore(readEstimateMark);

/**
 * A chart's estimate marks under `dither`: a 1px checker of the series colour on white, opaque, so
 * the bar keeps its outline and nothing shows through. `defs` goes inside the chart's SVG (one
 * pattern per colour given) and `fill` names a colour's pattern; under `fade` both are null and the
 * site keeps its own lower opacity.
 */
export function useEstimateDither(colors: readonly string[]) {
  const dither = estimateMark.use() === "dither";
  const prefix = `estimate${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  if (!dither) return { defs: null, fill: () => null };
  const unique = [...new Set(colors)];
  return {
    defs: (
      <defs>
        {unique.map((color, i) => (
          <pattern key={color} id={`${prefix}-${i}`} width={2} height={2} patternUnits="userSpaceOnUse" shapeRendering="crispEdges">
            <rect width={2} height={2} style={{ fill: "#fff" }} />
            <path d="M0 0h1v1H0zM1 1h1v1H1z" style={{ fill: color }} />
          </pattern>
        ))}
      </defs>
    ),
    fill: (color: string): string | null => {
      const i = unique.indexOf(color);
      if (i < 0) throw new Error(`estimate dither: no pattern for ${color}`);
      return `url(#${prefix}-${i})`;
    },
  };
}
