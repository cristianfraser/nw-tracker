/**
 * The marquee's conveyor: copies of one content move leftward at a constant speed, and a copy
 * that has left the strip goes back on at the right end.
 *
 * - Every cell (a direct child of a copy) runs the SAME long linear transform animation on the
 *   compositor, all on one start time, so they move as one piece: no loop restart, so no seam
 *   that depends on main-thread timing. A cell is what moves, not a track holding everything:
 *   Firefox keeps an animation on the compositor only while the animated element is not much
 *   larger than the window, and animates anything bigger on the main thread, where every busy
 *   moment of the page shows as a stutter.
 * - A clock (an animation with no target) is the position: `clock.currentTime`. The cells'
 *   animations follow its start time, rate and pause.
 * - Each copy sits at its own x (a plain transform), so copies may differ in width.
 * - A slot (`[data-marquee-slot]`: a figure that changes) is locked to the width it measured.
 *   A figure that changes while on screen overflows or leaves room inside its slot and moves
 *   nothing around it. A copy's slots get their true widths back only while the copy is off
 *   screen: when it goes back on at the right end, or while it waits there.
 */

/** Marks a figure whose width is locked while its copy is on screen. */
export const MARQUEE_SLOT_ATTRIBUTE = "data-marquee-slot";
const LOCKED_ATTRIBUTE = "data-marquee-locked";

/** The animations' length; the clock is set back to zero long before (see `REBASE_PX`). */
const RUN_PX = 1_000_000;
/** Travel after which positions are shifted back to zero, to keep transforms small. */
const REBASE_PX = 200_000;
/** The same, when the tab is hidden and nobody can see the restart. */
const REBASE_HIDDEN_PX = 20_000;
/** A copy this close to the strip's right edge counts as on screen. */
const OFFSCREEN_MARGIN_PX = 48;
/** The slowest the track moves before it is paused under the pointer. */
const SLOWEST_RATE = 0.05;

type PlacedCopy = { id: number; el: HTMLElement; x: number; width: number };

type ConveyorHooks = {
  /** One more copy is needed to cover the strip. */
  addCopy: () => void;
  /** This copy left the strip and is not needed any more. */
  removeCopy: (id: number) => void;
};

function measuredWidth(el: Element): number {
  return el.getBoundingClientRect().width;
}

/** Locks every slot of a copy to its true width (`onlyNew`: only the slots not locked yet). */
function lockSlots(copy: HTMLElement, onlyNew: boolean): void {
  const selector = onlyNew ? `[${MARQUEE_SLOT_ATTRIBUTE}]:not([${LOCKED_ATTRIBUTE}])` : `[${MARQUEE_SLOT_ATTRIBUTE}]`;
  const slots = [...copy.querySelectorAll<HTMLElement>(selector)];
  if (slots.length === 0) return;
  for (const slot of slots) slot.style.width = "";
  const widths = slots.map(measuredWidth);
  slots.forEach((slot, i) => {
    slot.style.width = `${widths[i]}px`;
    slot.setAttribute(LOCKED_ATTRIBUTE, "");
  });
}

export class MarqueeConveyor {
  /** Copies on the track, left to right. */
  private placed: PlacedCopy[] = [];
  private els = new Map<number, HTMLElement>();
  /** The position: an animation with no target, which the cells' animations follow. */
  private clock: Animation;
  private cellAnimations = new Map<Element, Animation>();
  private recycleTimer: number | null = null;
  private rampFrame: number | null = null;
  private readonly resizeObserver: ResizeObserver;
  /**
   * Watches each copy's cells: content can re-render without the marquee itself (the track
   * re-grouping its items when the window is resized), and a new cell has no animation until the
   * conveyor gives it one — it would stand still, or sit far right of the strip, off screen.
   */
  private readonly cellObserver: MutationObserver;
  private destroyed = false;
  /** A copy was asked for and has not been rendered yet. */
  private awaitingCopy = false;

  constructor(
    private readonly root: HTMLElement,
    private speed: number,
    private readonly hooks: ConveyorHooks
  ) {
    this.clock = this.startClock(0, 1, false);
    this.resizeObserver = new ResizeObserver((entries) => this.onResize(entries));
    this.resizeObserver.observe(root);
    this.cellObserver = new MutationObserver(() => this.onCellsChanged());
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    // Slots measured before the fonts arrived are locked to the fallback font's widths.
    void document.fonts.ready.then(() => {
      if (this.destroyed) return;
      for (const copy of this.placed) lockSlots(copy.el, false);
      this.remeasureFrom(0);
      this.cover();
    });
  }

  /** After every render: the copies now in the DOM, by id. */
  sync(els: ReadonlyMap<number, HTMLElement>): void {
    this.awaitingCopy = false;
    for (const [id, el] of this.els) {
      if (els.get(id) !== el) {
        this.resizeObserver.unobserve(el);
        this.els.delete(id);
        this.observeCells();
      }
    }
    this.placed = this.placed.filter((copy) => this.els.has(copy.id));
    for (const [id, el] of [...els].sort((a, b) => a[0] - b[0])) {
      if (this.els.has(id)) continue;
      this.els.set(id, el);
      lockSlots(el, false);
      // The first copy starts at the strip's left edge; every other one goes on at the right end.
      const copy: PlacedCopy = { id, el, x: this.placed.length === 0 ? this.travelledPx() : this.rightEdgePx(), width: measuredWidth(el) };
      this.place(copy);
      this.placed.push(copy);
      this.resizeObserver.observe(el);
      this.cellObserver.observe(el, { childList: true });
    }
    // A slot that mounted since (an item added, a figure's wrapper changed) is locked as it is.
    for (const copy of this.placed) lockSlots(copy.el, true);
    this.animateCells();
    this.refreshWaitingCopies();
    this.cover();
    this.scheduleRecycle();
  }

  setSpeed(speed: number): void {
    if (speed === this.speed) return;
    // Positions are distances: start again from zero at the new speed, with new animations
    // (their length follows the speed).
    const travelled = this.travelledPx();
    const paused = this.clock.playState === "paused";
    const rate = this.clock.playbackRate;
    this.clock.cancel();
    for (const animation of this.cellAnimations.values()) animation.cancel();
    this.cellAnimations.clear();
    this.speed = speed;
    this.clock = this.startClock(0, rate, paused);
    this.shiftCopies(-travelled);
    this.animateCells();
    this.scheduleRecycle();
  }

  /**
   * Slows to a stop (`moving` false) or picks up again, over `rampMs`. The stop itself is a
   * pause: the rate only goes down to `SLOWEST_RATE`, never to zero or below, where the browser
   * takes the animations off the compositor.
   */
  rampMotion(moving: boolean, rampMs: number): void {
    if (this.rampFrame != null) cancelAnimationFrame(this.rampFrame);
    this.rampFrame = null;
    if (moving && this.clock.playState === "paused") this.resumeClock(SLOWEST_RATE);
    const target = moving ? 1 : SLOWEST_RATE;
    const from = this.clock.playbackRate;
    let startedAt: number | null = null;
    const step = (now: number) => {
      if (this.destroyed) return;
      // The first frame's own time is the start: a frame can be stamped before the call was made.
      startedAt ??= now;
      const progress = Math.min(1, Math.max(0, (now - startedAt) / rampMs));
      // Ease-out: most of the change early, a soft landing.
      const eased = 1 - (1 - progress) ** 3;
      this.clock.playbackRate = from + (target - from) * eased;
      if (progress < 1) {
        this.followClock();
        this.rampFrame = requestAnimationFrame(step);
        return;
      }
      this.rampFrame = null;
      if (!moving) this.pauseClock();
      this.followClock();
      this.scheduleRecycle();
    };
    this.rampFrame = requestAnimationFrame(step);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.recycleTimer != null) clearTimeout(this.recycleTimer);
    if (this.rampFrame != null) cancelAnimationFrame(this.rampFrame);
    this.resizeObserver.disconnect();
    this.cellObserver.disconnect();
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.clock.cancel();
    for (const animation of this.cellAnimations.values()) animation.cancel();
    this.cellAnimations.clear();
  }

  private runMs(): number {
    return (RUN_PX / this.speed) * 1000;
  }

  private timelineNow(): number {
    return Number(document.timeline.currentTime ?? 0);
  }

  /** A clock at `timeMs`, running or paused. Start times are set outright: nothing is ever pending. */
  private startClock(timeMs: number, playbackRate: number, paused: boolean): Animation {
    const clock = new Animation(new KeyframeEffect(null, null, { duration: this.runMs(), fill: "forwards" }), document.timeline);
    clock.playbackRate = playbackRate;
    if (paused) {
      clock.pause();
      clock.currentTime = timeMs;
    } else {
      clock.startTime = this.timelineNow() - timeMs / playbackRate;
    }
    return clock;
  }

  /** Stops the clock where it is, at once (a bare `pause()` waits for a frame). */
  private pauseClock(): void {
    const at = Number(this.clock.currentTime ?? 0);
    this.clock.pause();
    this.clock.currentTime = at;
  }

  /** Starts a paused clock from where it stopped, at once (a bare `play()` waits for a frame). */
  private resumeClock(playbackRate: number): void {
    const at = Number(this.clock.currentTime ?? 0);
    this.clock.playbackRate = playbackRate;
    this.clock.startTime = this.timelineNow() - at / playbackRate;
  }

  /** Puts one cell animation on the clock's rate and time. */
  private follow(animation: Animation): void {
    animation.playbackRate = this.clock.playbackRate;
    if (this.clock.playState === "paused") {
      animation.pause();
      animation.currentTime = this.clock.currentTime;
    } else {
      animation.startTime = this.clock.startTime;
    }
  }

  private followClock(): void {
    for (const animation of this.cellAnimations.values()) this.follow(animation);
  }

  /** Every cell of every copy gets its animation; those of cells that left the DOM are dropped. */
  private animateCells(): void {
    for (const [cell, animation] of this.cellAnimations) {
      if (cell.isConnected) continue;
      animation.cancel();
      this.cellAnimations.delete(cell);
    }
    for (const copy of this.placed) {
      for (const cell of copy.el.children) {
        if (this.cellAnimations.has(cell)) continue;
        const animation = cell.animate(
          [{ transform: "translate3d(0, 0, 0)" }, { transform: `translate3d(${-RUN_PX}px, 0, 0)` }],
          { duration: this.runMs(), easing: "linear", fill: "forwards" }
        );
        this.follow(animation);
        this.cellAnimations.set(cell, animation);
      }
    }
  }

  /** How far the cells have moved: the strip shows the copies from here on. */
  private travelledPx(): number {
    return (Number(this.clock.currentTime ?? 0) / 1000) * this.speed;
  }

  private stripPx(): number {
    return measuredWidth(this.root);
  }

  private rightEdgePx(): number {
    const last = this.placed.at(-1);
    return last == null ? this.travelledPx() : last.x + last.width;
  }

  private place(copy: PlacedCopy): void {
    copy.el.style.transform = `translate3d(${copy.x}px, 0, 0)`;
  }

  /** Reads the copies' widths from `from` on and keeps each one right after the one before. */
  private remeasureFrom(from: number): void {
    for (let i = from; i < this.placed.length; i++) {
      const copy = this.placed[i];
      const before = i === 0 ? null : this.placed[i - 1];
      if (copy == null) continue;
      copy.width = measuredWidth(copy.el);
      if (before != null) copy.x = before.x + before.width;
      this.place(copy);
    }
  }

  /** Copies waiting off screen at the right take their true widths: nobody sees them move. */
  private refreshWaitingCopies(): void {
    const visibleRight = this.travelledPx() + this.stripPx() + OFFSCREEN_MARGIN_PX;
    const first = this.placed.findIndex((copy) => copy.x > visibleRight);
    if (first < 0) return;
    for (let i = first; i < this.placed.length; i++) {
      const copy = this.placed[i];
      if (copy != null) lockSlots(copy.el, false);
    }
    this.remeasureFrom(first);
  }

  /** Whether the copies after the leftmost `skip` still cover the strip once those have left. */
  private coveredWithout(skip: number): boolean {
    const leaving = this.placed[skip - 1];
    if (leaving == null) return false;
    return this.rightEdgePx() >= leaving.x + leaving.width + this.stripPx();
  }

  /** Asks for one more copy while the others would not cover the strip after the leftmost leaves. */
  private cover(): void {
    if (this.awaitingCopy || this.placed.length === 0 || this.stripPx() <= 0) return;
    if (this.placed.every((copy) => copy.width <= 0)) return; // nothing to show: no number of copies covers
    if (this.coveredWithout(1)) return;
    this.awaitingCopy = true;
    this.hooks.addCopy();
  }

  /** Copies that left the strip go back on at the right end, with their true widths. */
  private recycle = (): void => {
    // Also called directly (the tab coming back): a pending timer would fire a second time.
    if (this.recycleTimer != null) clearTimeout(this.recycleTimer);
    this.recycleTimer = null;
    if (this.destroyed) return;
    const travelled = this.travelledPx();
    // Everything is behind (a long time hidden): start again at the strip's left edge.
    if (this.placed.length > 0 && this.rightEdgePx() <= travelled) {
      const first = this.placed[0];
      if (first != null) {
        first.x = travelled;
        for (const copy of this.placed) lockSlots(copy.el, false);
        this.remeasureFrom(0);
      }
    }
    for (let guard = this.placed.length; guard > 0; guard--) {
      const first = this.placed[0];
      if (first == null || first.x + first.width > travelled) break;
      if (this.placed.length > 2 && this.coveredWithout(2)) {
        // More copies than the strip needs (it got narrower): this one is dropped.
        this.placed.shift();
        this.hooks.removeCopy(first.id);
        continue;
      }
      this.placed.shift();
      lockSlots(first.el, false);
      first.width = measuredWidth(first.el);
      first.x = this.rightEdgePx();
      this.place(first);
      this.placed.push(first);
    }
    if (this.travelledPx() > REBASE_PX) this.rebase();
    this.cover();
    this.scheduleRecycle();
  };

  private scheduleRecycle(): void {
    if (this.recycleTimer != null) clearTimeout(this.recycleTimer);
    this.recycleTimer = null;
    const first = this.placed[0];
    const rate = this.clock.playbackRate;
    // Paused under the pointer: the ramp back up schedules again.
    if (first == null || this.clock.playState === "paused") return;
    const remainingPx = first.x + first.width - this.travelledPx();
    this.recycleTimer = window.setTimeout(this.recycle, Math.max(50, (remainingPx / (this.speed * rate)) * 1000 + 50));
  }

  private shiftCopies(byPx: number): void {
    for (const copy of this.placed) {
      copy.x += byPx;
      this.place(copy);
    }
  }

  /** Shifts every copy back by the distance travelled and sets the clock back to zero. */
  private rebase(): void {
    const travelled = this.travelledPx();
    this.clock.currentTime = 0;
    this.shiftCopies(-travelled);
    this.followClock();
  }

  private onVisibilityChange = (): void => {
    if (document.visibilityState === "hidden") {
      if (this.travelledPx() > REBASE_HIDDEN_PX) this.rebase();
      return;
    }
    // Timers were throttled while hidden: catch up before the strip is seen.
    this.recycle();
  };

  /** A MutationObserver cannot unobserve one target: it is reset to the copies still on the track. */
  private observeCells(): void {
    this.cellObserver.disconnect();
    for (const el of this.els.values()) this.cellObserver.observe(el, { childList: true });
  }

  /** Cells were added or removed inside a copy (a re-render of the content alone): as after a sync. */
  private onCellsChanged(): void {
    if (this.destroyed) return;
    for (const copy of this.placed) lockSlots(copy.el, true);
    this.animateCells();
    this.refreshWaitingCopies();
    this.cover();
    this.scheduleRecycle();
  }

  private onResize(entries: ResizeObserverEntry[]): void {
    if (this.destroyed) return;
    // A copy whose width changed outside its slots (a label in another language, an item added):
    // the copies after it follow.
    const changed = this.placed.findIndex(
      (copy) => entries.some((entry) => entry.target === copy.el) && Math.abs(measuredWidth(copy.el) - copy.width) > 0.01
    );
    if (changed >= 0) this.remeasureFrom(changed);
    this.cover();
    this.scheduleRecycle();
  }
}
