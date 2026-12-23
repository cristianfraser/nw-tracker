import { oneOf, themeStore, type TraitReader } from "./themeTraits";

/** The tooltip traits (`styles/tokens.css`, the contract block). */
export function readTooltipTraits(get: TraitReader) {
  return {
    /** Where the box goes: beside its trigger, or below the pointer. */
    placement: oneOf("--tooltip-placement", get("--tooltip-placement"), ["trigger", "pointer"]),
    /** A `title` attribute: the browser's own box, or drawn as the app's tooltip. */
    title: oneOf("--title-tooltip", get("--title-tooltip"), ["native", "themed"]),
  };
}

export const tooltipTraits = themeStore(readTooltipTraits);

/** How far below the pointer's hot spot a box placed at the pointer starts: the arrow cursor's height. */
export const BELOW_POINTER_PX = 20;
