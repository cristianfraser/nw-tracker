/**
 * What a theme decides about the manners of a floating window (`ModalDrawer`, the mortgage toast),
 * and the arithmetic of dragging one (`useTitleDrag`).
 * The traits are in the contract in `styles/tokens.css`.
 */
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

export type ModalBehaviour = {
  /** A click on the backdrop closes the dialog, or is swallowed and flashes its title bar. */
  outsideClick: "close" | "flash";
  /** The centred modal stays put, or is moved by its title bar. */
  drag: "none" | "titlebar";
  /** The same for the mortgage cuota toast, which is no modal and takes no outside click. */
  toastDrag: "none" | "titlebar";
  /** A title bar also holds the subtitle and the previous / next buttons, or only the caption and ×. */
  titleBar: "full" | "caption";
  /** A title that names a page is a link, or plain text with an icon and the link as a button below. */
  windowTitle: "link" | "plain";
  /** How a `responsive` dialog shows on a phone: a sheet from the bottom, or a window in the middle. */
  phoneDialog: "sheet" | "window";
};

export function readModalBehaviour(get: TraitReader): ModalBehaviour {
  return {
    outsideClick: oneOf("--modal-outside-click", get("--modal-outside-click"), ["close", "flash"]),
    drag: oneOf("--modal-drag", get("--modal-drag"), ["none", "titlebar"]),
    toastDrag: oneOf("--toast-drag", get("--toast-drag"), ["none", "titlebar"]),
    titleBar: oneOf("--dialog-title-bar", get("--dialog-title-bar"), ["full", "caption"]),
    windowTitle: oneOf("--window-title", get("--window-title"), ["link", "plain"]),
    phoneDialog: oneOf("--dialog-phone", get("--dialog-phone"), ["sheet", "window"]),
  };
}

export const useModalBehaviour = themeStore(readModalBehaviour).use;

/** The flash: how long each state holds, and how often the title bar goes inactive. */
export const TITLE_FLASH_MS = 70;
export const TITLE_FLASH_BLINKS = 3;

/** The least time between two flashes of the screen: a whole screen never blinks faster. */
export const SCREEN_FLASH_MIN_GAP_MS = 500;

export function mayFlashScreen(now: number, lastFlashAt: number | null): boolean {
  return lastFlashAt === null || now - lastFlashAt >= SCREEN_FLASH_MIN_GAP_MS;
}

export type Offset = { x: number; y: number };

/**
 * The offset from where the dialog rests, in whole pixels, that keeps its whole title bar (the
 * window's width, `titleHeight` from its top) inside the viewport. A window wider than the viewport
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
