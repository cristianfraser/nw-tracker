import { oneOf, themeStore } from "./themeTraits";

/** How the app theme shows a number that changes (`styles/tokens.css`, the contract block). */
export const numberTraits = themeStore((get) => ({
  /** `static`: no digit ever rolls, and the change flash is on or off, with no fade. */
  motion: oneOf("--number-motion", get("--number-motion"), ["roll", "static"]),
}));
