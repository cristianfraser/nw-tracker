import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

/** `--icon-set` (`styles/tokens.css`, the contract block): line drawings or the theme's pixel art. */
export function readIconSet(get: TraitReader): "line" | "pixel" {
  return oneOf("--icon-set", get("--icon-set"), ["line", "pixel"]);
}

export const useIconSet = themeStore(readIconSet).use;
