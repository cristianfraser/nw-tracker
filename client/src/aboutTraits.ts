import { readIconSet } from "./components/ui/iconSet";
import { oneOf, themeStore } from "./themeTraits";

/** How the app theme draws the demo's About page (`styles/tokens.css`, the contract block). */
export const aboutTraits = themeStore((get) => ({
  /** `window`: nothing posed, pinned, moving or see-through. */
  layout: oneOf("--about-layout", get("--about-layout"), ["overlay", "window"]),
  icons: readIconSet(get),
  /** `logo`: the app's name in the heading is drawn as the theme's lettering art. */
  brandInHeading: oneOf("--brand-in-heading", get("--brand-in-heading"), ["text", "logo"]),
  /** How the demo tour points at a surface: an outline, or everything else dimmed (`demoTourDim.ts`). */
  tourHighlight: oneOf("--tour-highlight", get("--tour-highlight"), ["outline", "dim"]),
}));
