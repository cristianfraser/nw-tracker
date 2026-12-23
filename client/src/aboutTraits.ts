import { oneOf, themeStore } from "./themeTraits";

/** How the app theme draws the demo's About page (`styles/tokens.css`, the contract block). */
export const aboutTraits = themeStore((get) => ({
  /** `window`: nothing posed, pinned, moving or see-through. */
  layout: oneOf("--about-layout", get("--about-layout"), ["overlay", "window"]),
  icons: oneOf("--icon-set", get("--icon-set"), ["line", "pixel"]),
  /** `logo`: the app's name in the heading is drawn as the theme's brand logo. */
  brandInHeading: oneOf("--brand-in-heading", get("--brand-in-heading"), ["text", "logo"]),
}));
