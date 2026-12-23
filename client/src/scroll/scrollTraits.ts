/** How the app theme scrolls (`styles/tokens.css`, the contract block). */
import { numberToken, oneOf, themeStore } from "../themeTraits";
import type { StepSizes } from "./stepper";

const KINDS = ["native", "stepped"] as const;

export type SteppedMetrics = StepSizes & { lines: number };

export const scrollTraits = themeStore((get): { stepped: SteppedMetrics | null } => {
  const kind = oneOf("--scroll-kind", get("--scroll-kind"), KINDS);
  if (kind !== "stepped") return { stepped: null };
  const read = (name: string, unit: "px" | "") => {
    const value = numberToken(name, get(name), unit);
    if (value == null || value <= 0) throw new Error(`theme trait: --scroll-kind is stepped with no ${name}`);
    return value;
  };
  return {
    stepped: {
      min: read("--scroll-step-min", "px"),
      ratio: read("--scroll-step-ratio", ""),
      max: read("--scroll-step-max", "px"),
      lines: read("--scroll-wheel-lines", ""),
    },
  };
});

/** For a scroll the app makes itself (`scrollTo`, `scrollIntoView`): no glide where steps are asked for. */
export function programmaticScrollBehavior(): ScrollBehavior {
  return scrollTraits.get().stepped ? "instant" : "smooth";
}
