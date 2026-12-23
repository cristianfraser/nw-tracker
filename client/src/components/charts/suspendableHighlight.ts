import { useCallback, useEffect, useState } from "react";

/**
 * A chart's hover highlight that a held key suspends: Cmd on a Mac, Ctrl elsewhere (the Windows /
 * Super key opens the Start menu or the desktop's launcher), so lines can be read side by side.
 * The key never changes what is hovered, only whether it shows: the pointer is already inside
 * when the key is released, so no new pointerenter would bring the highlight back.
 */

export interface ModifierKeys {
  metaKey: boolean;
  ctrlKey: boolean;
}

const SUSPEND_KEY_IS_META =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

function suspendKeyHeld(e: ModifierKeys): boolean {
  return SUSPEND_KEY_IS_META ? e.metaKey : e.ctrlKey;
}

export interface HighlightState {
  /** What the pointer is on, held key or not. */
  hoveredKey: string | null;
  suspended: boolean;
}

export type HighlightAction =
  | { type: "enter"; key: string; held: boolean }
  /** `key: null` leaves whatever is hovered; a key leaves only that one. */
  | { type: "leave"; key: string | null }
  | { type: "held"; held: boolean };

export const NO_HIGHLIGHT: HighlightState = { hoveredKey: null, suspended: false };

/** Returns `state` itself when nothing changes, so React skips the render. */
export function highlightReducer(state: HighlightState, action: HighlightAction): HighlightState {
  let { hoveredKey, suspended } = state;
  if (action.type === "enter") {
    hoveredKey = action.key;
    suspended = action.held;
  } else if (action.type === "held") {
    suspended = action.held;
  } else if (action.key == null || action.key === hoveredKey) {
    hoveredKey = null;
  }
  return hoveredKey === state.hoveredKey && suspended === state.suspended ? state : { hoveredKey, suspended };
}

export function highlightedKeyOf({ hoveredKey, suspended }: HighlightState): string | null {
  return suspended ? null : hoveredKey;
}

export function useSuspendableHighlight() {
  const [state, setState] = useState(NO_HIGHLIGHT);
  const dispatch = useCallback((action: HighlightAction) => setState((s) => highlightReducer(s, action)), []);
  const enter = useCallback(
    (key: string, e: ModifierKeys) => dispatch({ type: "enter", key, held: suspendKeyHeld(e) }),
    [dispatch]
  );
  const leave = useCallback((key: string | null) => dispatch({ type: "leave", key }), [dispatch]);
  /** Re-reads the key from a pointer event: it may have changed while the window was not focused. */
  const resync = useCallback(
    (e: ModifierKeys) => dispatch({ type: "held", held: suspendKeyHeld(e) }),
    [dispatch]
  );
  // Only while something is hovered: entering reads the key from its own event.
  const hovering = state.hoveredKey != null;
  useEffect(() => {
    if (!hovering) return;
    // A window that loses focus never gets the key's keyup.
    const release = () => dispatch({ type: "held", held: false });
    window.addEventListener("keydown", resync);
    window.addEventListener("keyup", resync);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("keydown", resync);
      window.removeEventListener("keyup", resync);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
    };
  }, [hovering, dispatch, resync]);
  return { highlightedKey: highlightedKeyOf(state), enter, leave, resync };
}
