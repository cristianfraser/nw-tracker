import { useCallback, useState, type MouseEvent, type ReactNode } from "react";
import { CardSheet, type CardSheetContent } from "./CardSheet";

/** What a click on a card ignores: its own controls and links keep their meaning. */
const CARD_CONTROLS = "a, button, input, select, textarea, label, [role='button']";

/**
 * A strip card's sheet and how the card opens it: a click anywhere on the card that is not on one
 * of its controls (a link, a group row, the title's own button), and — for the keyboard — the
 * card's title button (`open`). Nothing when the card has no `content` (its pending frame).
 * The sheet mounts on the first open and stays, so it can play its closing transition.
 */
export function useCardSheet(content: CardSheetContent | undefined): {
  onCardClick: ((e: MouseEvent<HTMLElement>) => void) | undefined;
  open: (() => void) | undefined;
  /** The card in the demo's click log (`data-track`): the page it is about, where it has one. */
  track: string | undefined;
  sheet: ReactNode;
} {
  const [isOpen, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const show = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  if (!content) return { onCardClick: undefined, open: undefined, track: undefined, sheet: null };
  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    const target = e.target;
    // A click inside the sheet bubbles through the React tree (a portal) but not the card's DOM.
    if (!(target instanceof Element) || !e.currentTarget.contains(target)) return;
    if (target.closest(CARD_CONTROLS)) return;
    // Selecting a figure's text is not a tap.
    if (window.getSelection()?.toString()) return;
    show();
  };
  return {
    onCardClick,
    open: show,
    track: content.to ? `card:${content.to}` : "card",
    sheet: mounted ? <CardSheet open={isOpen} onClose={close} content={content} /> : null,
  };
}
