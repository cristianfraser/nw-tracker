/**
 * What a theme decides about a dialog's manners (`ModalDrawer`), and the arithmetic of dragging one.
 * The traits are in the contract in `styles/tokens.css`.
 */
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

export type ModalBehaviour = {
  /** A click on the backdrop closes the dialog, or is swallowed and flashes its title bar. */
  outsideClick: "close" | "flash";
  /** The centred modal stays put, or is moved by its title bar. */
  drag: "none" | "titlebar";
};

export function readModalBehaviour(get: TraitReader): ModalBehaviour {
  return {
    outsideClick: oneOf("--modal-outside-click", get("--modal-outside-click"), ["close", "flash"]),
    drag: oneOf("--modal-drag", get("--modal-drag"), ["none", "titlebar"]),
  };
}

export const useModalBehaviour = themeStore(readModalBehaviour).use;

/** The flash: how long each state holds, and how often the title bar goes inactive. */
export const TITLE_FLASH_MS = 70;
export const TITLE_FLASH_BLINKS = 3;

export type Offset = { x: number; y: number };

/**
 * The offset from where the dialog rests, in whole pixels, that keeps its whole title bar (the
 * dialog's width, `titleHeight` from its top) inside the viewport. A dialog wider than the viewport
 * keeps its left edge in it.
 */
export function clampDragOffset(
  offset: Offset,
  rest: { left: number; top: number; width: number },
  titleHeight: number,
  viewport: { width: number; height: number }
): Offset {
  const within = (value: number, min: number, max: number) => Math.max(Math.ceil(min), Math.min(Math.floor(max), Math.round(value))) + 0; // never -0
  return {
    x: within(offset.x, -rest.left, viewport.width - rest.left - rest.width),
    y: within(offset.y, -rest.top, viewport.height - rest.top - titleHeight),
  };
}
