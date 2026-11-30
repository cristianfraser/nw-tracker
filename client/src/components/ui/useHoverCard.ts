import { useCallback, useEffect, useRef, useState } from "react";

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 180;

/**
 * The open state of a hover card: `schedule` opens or closes it after a short delay (so a pointer
 * crossing the trigger opens nothing, and one moving from the trigger onto the card keeps it
 * open), `cancel` drops a pending change, `toggle` is the tap (touch screens have no hover).
 */
export function useHoverCard() {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const schedule = useCallback((next: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), next ? OPEN_DELAY_MS : CLOSE_DELAY_MS);
  }, []);
  const toggle = useCallback(() => {
    cancel();
    setOpen((o) => !o);
  }, [cancel]);
  useEffect(() => cancel, [cancel]);

  return { open, setOpen, schedule, cancel, toggle };
}
