/**
 * Scrolling in whole lines, at once, with no acceleration or momentum, under a theme that asks for
 * it (`--scroll-kind: stepped`, styles/tokens.css). While it does not, nothing listens.
 *
 * The wheel and the scroll keys are taken from the browser only when some box can move for them:
 * otherwise the event is left alone (a locked page under a dialog, the back/forward swipe at the end
 * of a sideways box, `overscroll-behavior`). Left native: touch, every scrollbar (its arrows, track
 * and thumb, the drawn ones too), text fields, and whatever says `data-scroll-native`. Nothing here
 * listens to `scroll`: a position a scrollbar left is stepped from where it is.
 *
 * A framed copy of the app (`aboutPreviewFrame.ts`) runs this itself and, at its own ends, moves the
 * page around it: left to the browser, that would scroll by pixels.
 */
import { scrollerOfBar } from "../scrollbars/drawnScrollbars";
import { findScroller, type AxisBox } from "./scrollChain";
import { scrollTraits, type SteppedMetrics } from "./scrollTraits";
import { boxGrid, type BoxGrid } from "./boxStep";
import { pageSteps, readWheel, scrollTarget, takeSteps, type Axis, type StepperState } from "./stepper";

/** Marks `<html>` while active (`styles/base.css` turns smooth scrolling off under it). */
const ATTR = "data-stepped-scroll";

const isRoot = (el: Element) => el === el.ownerDocument.documentElement;

function readBox(el: Element, axis: Axis): AxisBox {
  const style = el.ownerDocument.defaultView!.getComputedStyle(el);
  const overflow = axis === "y" ? style.overflowY : style.overflowX;
  const locks = (value: string) => value === "hidden" || value === "clip";
  let scrolls = overflow === "auto" || overflow === "scroll";
  if (isRoot(el)) {
    const body = el.ownerDocument.defaultView!.getComputedStyle(el.ownerDocument.body);
    scrolls = !locks(overflow) && !locks(axis === "y" ? body.overflowY : body.overflowX);
  }
  const overscroll = style.getPropertyValue(`overscroll-behavior-${axis}`);
  return {
    scrolls,
    pos: axis === "y" ? el.scrollTop : el.scrollLeft,
    max: axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth,
    contain: overscroll !== "" && overscroll !== "auto",
  };
}

/** The grid of the box a wheel would move from `target`, for the dev panel's readout. */
export function gridAt(target: Element, sizes: SteppedMetrics): BoxGrid {
  const box = [...ancestors(scrollerOfBar(target) ?? target)].find((el) => {
    const { scrolls, max } = readBox(el, "y");
    return scrolls && max >= 1;
  });
  return boxGrid(box ?? target.ownerDocument.documentElement, "y", sizes);
}

/** `from` and what it scrolls inside of, out to the root and on into the page around a frame. */
function* ancestors(from: Element | null): Generator<Element> {
  for (let el = from; el; ) {
    // `body` is skipped: what it scrolls is the viewport, which the root stands for.
    if (el !== el.ownerDocument.body) yield el;
    el = el.parentElement ?? (isRoot(el) ? (el.ownerDocument.defaultView?.frameElement ?? null) : null);
  }
}

/** The box to move; null also when it is one that keeps the browser's scrolling. */
function scrollerFor(target: Element, axis: Axis, sign: number): Element | null {
  const from = scrollerOfBar(target) ?? target;
  const found = findScroller(ancestors(from), (el) => readBox(el, axis), sign);
  if (!found || found.nodeName === "TEXTAREA" || found.nodeName === "INPUT" || found.closest("[data-scroll-native]")) return null;
  return found;
}

function move(el: Element, axis: Axis, to: (pos: number, max: number, client: number) => number): void {
  const { pos, max } = readBox(el, axis);
  const next = to(pos, max, axis === "y" ? el.clientHeight : el.clientWidth);
  if (next !== pos) el.scrollTo({ [axis === "y" ? "top" : "left"]: next, behavior: "instant" });
}

/** Keys a control keeps for itself. */
const KEEPS_KEYS = [
  "select",
  "textarea",
  "input:not([type=checkbox], [type=button], [type=submit], [type=reset])",
  "[contenteditable]:not([contenteditable=false])",
  ...["slider", "spinbutton", "listbox", "option", "menu", "menubar", "menuitem", "tablist", "tab", "radiogroup", "radio"].map(
    (role) => `[role=${role}]`
  ),
  ...["grid", "treegrid", "tree", "combobox", "application"].map((role) => `[role=${role}]`),
  "svg.recharts-surface",
].join();
/** What Space presses. */
const PRESSED_BY_SPACE = "button, summary, input, [role=button], [role=switch], [role=checkbox]";

type KeyScroll = { axis: Axis; sign: 1 | -1; by: "step" | "page" | "end" };

const KEYS: Record<string, KeyScroll> = {
  ArrowUp: { axis: "y", sign: -1, by: "step" },
  ArrowDown: { axis: "y", sign: 1, by: "step" },
  ArrowLeft: { axis: "x", sign: -1, by: "step" },
  ArrowRight: { axis: "x", sign: 1, by: "step" },
  PageUp: { axis: "y", sign: -1, by: "page" },
  PageDown: { axis: "y", sign: 1, by: "page" },
  " ": { axis: "y", sign: 1, by: "page" },
  Home: { axis: "y", sign: -1, by: "end" },
  End: { axis: "y", sign: 1, by: "end" },
};

function start(sizes: SteppedMetrics): () => void {
  let gesture: StepperState | null = null;
  /** The gesture's box: chosen at its first event; null leaves the gesture to the browser. */
  let latched: Element | null = null;
  /** That box's grid, measured with it. */
  let grid: BoxGrid | null = null;

  const onWheel = (e: WheelEvent) => {
    // Ctrl or Cmd zoom. A browser that has already started scrolling cannot be stopped.
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || !e.cancelable) return;
    // Read before the deltas: Firefox reports lines only to a reader of `deltaMode`.
    const mode = e.deltaMode;
    const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
    const reading = readWheel(gesture, {
      t: e.timeStamp,
      dx: e.deltaX,
      dy: e.deltaY,
      mode,
      wheelDeltaX: legacy.wheelDeltaX,
      wheelDeltaY: legacy.wheelDeltaY,
      shiftKey: e.shiftKey,
    });
    if (!reading) return;
    gesture = reading.state;
    const { axis } = reading;
    if (reading.fresh || (latched && !latched.isConnected)) {
      latched = scrollerFor(e.target as Element, axis, reading.state.sign);
      grid = latched && boxGrid(latched, axis, sizes);
    }
    if (!latched || !grid) return;
    e.preventDefault();
    const at = grid;
    const taken = takeSteps(reading, at.step, sizes.lines);
    gesture = taken.state;
    if (taken.steps) move(latched, axis, (pos, max) => scrollTarget(pos, taken.steps, at, max));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const key = KEYS[e.key];
    if (!key || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || (e.shiftKey && e.key !== " ")) return;
    const target = e.target as Element;
    if (target.closest?.(KEEPS_KEYS) || (e.key === " " && target.closest?.(PRESSED_BY_SPACE))) return;
    const sign = e.key === " " && e.shiftKey ? -1 : key.sign;
    // The focused element's box, else the one under the pointer.
    const focused = document.activeElement;
    const hovered = document.querySelectorAll(":hover");
    const from = focused && focused !== document.body ? focused : (hovered[hovered.length - 1] ?? document.documentElement);
    const scroller = scrollerFor(from, key.axis, sign);
    if (!scroller) return;
    e.preventDefault();
    move(scroller, key.axis, (pos, max, client) => {
      if (key.by === "end") return sign < 0 ? 0 : max;
      const boxed = boxGrid(scroller, key.axis, sizes);
      return scrollTarget(pos, sign * (key.by === "page" ? pageSteps(client, boxed.step) : 1), boxed, max);
    });
  };

  document.documentElement.setAttribute(ATTR, "");
  window.addEventListener("wheel", onWheel, { capture: true, passive: false });
  // Bubble phase: a component that handles a key has done so, and said it with preventDefault.
  window.addEventListener("keydown", onKeyDown);
  return () => {
    document.documentElement.removeAttribute(ATTR);
    window.removeEventListener("wheel", onWheel, { capture: true });
    window.removeEventListener("keydown", onKeyDown);
  };
}

/** Called once at boot; follows the theme from then on. */
export function installSteppedScroll(): void {
  let stop: (() => void) | null = null;
  const apply = () => {
    const { stepped } = scrollTraits.get();
    stop?.();
    stop = stepped && start(stepped);
  };
  scrollTraits.subscribe(apply);
  apply();
}
