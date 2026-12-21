import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { cn } from "../../cn";
import { MARQUEE_SLOT_ATTRIBUTE, MarqueeConveyor } from "./marqueeConveyor";
import styles from "./AppMarquee.module.css";

type Props = {
  children: ReactNode;
  /** Pixels per second, leftward. */
  speed?: number;
  className?: string;
};

/** True inside a copy of the content that is hidden from assistive tech. */
const SpareCopyContext = createContext(false);

/**
 * Whether this is rendered in a marquee copy other than the one that speaks for them all: nothing
 * in it may take keyboard focus (it still takes the pointer, so `inert` would be wrong).
 */
export function useInSpareMarqueeCopy(): boolean {
  return useContext(SpareCopyContext);
}

/** How long the strip takes to slow to a stop under the pointer, and to pick up again. */
const HOVER_RAMP_MS = 280;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** How far a pointer moves before it drags the strip (a shorter move is a tap). */
const DRAG_THRESHOLD_PX = 5;
/** The throw is read from the hand's last this many ms of movement. */
const INTENT_WINDOW_MS = 150;
/** The shortest stretch of movement whose speed counts (shorter ones are timing noise). */
const MIN_SPAN_MS = 24;
/** Movement samples kept, enough to cover the window after a rest. */
const SAMPLE_HISTORY_MS = 400;
/**
 * A hand that stops and lets go within this long still throws at full speed (letting go is
 * rarely at the very instant the hand stops).
 */
const REST_GRACE_MS = 80;
/** After the grace, the throw fades out over this long: a hand that rested longer throws nothing. */
const REST_FADE_MS = 250;
/** A move shorter than this is a resting hand's jitter, not movement: it does not reset the rest. */
const JITTER_PX = 1.5;
/** The fastest throw the strip takes (px/ms). */
const MAX_THROW_SPEED = 4;
/** After a touch lets go, the strip stands this long (to read) before starting again. */
const TOUCH_RESUME_DELAY_MS = 1000;
/** A click right after a drag ended is the drag's, not a tap. */
const CLICK_AFTER_DRAG_MS = 300;
/** A drag lets go once the pointer is this far above or below the strip (a hand drifts a little). */
const LEAVE_SLOP_Y_PX = 16;
/**
 * A drag lets go once the pointer is this close to the window's left or right edge: where the
 * strip runs to the edge, the pointer cannot leave it sideways.
 */
const VIEWPORT_EDGE_PX = 2;

type DragHandlers = {
  /** A pointer went down (`touch`: not a mouse). */
  onGrab: (touch: boolean) => void;
  /** The pointer dragged this far since the last call (rightward positive). */
  onDrag: (dxPx: number) => void;
  /**
   * The pointer let go, moving at this speed (px/ms, rightward positive; 0 for a tap or a cancel).
   * `away`: it was let go away from the strip (the pointer left it, another app took focus).
   */
  onRelease: (velocityPxPerMs: number, touch: boolean, away: boolean) => void;
};

type DragState = {
  pointerId: number;
  touch: boolean;
  startX: number;
  lastX: number;
  dragging: boolean;
  samples: { t: number; x: number }[];
};

/**
 * The throw the hand meant: the fastest stretch (at least `MIN_SPAN_MS` long) of its last
 * `INTENT_WINDOW_MS` of movement in the direction it was going. A hand slows before it lets go,
 * and the speed of its last instant reads as a stop the hand did not mean. Kept whole for a hand
 * that let go within `REST_GRACE_MS` of stopping, then fading (ease-out) to nothing over
 * `REST_FADE_MS` of rest.
 */
function releaseVelocity(samples: DragState["samples"], releasedAt: number): number {
  const last = samples.at(-1);
  if (last == null) return 0;
  const recent = samples.filter((sample) => last.t - sample.t <= INTENT_WINDOW_MS);
  const first = recent[0];
  if (first == null || first === last || last.t <= first.t) return 0;
  const direction = Math.sign(last.x - first.x);
  if (direction === 0) return 0;
  let intent = (last.x - first.x) / (last.t - first.t);
  for (let i = 1; i < recent.length; i++) {
    const end = recent[i];
    if (end == null) continue;
    // The latest start at least `MIN_SPAN_MS` before this sample.
    for (let j = i - 1; j >= 0; j--) {
      const start = recent[j];
      if (start == null || end.t - start.t < MIN_SPAN_MS) continue;
      const speed = (end.x - start.x) / (end.t - start.t);
      if (Math.sign(speed) === direction && Math.abs(speed) > Math.abs(intent)) intent = speed;
      break;
    }
  }
  const fade = Math.min(1, Math.max(0, releasedAt - last.t - REST_GRACE_MS) / REST_FADE_MS);
  const kept = intent * (1 - fade) ** 2;
  return Math.max(-MAX_THROW_SPEED, Math.min(MAX_THROW_SPEED, kept));
}

/** Every position the pointer reported since the last event (the browser batches them per frame). */
function pointerPositions(e: ReactPointerEvent<HTMLElement>): { t: number; clientX: number }[] {
  const native = e.nativeEvent;
  const batched = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
  return (batched.length > 0 ? batched : [native]).map((event) => ({ t: event.timeStamp, clientX: event.clientX }));
}

/**
 * Pointer handlers that drag the strip: the strip takes the pointer when it goes down (so it hears
 * every move), and a move past `DRAG_THRESHOLD_PX` drags; a shorter one stays a tap. `mouseOnly`:
 * touches are left to the browser (the still strip scrolls natively).
 *
 * The strip is only held while the pointer is on it: a pointer that leaves it (sideways, more
 * than `LEAVE_SLOP_Y_PX` above or below, or to the window's side edge) lets go there, as a
 * release, glide included. A drag also ends when its `pointerup` never comes: on a move that
 * has no button down (thrown, like a release), and on a lost capture or the window losing focus
 * (both without a glide).
 */
function useMarqueeDrag(handlers: DragHandlers, mouseOnly: boolean) {
  const drag = useRef<DragState | null>(null);
  const clickBlockedUntil = useRef(0);
  const onReleaseRef = useRef(handlers.onRelease);
  useLayoutEffect(() => {
    onReleaseRef.current = handlers.onRelease;
  });

  const finish = (pointerId: number | null, releasedAt: number, thrown: boolean, away: boolean) => {
    const state = drag.current;
    if (state == null || (pointerId != null && pointerId !== state.pointerId)) return;
    drag.current = null;
    if (state.dragging) clickBlockedUntil.current = performance.now() + CLICK_AFTER_DRAG_MS;
    const velocity = state.dragging && thrown ? releaseVelocity(state.samples, releasedAt) : 0;
    onReleaseRef.current(velocity, state.touch, away);
  };
  const end = (e: ReactPointerEvent<HTMLElement>, thrown: boolean, away = false) => finish(e.pointerId, e.timeStamp, thrown, away);

  // The window losing focus (another app, a dialog) takes the button's release with it.
  useEffect(() => {
    const onBlur = () => finish(null, performance.now(), false, true);
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      const touch = e.pointerType !== "mouse";
      if ((mouseOnly && touch) || e.button !== 0 || drag.current != null) return;
      drag.current = { pointerId: e.pointerId, touch, startX: e.clientX, lastX: e.clientX, dragging: false, samples: [] };
      e.currentTarget.setPointerCapture(e.pointerId);
      handlers.onGrab(touch);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const state = drag.current;
      if (state == null || e.pointerId !== state.pointerId) return;
      const box = e.currentTarget.getBoundingClientRect();
      const left = Math.max(box.left, VIEWPORT_EDGE_PX);
      const right = Math.min(box.right, window.innerWidth - VIEWPORT_EDGE_PX);
      const onStrip =
        e.clientX > left && e.clientX < right && e.clientY >= box.top - LEAVE_SLOP_Y_PX && e.clientY <= box.bottom + LEAVE_SLOP_Y_PX;
      // The button was let go and no `pointerup` reached us (some browsers skip it under a capture):
      // a release like any other, thrown; the rest fade covers a button let go long before.
      if (!state.touch && (e.buttons & 1) === 0) {
        end(e, true, !onStrip);
        return;
      }
      if (!state.dragging && Math.abs(e.clientX - state.startX) >= DRAG_THRESHOLD_PX) state.dragging = true;
      if (state.dragging) {
        // Up to the strip's edge: the part of the move past it is not the strip's.
        const clamp = (clientX: number) => Math.min(right, Math.max(left, clientX));
        const x = clamp(e.clientX);
        handlers.onDrag(x - state.lastX);
        state.lastX = x;
        for (const position of pointerPositions(e)) {
          const sampleX = clamp(position.clientX);
          const lastSample = state.samples.at(-1);
          if (lastSample == null || Math.abs(sampleX - lastSample.x) >= JITTER_PX) state.samples.push({ t: position.t, x: sampleX });
        }
        while (state.samples.length > 2 && e.timeStamp - (state.samples[0]?.t ?? e.timeStamp) > SAMPLE_HISTORY_MS) state.samples.shift();
      }
      if (!onStrip) {
        // Let go where it left, with the speed it had.
        end(e, true, true);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => end(e, true),
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => end(e, false),
    // After a `pointerup` this finds nothing to end; without one (capture dropped) it is the release.
    onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => end(e, false, true),
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
      if (performance.now() > clickBlockedUntil.current) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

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
 * The pointer slows it to a stop and lets it pick up again. A mouse or a finger can drag it
 * either way; let go, it glides on and slows to a stop (a finger's release then starts it again
 * after a pause, a mouse's when the pointer leaves). With reduced motion the strip stands still and
 * scrolls by hand (a finger natively, a mouse by dragging, without a glide).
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

  const conveyorDrag = useMarqueeDrag(
    {
      onGrab: () => conveyorRef.current?.grab(),
      onDrag: (dx) => conveyorRef.current?.dragBy(dx),
      onRelease: (velocity, touch, away) =>
        conveyorRef.current?.release(velocity, {
          // A mouse still over the strip: it starts again when it leaves.
          resume: touch || away ? true : undefined,
          resumeDelayMs: touch ? TOUCH_RESUME_DELAY_MS : 0,
          rampMs: HOVER_RAMP_MS,
        }),
    },
    false
  );
  const stillRef = useRef<HTMLDivElement>(null);
  const stillDrag = useMarqueeDrag(
    {
      onGrab: () => {},
      onDrag: (dx) => {
        if (stillRef.current != null) stillRef.current.scrollLeft -= dx;
      },
      onRelease: () => {},
    },
    true
  );

  if (reducedMotion) {
    return (
      <div ref={stillRef} className={cn(styles.root, styles.still, className)} {...stillDrag}>
        <div className={styles.copy}>{children}</div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={cn(styles.root, styles.moving, className)}
      {...conveyorDrag}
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
          <SpareCopyContext.Provider value={i > 0}>{children}</SpareCopyContext.Provider>
        </div>
      ))}
    </div>
  );
}
