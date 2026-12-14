import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Closes a delivery row's open actions when a pointer goes down outside the row (another row's tap
 * included, so one row is open at a time). The row carries `data-delivery-row={id}`.
 */
export function useCloseOnOutsidePointer(open: boolean, id: string, close: () => void): void {
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const row = e.target instanceof Element ? e.target.closest("[data-delivery-row]") : null;
      if (row?.getAttribute("data-delivery-row") !== id) closeRef.current();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open, id]);
}
