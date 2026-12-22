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
 *   screen: when it goes back on at the right end, or while it waits there. A lock far off from
 *   its figure (`SLOT_HEAL_PX`: measured at a bad moment) is fixed on screen at the next render.
 * - A hand can hold the strip (`grab`), move it either way (`dragBy`) and let go (`release`),
 *   which glides on with the hand's speed and eases into the cruise (or to a stop, when the
 *   strip is to stand: a pointer over it, a touch's pause before it starts again). Meanwhile the clock is paused and
 *   set by hand, and a copy that a backward drag uncovers on the left comes over from the right.
 * - Stepped (`TickerStepping`, a theme's ticker): the clock never runs. Timers move it a step at a
 *   time on whole pixels, as a hand would, on the beat `tickerSchedule.ts` gives, glitches included.
 *   A stop is immediate, with no ramp. A held or gliding strip moves as ever but is drawn only on a
 *   beat (`interactiveStepMs`); the steps start again after the beat that draws where it ended.
 */
import { createSampleHold, createTickerSchedule, type TickerEvent, type TickerStepping } from "./tickerSchedule";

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
/** While held by hand, the position is kept at least this far from zero (a drag goes backwards). */
const HELD_FLOOR_PX = 2_000;
/** Where a held position is put back when it nears zero or `REBASE_PX`. */
const HELD_REBASE_TO_PX = 20_000;
/** The glide after a release closes on its end speed by e every this many ms (a phone's scroll feel). */
const GLIDE_TIME_CONSTANT_MS = 450;
/** A release slower than this (px/ms) does not glide; a glide toward a stop ends below it. */
const GLIDE_MIN_SPEED = 0.02;
/** A glide into the cruise hands over to it this close to its speed (px/ms). */
const GLIDE_CRUISE_HANDOVER = 0.003;
/** The longest frame a glide steps over at once (a frame lost to the main thread). */
const GLIDE_MAX_STEP_MS = 50;
/** Stepped: how much of a late timer the next waits make up, so the beat does not drift. */
const STEP_MAX_CATCH_UP_MS = 50;

export type MarqueeReleaseOptions = {
  /** Start again after the glide (a touch); omitted, the last `rampMotion` decides (a mouse still over the strip). */
  resume?: boolean;
  /** How long the strip stands before starting again. */
  resumeDelayMs: number;
  /** How long it takes to get back to full speed. */
  rampMs: number;
};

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

/**
 * A locked slot whose content is off from its width by more than this has a wrong lock (one
 * measured at a bad moment, or a figure that changed far more than a price tick), however it got
 * there: it is locked again to what it holds. Smaller drifts are the lock doing its job.
 */
const SLOT_HEAL_PX = 24;

/**
 * Locks again, to their true widths, the slots whose locked width is far off from their content
 * (`SLOT_HEAL_PX`). Both widths are read in the same box space, so a transform on the page
 * cancels out of the comparison.
 */
function healSlots(copy: HTMLElement): void {
  const range = document.createRange();
  const stale: HTMLElement[] = [];
  for (const slot of copy.querySelectorAll<HTMLElement>(`[${LOCKED_ATTRIBUTE}]`)) {
    range.selectNodeContents(slot);
    const content = range.getBoundingClientRect().width;
    if (Math.abs(measuredWidth(slot) - content) > SLOT_HEAL_PX) stale.push(slot);
  }
  range.detach();
  if (stale.length === 0) return;
  for (const slot of stale) slot.style.width = "";
  const widths = stale.map(measuredWidth);
  stale.forEach((slot, i) => {
    slot.style.width = `${widths[i]}px`;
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
  /** Held by a hand, or gliding after it let go: the clock is paused and set by hand. */
  private held = false;
  private glideFrame: number | null = null;
  private resumeTimer: number | null = null;
  /** Whether the strip should move once nothing holds it (the pointer over it says no). */
  private wantsMotion = true;
  private releaseOptions: MarqueeReleaseOptions = { resumeDelayMs: 0, rampMs: 0 };
  /** Stepped: the schedule's events, the one being waited for, and its timer. */
  private readonly nextTick: (() => TickerEvent & { afterMs: number }) | null;
  private pendingTick: (TickerEvent & { afterMs: number }) | null = null;
  private tickTimer: number | null = null;
  /** When the waited-for event is due (`performance.now`), null while stopped. */
  private tickDue: number | null = null;
  /** Stepped: the held or gliding position, drawn on its own beat, and the beat's timer. */
  private sampled: ReturnType<typeof createSampleHold> | null = null;
  private sampleTimer: number | null = null;

  constructor(
    private readonly root: HTMLElement,
    private speed: number,
    private readonly hooks: ConveyorHooks,
    private readonly stepping: TickerStepping | null = null
  ) {
    // Stepped, the steps set the speed (what a glide hands over to), not the caller.
    if (stepping != null) this.speed = (stepping.stepPx / stepping.stepMs) * 1000;
    this.nextTick = stepping != null ? createTickerSchedule(stepping, Math.random) : null;
    this.clock = this.startClock(0, 1, stepping != null);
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
    this.startStepping();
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
    // A slot that mounted since (an item added, a figure's wrapper changed) is locked as it is;
    // one whose lock no longer fits its figure is locked again (the copy's resize moves the rest).
    for (const copy of this.placed) {
      lockSlots(copy.el, true);
      healSlots(copy.el);
    }
    this.animateCells();
    this.refreshWaitingCopies();
    this.cover();
    this.scheduleRecycle();
  }

  setSpeed(speed: number): void {
    if (this.stepping != null || speed === this.speed) return;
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
    this.wantsMotion = moving;
    // Held or gliding: the release starts it again (or not) once the hand is done.
    if (this.held) return;
    this.cancelResume();
    if (this.rampFrame != null) cancelAnimationFrame(this.rampFrame);
    this.rampFrame = null;
    if (this.stepping != null) {
      if (moving) this.startStepping();
      else this.stopStepping();
      return;
    }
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

  /** A hand holds the strip: it stops where it is, at once (a glide in progress too). */
  grab(): void {
    if (this.destroyed) return;
    this.cancelResume();
    if (this.rampFrame != null) cancelAnimationFrame(this.rampFrame);
    this.rampFrame = null;
    if (this.glideFrame != null) cancelAnimationFrame(this.glideFrame);
    this.glideFrame = null;
    this.held = true;
    this.stopStepping();
    if (this.clock.playState !== "paused") this.pauseClock();
    this.followClock();
    this.scheduleRecycle();
    this.startSampling();
  }

  /** The hand moved `dxPx` (rightward positive): the strip moves with it. */
  dragBy(dxPx: number): void {
    if (!this.held || this.glideFrame != null || dxPx === 0) return;
    this.moveHeld(-dxPx);
  }

  /**
   * The hand let go, moving at `velocityPxPerMs` (rightward positive): the strip glides on and
   * eases into the cruise when it is to move at once, else slows to a stop and starts again if
   * it should (`options`). The end is decided each frame: a pointer coming over the strip
   * mid-glide turns it toward a stop.
   */
  release(velocityPxPerMs: number, options: MarqueeReleaseOptions): void {
    if (!this.held || this.destroyed) return;
    this.releaseOptions = options;
    if (options.resume !== undefined) this.wantsMotion = options.resume;
    // The strip moves against the hand's direction in position terms: a rightward fling goes back.
    let velocity = -velocityPxPerMs;
    if (Math.abs(velocity) < GLIDE_MIN_SPEED) {
      this.settle();
      return;
    }
    let lastAt: number | null = null;
    const step = (now: number) => {
      if (this.destroyed) return;
      const dt = lastAt == null ? 0 : Math.min(GLIDE_MAX_STEP_MS, Math.max(0, now - lastAt));
      lastAt = now;
      this.moveHeld(velocity * dt);
      const intoCruise = this.wantsMotion && this.releaseOptions.resumeDelayMs === 0;
      const endSpeed = intoCruise ? this.speed / 1000 : 0;
      velocity = endSpeed + (velocity - endSpeed) * Math.exp(-dt / GLIDE_TIME_CONSTANT_MS);
      if (intoCruise && Math.abs(velocity - endSpeed) < GLIDE_CRUISE_HANDOVER) {
        this.glideFrame = null;
        this.cruiseOn();
        return;
      }
      if (!intoCruise && Math.abs(velocity) < GLIDE_MIN_SPEED) {
        this.glideFrame = null;
        this.settle();
        return;
      }
      this.glideFrame = requestAnimationFrame(step);
    };
    this.glideFrame = requestAnimationFrame(step);
  }

  destroy(): void {
    this.destroyed = true;
    this.stopStepping();
    this.dropSampling();
    this.cancelResume();
    if (this.glideFrame != null) cancelAnimationFrame(this.glideFrame);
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
    const x = this.stepping != null ? Math.round(copy.x) : copy.x;
    copy.el.style.transform = `translate3d(${x}px, 0, 0)`;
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
    this.recycleForward();
    // Held: the position is kept in range by `setHeldPosition`.
    if (!this.held && this.sampled == null && this.travelledPx() > REBASE_PX) this.rebase();
    this.cover();
    this.scheduleRecycle();
  };

  /** Copies that left the strip on the left go back on at the right end. */
  private recycleForward(): void {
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
  }

  /**
   * A backward drag uncovered the strip's left edge: the rightmost copy, while it waits off screen
   * at the right, comes over to the left end, with its true widths (nobody sees it move).
   */
  private recycleBackward(): void {
    const travelled = this.travelledPx();
    const visibleRight = travelled + this.stripPx() + OFFSCREEN_MARGIN_PX;
    for (let guard = this.placed.length; guard > 0; guard--) {
      const first = this.placed[0];
      const last = this.placed.at(-1);
      if (first == null || last == null || first === last || first.x <= travelled || last.x < visibleRight) break;
      this.placed.pop();
      lockSlots(last.el, false);
      last.width = measuredWidth(last.el);
      last.x = first.x - last.width;
      this.place(last);
      this.placed.unshift(last);
    }
  }

  /** Held: moves by `byPx`; stepped, it is drawn at the next beat. */
  private moveHeld(byPx: number): void {
    if (this.sampled != null) this.sampled.move(byPx);
    else this.setHeldPosition(this.travelledPx() + byPx);
  }

  /** Stepped: starts drawing the held position on its beat (a beat still running goes on). */
  private startSampling(): void {
    if (this.stepping == null || this.sampled != null) return;
    this.sampled = createSampleHold(Math.round(this.travelledPx()), this.stepping.interactiveStepMs, performance.now());
    this.waitForSample();
  }

  private waitForSample(): void {
    if (this.sampled == null) return;
    this.sampleTimer = window.setTimeout(this.onSample, this.sampled.dueIn(performance.now()));
  }

  private onSample = (): void => {
    const sampled = this.sampled;
    if (sampled == null) return;
    const { beat, px } = sampled.sample(performance.now());
    if (px != null) this.drawSample(px);
    // Let go and done gliding, its end drawn: the steps take over.
    if (beat && !this.held) {
      this.dropSampling();
      this.startStepping();
      return;
    }
    this.waitForSample();
  };

  private drawSample(px: number): void {
    const drawn = this.setHeldPosition(px);
    this.sampled?.shift(drawn - px);
  }

  private dropSampling(): void {
    if (this.sampleTimer != null) clearTimeout(this.sampleTimer);
    this.sampleTimer = null;
    this.sampled = null;
  }

  /**
   * Held or stepped: the clock is set to `px` by hand, kept away from zero and `REBASE_PX`, the
   * strip kept covered.
   */
  private setHeldPosition(px: number): number {
    let at = this.stepping != null ? Math.round(px) : px;
    if (at < HELD_FLOOR_PX || at > REBASE_PX) {
      this.shiftCopies(HELD_REBASE_TO_PX - at);
      at = HELD_REBASE_TO_PX;
    }
    this.clock.currentTime = (at / this.speed) * 1000;
    this.followClock();
    this.recycleForward();
    this.recycleBackward();
    this.cover();
    return at;
  }

  /** A glide reached the cruise's speed: the clock runs again from here, at full rate. */
  private cruiseOn(): void {
    this.held = false;
    this.cancelResume();
    if (this.stepping != null) {
      this.startStepping();
      return;
    }
    this.resumeClock(1);
    this.followClock();
    this.scheduleRecycle();
  }

  /** Nothing holds the strip any more: it starts again after the release's pause, or stays. */
  private settle(): void {
    this.held = false;
    this.cancelResume();
    if (!this.wantsMotion) return;
    const { resumeDelayMs, rampMs } = this.releaseOptions;
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null;
      if (!this.destroyed && !this.held) this.rampMotion(true, rampMs);
    }, resumeDelayMs);
  }

  /** Waits for the schedule's next event, unless the strip is to stand. */
  private startStepping(): void {
    if (this.nextTick == null || this.tickTimer != null) return;
    if (this.destroyed || this.held || this.sampled != null || !this.wantsMotion || document.visibilityState === "hidden") return;
    this.pendingTick ??= this.nextTick();
    const now = performance.now();
    this.tickDue = Math.max(this.tickDue ?? now, now - STEP_MAX_CATCH_UP_MS) + this.pendingTick.afterMs;
    this.tickTimer = window.setTimeout(this.onTick, this.tickDue - now);
  }

  /** Nothing moves or glitches until the next start, which waits for the same event again. */
  private stopStepping(): void {
    if (this.tickTimer != null) clearTimeout(this.tickTimer);
    this.tickTimer = null;
    this.tickDue = null;
    if (this.nextTick != null) this.paintGlitch("", "");
  }

  private onTick = (): void => {
    this.tickTimer = null;
    const tick = this.pendingTick;
    this.pendingTick = null;
    if (tick?.kind === "step") this.setHeldPosition(this.travelledPx() + tick.px);
    else if (tick?.kind === "nudge") this.paintGlitch(`${tick.dx}px ${tick.dy}px`, "");
    else if (tick?.kind === "missing") this.paintGlitch("", "0");
    else if (tick?.kind === "restore") this.paintGlitch("", "");
    this.startStepping();
  };

  /** A glitch frame, on the copies: `translate` adds to each one's place; empty values restore. */
  private paintGlitch(translate: string, opacity: string): void {
    for (const copy of this.placed) {
      copy.el.style.translate = translate;
      copy.el.style.opacity = opacity;
    }
  }

  private cancelResume(): void {
    if (this.resumeTimer != null) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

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
      this.stopStepping();
      // Nobody sees it: what waits for a beat is drawn now.
      if (this.sampled != null) {
        this.drawSample(this.sampled.flush());
        if (!this.held) this.dropSampling();
      }
      // Held: the position is kept in range by `setHeldPosition`.
      if (!this.held && this.travelledPx() > REBASE_HIDDEN_PX) this.rebase();
      return;
    }
    // Timers were throttled while hidden: catch up before the strip is seen.
    this.recycle();
    this.startStepping();
  };

  /** A MutationObserver cannot unobserve one target: it is reset to the copies still on the track. */
  private observeCells(): void {
    this.cellObserver.disconnect();
    for (const el of this.els.values()) this.cellObserver.observe(el, { childList: true });
  }

  /** Cells were added or removed inside a copy (a re-render of the content alone): as after a sync. */
  private onCellsChanged(): void {
    if (this.destroyed) return;
    for (const copy of this.placed) {
      lockSlots(copy.el, true);
      healSlots(copy.el);
    }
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
