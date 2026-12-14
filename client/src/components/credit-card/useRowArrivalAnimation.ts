import { useLayoutEffect, useRef } from "react";
import { NARROW_VIEWPORT_MEDIA_QUERY } from "../../useIsNarrowViewport";
import { EASE_OUT } from "../../motion";
import { ARRIVAL_MS, ARRIVAL_TINT_MS, arrivalShifts } from "../../rowArrivalAnimation";

/** Attribute naming a row wrapper's arrival key (the identity `arrived` holds); read by the animation, not by CSS. */
const ROW_ARRIVAL_KEY_ATTR = "data-arrival-key";

const EMPTY: ReadonlySet<string> = new Set();

function matches(query: string): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}

/**
 * Animates the rows of `listRef` (direct children carrying `data-arrival-key`) right after the
 * commit that brought `arrived` in: each new row fades in under a tint, and every row below new
 * ones slides down from where it was, the new rows' heights above it (`arrivalShifts`). Nothing is
 * measured or kept between changes, and a commit with no arrival animates nothing: the list
 * growing, re-sorting or the page moving around it never moves a row. Phone width and reduced
 * motion (tint only) are read when the animation runs. `arrived` is a new set exactly when the
 * list's keys changed; `null` turns the animation off.
 */
export function useRowArrivalAnimation(arrived: ReadonlySet<string> | null) {
  const listRef = useRef<HTMLUListElement | null>(null);
  // StrictMode runs a layout effect twice in development: one animation per change.
  const animatedFor = useRef<ReadonlySet<string>>(EMPTY);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || arrived == null || arrived.size === 0 || animatedFor.current === arrived) return;
    animatedFor.current = arrived;
    const rows: { key: string; el: HTMLElement }[] = [];
    for (const el of list.children) {
      const key = el.getAttribute(ROW_ARRIVAL_KEY_ATTR);
      if (key != null && el instanceof HTMLElement) rows.push({ key, el });
    }
    if (rows.length === 0 || typeof rows[0]?.el.animate !== "function") return;
    const reducedMotion = matches("(prefers-reduced-motion: reduce)");
    const slide = !reducedMotion && !matches(NARROW_VIEWPORT_MEDIA_QUERY);
    const shifts = slide ? arrivalShifts(rows.map((r) => ({ key: r.key, height: r.el.offsetHeight })), arrived) : new Map<string, number>();
    for (const { key, el } of rows) {
      if (arrived.has(key)) {
        // The tint is read from the stylesheet (theme-aware) and handed to the animation as a colour:
        // keyframes do not resolve custom properties everywhere.
        const tint = getComputedStyle(el).getPropertyValue("--row-arrival-tint").trim();
        if (tint) el.animate([{ backgroundColor: tint }, { backgroundColor: "transparent" }], { duration: ARRIVAL_TINT_MS, easing: EASE_OUT });
        if (!reducedMotion) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ARRIVAL_MS, easing: EASE_OUT });
        continue;
      }
      const shift = shifts.get(key);
      if (shift != null) el.animate([{ transform: `translateY(${-shift}px)` }, { transform: "none" }], { duration: ARRIVAL_MS, easing: EASE_OUT });
    }
  }, [arrived]);
  return listRef;
}
