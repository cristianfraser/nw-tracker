import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { nextPresence, settlePresence, type PresenceEntry } from "./collapsePresence";
import { EASE_OUT } from "./motion";

/** How long a row takes to grow in, and to collapse away: a leaving row is the app answering, so it is quicker. */
const GROW_MS = 220;
const COLLAPSE_MS = 180;

type Drawn<T> = { entries: PresenceEntry<T>[] | null; animate: boolean };
type Running = { leaving: boolean; animation: Animation };

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The block-size properties a collapse takes to zero, read from the element as it stands (its
 * margins too: a month card's gap to the one above it). `overflow` is discrete: stated on both
 * frames, the row clips its content all the way.
 */
function openFrame(el: HTMLElement): Keyframe {
  const style = getComputedStyle(el);
  return {
    height: `${el.getBoundingClientRect().height}px`,
    marginTop: style.marginTop,
    paddingTop: style.paddingTop,
    paddingBottom: style.paddingBottom,
    opacity: 1,
    overflow: "clip",
  };
}

const CLOSED_FRAME: Keyframe = { height: "0px", marginTop: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0, overflow: "clip" };

/** Whether two draws differ in what moves: the keys in order and their states. */
function sameShape<T>(a: readonly PresenceEntry<T>[] | null, b: readonly PresenceEntry<T>[]): boolean {
  return a != null && a.length === b.length && a.every((e, i) => e.key === b[i]?.key && e.state === b[i]?.state);
}

/**
 * The rows a list draws while its items come and go (`nextPresence`): a row whose item left
 * collapses its height to nothing before it unmounts, a new row grows from nothing to its height.
 * Each row passes `refFor(key)` as its ref. Without `animate` (a loading or held payload: the
 * first draw after one is a baseline too) the list simply shows its items; under reduced motion
 * rows come and go at once. The height is measured and animated in pixels (Web Animations), so the
 * row stays a grid item and keeps its subgrid columns while it moves.
 */
export function useCollapsePresence<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  animate: boolean
): { entries: PresenceEntry<T>[]; refFor: (key: string) => (el: HTMLElement | null) => void } {
  const [drawn, setDrawn] = useState<Drawn<T>>({ entries: null, animate: false });
  const entries = nextPresence(drawn.entries, items, keyOf, animate && drawn.animate);
  // What moves is remembered as state (React's «adjust state while rendering»): only when the
  // keys, their states or the animate flag change, so a re-render with the same rows settles.
  if (!sameShape(drawn.entries, entries) || drawn.animate !== animate) setDrawn({ entries, animate });

  const elements = useRef(new Map<string, HTMLElement>());
  const running = useRef(new Map<string, Running>());

  const refFor = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      if (el) elements.current.set(key, el);
      else if (elements.current.get(key) != null) elements.current.delete(key);
    },
    []
  );

  useLayoutEffect(() => {
    const settle = (key: string) => {
      running.current.delete(key);
      setDrawn((d) => (d.entries == null ? d : { ...d, entries: settlePresence(d.entries, key) }));
    };
    const moving = new Set<string>();
    for (const e of entries) {
      if (e.state === "present") continue;
      moving.add(e.key);
      const leaving = e.state === "leaving";
      const was = running.current.get(e.key);
      if (was?.leaving === leaving) continue;
      const el = elements.current.get(e.key);
      if (el == null || prefersReducedMotion() || typeof el.animate !== "function") {
        was?.animation.cancel();
        settle(e.key);
        continue;
      }
      // A row turning back mid-way starts from the height it has reached.
      const from = was || leaving ? openFrame(el) : CLOSED_FRAME;
      was?.animation.cancel();
      const to = leaving ? CLOSED_FRAME : openFrame(el);
      // A leaving row holds its last frame until it unmounts.
      const animation = el.animate([from, to], {
        duration: leaving ? COLLAPSE_MS : GROW_MS,
        easing: EASE_OUT,
        fill: leaving ? "forwards" : "none",
      });
      running.current.set(e.key, { leaving, animation });
      animation.onfinish = () => settle(e.key);
    }
    // An animation whose row no longer moves (a draw without animation dropped it) ends here.
    for (const [key, run] of running.current) {
      if (moving.has(key)) continue;
      run.animation.cancel();
      running.current.delete(key);
    }
  });

  return { entries, refFor };
}
