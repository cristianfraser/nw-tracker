import { useCallback, useEffect, useRef, useState } from "react";

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 180;
/** A card opened this soon after another closed (or while one is open) opens at once. */
const WARM_MS = 400;

// Shared by every hover card: while the pointer scans from one card's trigger to the next, the
// next opens with no delay (the first one already said «hovering here shows a card»).
// The open cards' closers: a card that opens at once closes the others at once too, so two
// never show together while their close delays run.
const openClosers = new Set<() => void>();
let lastClosedAt = -Infinity;

function hoverCardsWarm(): boolean {
  return openClosers.size > 0 || performance.now() - lastClosedAt < WARM_MS;
}

/**
 * The open state of a hover card: `schedule` opens or closes it after a short delay (so a pointer
 * crossing the trigger opens nothing, and one moving from the trigger onto the card keeps it
 * open) — no delay to open while another card is open or has just closed —, `cancel` drops a
 * pending change, `toggle` is the tap (touch screens have no hover). `openDelayMs` (default 120)
 * is the first card's wait; 0 opens at once.
 */
export function useHoverCard({ openDelayMs = OPEN_DELAY_MS }: { openDelayMs?: number } = {}) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const closeNow = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    openClosers.add(closeNow);
    return () => {
      openClosers.delete(closeNow);
      lastClosedAt = performance.now();
    };
  }, [open, closeNow]);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const schedule = useCallback((next: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (next && (openDelayMs <= 0 || hoverCardsWarm())) {
      for (const close of [...openClosers]) close();
      setOpen(true);
      return;
    }
    timer.current = setTimeout(() => setOpen(next), next ? openDelayMs : CLOSE_DELAY_MS);
  }, [openDelayMs]);
  const toggle = useCallback(() => {
    cancel();
    setOpen((o) => !o);
  }, [cancel]);
  useEffect(() => cancel, [cancel]);

  return { open, setOpen, schedule, cancel, toggle };
}
