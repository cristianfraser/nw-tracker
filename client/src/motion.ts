/**
 * The app's motion curve for animations started from script (Web Animations, number-flow), the
 * same curve as the stylesheet token `--ease-out` (`styles/tokens.css`): keyframe options take no
 * custom properties. Starts fast and settles slowly; UI motion never uses `ease-in`.
 */
import { oneOf, themeStore, type TraitReader } from "./themeTraits";

/** `--motion` (`styles/tokens.css`): whether rows grow, collapse, fade in and slide from script. */
export function readMotion(get: TraitReader): "animate" | "none" {
  return oneOf("--motion", get("--motion"), ["animate", "none"]);
}

export const motionTrait = themeStore(readMotion);

export const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";

/** A rolling number's digits (number-flow `transformTiming` / `spinTiming`): one timing everywhere. */
export const DIGIT_ROLL_TIMING = { duration: 200, easing: EASE_OUT } as const;

const scrollMotion = themeStore((get) => oneOf("--scroll-motion", get("--scroll-motion"), ["smooth", "instant"] as const));

/** For a scroll the app makes itself (`scrollTo`, `scrollIntoView`): a theme may want no glide. */
export function programmaticScrollBehavior(): ScrollBehavior {
  return scrollMotion.get();
}
