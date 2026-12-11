import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../cn";
import { MARQUEE_SLOT_ATTRIBUTE, MarqueeConveyor } from "./marqueeConveyor";
import styles from "./AppMarquee.module.css";

type Props = {
  children: ReactNode;
  /** Pixels per second, leftward. */
  speed?: number;
  className?: string;
};

/** How long the strip takes to slow to a stop under the pointer, and to pick up again. */
const HOVER_RAMP_MS = 280;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia(REDUCED_MOTION_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const onChange = () => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

/**
 * A figure inside a marquee that changes while it scrolls (a price, a day change). Its width is
 * locked while its copy is on screen, so a new value never moves what is around it: a wider one
 * overflows to its right, a narrower one leaves room. It takes its true width again when its
 * copy goes back on at the right end.
 */
export function MarqueeSlot({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn(styles.slot, className)} {...{ [MARQUEE_SLOT_ATTRIBUTE]: "" }}>
      {children}
    </span>
  );
}

/**
 * A strip of content scrolling leftward without end: copies of the content ride a conveyor
 * (`marqueeConveyor.ts`), which moves them on the compositor and puts a copy that has left the
 * strip back on at the right end. This component renders the copies; the conveyor places them.
 *
 * `children` must be elements, each a cell the conveyor moves on its own (a run of items with
 * their separators): text or a fragment's loose text directly under the marquee would stand still.
 * Keep a cell narrower than the window (`useMarqueeGroupSize`; see the conveyor's header).
 *
 * The pointer slows it to a stop and lets it pick up again. With reduced motion the strip stands
 * still and scrolls by hand.
 */
export function AppMarquee({ children, speed = 45, className }: Props) {
  const reducedMotion = usePrefersReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const [copyIds, setCopyIds] = useState<number[]>([0, 1]);
  const nextCopyId = useRef(2);
  const copyEls = useRef(new Map<number, HTMLDivElement>());
  const conveyorRef = useRef<MarqueeConveyor | null>(null);
  // The conveyor is created with the speed of the moment; later changes go through `setSpeed`.
  const speedRef = useRef(speed);

  useLayoutEffect(() => {
    if (reducedMotion) return;
    const root = rootRef.current;
    if (root == null) return;
    const conveyor = new MarqueeConveyor(root, speedRef.current, {
      addCopy: () => {
        const id = nextCopyId.current++;
        setCopyIds((ids) => [...ids, id]);
      },
      removeCopy: (id) => setCopyIds((ids) => ids.filter((other) => other !== id)),
    });
    conveyorRef.current = conveyor;
    return () => {
      conveyor.destroy();
      conveyorRef.current = null;
    };
  }, [reducedMotion]);

  useLayoutEffect(() => {
    speedRef.current = speed;
    conveyorRef.current?.setSpeed(speed);
  }, [speed]);

  // After every render: new copies are placed, new slots locked, waiting copies refreshed.
  useLayoutEffect(() => {
    conveyorRef.current?.sync(copyEls.current);
  });

  if (reducedMotion) {
    return (
      <div className={cn(styles.root, styles.still, className)}>
        <div className={styles.copy}>{children}</div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={cn(styles.root, className)}
      // A mouse only: a touch leaves no «pointer left» to start it again.
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") conveyorRef.current?.rampMotion(false, HOVER_RAMP_MS);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") conveyorRef.current?.rampMotion(true, HOVER_RAMP_MS);
      }}
    >
      {copyIds.map((id, i) => (
        <div
          key={id}
          ref={(el) => {
            if (el == null) copyEls.current.delete(id);
            else copyEls.current.set(id, el);
          }}
          className={styles.copy}
          // One copy speaks for all of them.
          aria-hidden={i > 0 || undefined}
        >
          {children}
        </div>
      ))}
    </div>
  );
}
