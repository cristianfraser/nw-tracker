import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useChartTheme } from "../../chartTheme";

/** The content-box size of an element, tracked with a ResizeObserver (0 × 0 until measured). */
export function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setSize((prev) =>
      prev.width === el.clientWidth && prev.height === el.clientHeight
        ? prev
        : { width: el.clientWidth, height: el.clientHeight }
    );
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  // A theme can lay the page out anew: measured in its own commit, or the first frame draws the
  // other theme's size (the observer's update renders only after that frame).
  const theme = useChartTheme();
  useLayoutEffect(measure, [theme, measure]);
  return { ref, ...size };
}
