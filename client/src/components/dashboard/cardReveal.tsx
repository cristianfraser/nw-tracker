import { createContext, useContext, useRef, type ReactNode } from "react";
import { cn } from "../../cn";
import styles from "./cardReveal.module.css";

/**
 * How a strip's card figures draw (`CardFigures`): `pending` — the frame before the bundle, every
 * figure laid out hidden (its real element with zeros, so the card keeps its loaded height);
 * `reveal` — the figures that replace a pending frame, mounted fresh (no roll from 0) and faded
 * in; `plain` — everywhere else (a strip whose data was on hand, every card outside a strip).
 */
export type CardRevealState = "pending" | "reveal" | "plain";

const CardRevealContext = createContext<CardRevealState>("plain");

export function useCardRevealState(): CardRevealState {
  return useContext(CardRevealContext);
}

/**
 * The strip's reveal state: `pending` while its dash is the nav-framed one, then `reveal` for the
 * rest of this mount once a pending frame was shown; `plain` when real data was there from the start.
 */
export function CardRevealScope({ pending, children }: { pending: boolean; children: ReactNode }) {
  const sawPending = useRef(false);
  // A sticky flag: a replayed render sets it to the same value.
  // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
  if (pending) sawPending.current = true;
  const state: CardRevealState = pending ? "pending" : sawPending.current ? "reveal" : "plain";
  return <CardRevealContext.Provider value={state}>{children}</CardRevealContext.Provider>;
}

/** The class a revealed element fades in with (it must be mounted fresh to play). */
export function cardRevealClass(state: CardRevealState): string | undefined {
  return state === "pending" ? styles.pending : state === "reveal" ? styles.reveal : undefined;
}

/**
 * A card's figures (balance row, metrics): hidden while pending; remounted when the real values
 * arrive (keyed on the state), so they paint as they are and fade in.
 */
export function CardFigures({ className, children }: { className?: string; children: ReactNode }) {
  const state = useCardRevealState();
  return (
    <div
      key={state === "pending" ? "pending" : "shown"}
      className={cn(className, cardRevealClass(state))}
      aria-hidden={state === "pending" || undefined}
    >
      {children}
    </div>
  );
}
