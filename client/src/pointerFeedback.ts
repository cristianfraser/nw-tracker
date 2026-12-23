/**
 * What the pointer does under the theme (`--pointer-feedback`, `styles/tokens.css`): `hover`, things
 * react to it resting on them; `select` (Windows 95), nothing does: a press reveals or selects, and
 * a double press opens what a single one opens elsewhere. Components ask these helpers for the
 * props of the mode instead of branching. CSS `:hover` is turned off at build time
 * (`scripts/postcss-pointer-feedback.mjs`) by the attribute written here on `<html>`.
 */
import type { KeyboardEvent, MouseEvent } from "react";
import { oneOf, themeStore, type TraitReader } from "./themeTraits";

export type PointerFeedback = "hover" | "select";

export function readPointerFeedback(get: TraitReader): PointerFeedback {
  return oneOf("--pointer-feedback", get("--pointer-feedback"), ["hover", "select"]);
}

export const pointerFeedback = themeStore(readPointerFeedback);
export const usePointerFeedback = pointerFeedback.use;

/** Something shown by the pointer resting on it, or under `select` by a press that toggles it. */
export function revealProps<H extends object>(mode: PointerFeedback, onHover: H, toggle: (e: MouseEvent) => void): H | { onClick: (e: MouseEvent) => void } {
  return mode === "select" ? { onClick: toggle } : onHover;
}

/**
 * Something a press opens. Under `select` a press only picks it (`pick`) and a double press opens;
 * Enter on it opens in both modes, and Space does what a press does.
 */
export function activateProps(mode: PointerFeedback, open: () => void, pick: (e: MouseEvent | KeyboardEvent) => void) {
  const press = mode === "select" ? pick : open;
  return {
    onClick: (e: MouseEvent) => press(e),
    ...(mode === "select" ? { onDoubleClick: () => open() } : null),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (e.key === "Enter") open();
      else press(e);
    },
  };
}

/** Says the mode on `<html>`, for the stylesheets. Once, at start. */
export function installPointerFeedback(): void {
  const say = () => {
    document.documentElement.dataset.pointerFeedback = pointerFeedback.get();
  };
  pointerFeedback.subscribe(say);
  say();
}
