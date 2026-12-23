/**
 * Scrollbars drawn in HTML, for a browser that cannot style its own (Firefox) under a theme that
 * asks for them (`--scrollbar-kind: drawn-if-unstylable`, styles/tokens.css). Everywhere else
 * nothing is attached. The scroller keeps scrolling natively (wheel, touch, keyboard) with its own
 * bar hidden; this draws one over a 16px strip of padding it adds, and the bar's look is
 * styles/drawn-scrollbar.css.
 *
 * No scroller registers itself: any element whose computed `overflow` is `auto` or `scroll` gets
 * one, except one that asks for no bar (`scrollbar-width: none`). `scroll` shows the bar always,
 * `auto` only with something to scroll, as a native bar does.
 *
 * A bar is a sibling of its scroller, absolutely positioned over it, so it takes no grid cell or
 * flex gap, stays in a modal dialog's top layer and moves with the page without script. The page's
 * is fixed to the window's edge, on `<body>`. Nothing React renders is moved or wrapped.
 */
import { numberToken, oneOf, themeStore } from "../themeTraits";
import {
  LINE_STEP_PX,
  REPEAT_DELAY_MS,
  REPEAT_EVERY_MS,
  pageDirection,
  pageStep,
  scrollForThumb,
  scrollRange,
  thumbBox,
  type ThumbBox,
} from "./scrollbarGeometry";

const KINDS = ["native", "drawn-if-unstylable"] as const;

const traits = themeStore((get) => ({
  kind: oneOf("--scrollbar-kind", get("--scrollbar-kind"), KINDS),
  size: numberToken("--sbar-size", get("--sbar-size"), "px"),
}));

type Axis = "y" | "x";

type Bar = {
  axis: Axis;
  root: HTMLDivElement;
  track: HTMLDivElement;
  thumb: HTMLDivElement;
  /** The track's length and the sizes of the content and of what of it shows, for scroll events. */
  length: number;
  scrollSize: number;
  clientSize: number;
  box: ThumbBox | null;
};

type Scroller = {
  el: HTMLElement;
  page: boolean;
  bars: Record<Axis, Bar>;
  corner: HTMLDivElement;
  /** The element's own padding, under the strip added to it. */
  padding: Record<Axis, number> | null;
  resize: ResizeObserver;
  release: () => void;
};

/** Marks an element whose native bar is replaced; its value names the sides given a strip. */
const ATTR = "data-drawn-scroll";
const BAR_CLASS = "drawn-scrollbar";

/** A bar's scroller: a bar is its sibling, so nothing that walks up from the bar finds it. */
const barScrollers = new WeakMap<Element, Element>();

export function scrollerOfBar(target: Element): Element | null {
  const bar = target.closest(`.${BAR_CLASS}`);
  return bar ? (barScrollers.get(bar) ?? null) : null;
}

const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";

/** The width the page's drawn bar takes from the window's right edge; 0 with a native bar. */
export function pageScrollbarInset(): number {
  if (typeof document === "undefined") return 0;
  const root = document.documentElement;
  return root.getAttribute(ATTR)?.includes("y") ? (traits.get().size ?? 0) : 0;
}

function start(size: number): () => void {
  const scrollers = new Map<HTMLElement, Scroller>();
  const added = new Set<Element>();
  let frame = 0;
  let relayout = false;

  const schedule = () => {
    frame ||= requestAnimationFrame(flush);
  };

  const position = (s: Scroller, axis: Axis) => (s.page ? window[axis === "y" ? "scrollY" : "scrollX"] : s.el[axis === "y" ? "scrollTop" : "scrollLeft"]);

  const scrollTo = (s: Scroller, axis: Axis, value: number) => {
    const to: ScrollToOptions = { [axis === "y" ? "top" : "left"]: value, behavior: "instant" };
    if (s.page) window.scrollTo(to);
    else s.el.scrollTo(to);
  };

  const scrollBy = (s: Scroller, axis: Axis, delta: number) => scrollTo(s, axis, position(s, axis) + delta);

  const paintThumb = (s: Scroller, bar: Bar) => {
    bar.box = thumbBox(position(s, bar.axis), bar.scrollSize, bar.clientSize, bar.length, size);
    bar.thumb.hidden = bar.box == null;
    if (bar.box == null) return;
    const [at, length] = bar.axis === "y" ? (["top", "height"] as const) : (["left", "width"] as const);
    bar.thumb.style[at] = `${bar.box.offset}px`;
    bar.thumb.style[length] = `${bar.box.size}px`;
  };

  const onScroll = (s: Scroller) => {
    for (const bar of [s.bars.y, s.bars.x]) if (!bar.root.hidden) paintThumb(s, bar);
  };

  /** Puts a box at (left, top) of the scroller's offset parent, whatever its containing block is. */
  const place = (node: HTMLElement, left: number, top: number) => {
    const shiftX = node.offsetLeft - (parseFloat(node.style.left) || 0);
    const shiftY = node.offsetTop - (parseFloat(node.style.top) || 0);
    node.style.left = `${left - shiftX}px`;
    node.style.top = `${top - shiftY}px`;
  };

  const destroy = (s: Scroller) => {
    s.release();
    s.resize.disconnect();
    s.bars.y.root.remove();
    s.bars.x.root.remove();
    s.corner.remove();
    s.el.removeAttribute(ATTR);
    s.el.style.removeProperty("--drawn-pad-y");
    s.el.style.removeProperty("--drawn-pad-x");
    scrollers.delete(s.el);
  };

  const layout = (s: Scroller) => {
    const { el } = s;
    if (!el.isConnected) return destroy(s);
    const style = getComputedStyle(el);
    const overflow: Record<Axis, string> = { y: style.overflowY, x: style.overflowX };
    if (s.page) {
      // The page scrolls whatever its overflow says; `hidden` is a dialog's scroll lock, under
      // which the strip stays, so the page does not move.
      for (const axis of ["y", "x"] as const) if (overflow[axis] === "visible") overflow[axis] = "auto";
    }
    if (relayout || s.padding == null) {
      el.setAttribute(ATTR, "");
      const own = getComputedStyle(el);
      s.padding = { y: parseFloat(own.paddingRight) || 0, x: parseFloat(own.paddingBottom) || 0 };
    }
    const locked = s.page && overflow.y === "hidden";
    const displayed = s.page || (el.offsetWidth > 0 && style.visibility !== "hidden");
    const sizes = (axis: Axis) =>
      axis === "y" ? { scroll: el.scrollHeight, client: el.clientHeight } : { scroll: el.scrollWidth, client: el.clientWidth };
    const wants = (axis: Axis) => {
      if (!displayed) return false;
      if (locked) return axis === "y";
      if (overflow[axis] === "scroll") return true;
      const at = sizes(axis);
      return scrolls(overflow[axis]) && scrollRange(at.scroll, at.client) > 0;
    };
    // Content that grows without a mutation (an image, a font, a disclosure opening).
    if (!s.page) for (const child of el.children) s.resize.observe(child);
    const shown: Record<Axis, boolean> = { y: wants("y"), x: wants("x") };
    // Many boxes compute to `auto` and never overflow (a clipped label): no nodes until one does.
    if (!s.corner.isConnected) {
      if (!shown.y && !shown.x) return;
      mount(s);
    }
    const reserve = () => {
      const sides = (["y", "x"] as const).filter((axis) => shown[axis]).join(" ");
      if (el.getAttribute(ATTR) !== sides) el.setAttribute(ATTR, sides);
      for (const axis of ["y", "x"] as const) {
        const value = `${s.padding![axis]}px`;
        if (el.style.getPropertyValue(`--drawn-pad-${axis}`) !== value) el.style.setProperty(`--drawn-pad-${axis}`, value);
      }
    };
    reserve();
    // One strip can make the other axis overflow.
    for (const axis of ["y", "x"] as const) if (!shown[axis] && wants(axis)) shown[axis] = true;
    reserve();

    const both = shown.y && shown.x;
    for (const axis of ["y", "x"] as const) {
      const bar = s.bars[axis];
      bar.root.hidden = !shown[axis];
      if (!shown[axis]) continue;
      // The other bar's strip is padding, not content in view: a native bar is in neither size.
      const strip = shown[axis === "y" ? "x" : "y"] ? size : 0;
      const at = sizes(axis);
      bar.clientSize = at.client - strip;
      bar.scrollSize = locked ? bar.clientSize : at.scroll - strip;
      // The bar ends short of the other one, or of a resizable text box's grip.
      const grip = axis === "y" && el instanceof HTMLTextAreaElement && style.resize !== "none";
      const end = both || grip ? size : 0;
      if (s.page) {
        bar.root.style[axis === "y" ? "bottom" : "right"] = `${end}px`;
      } else {
        const borderTop = parseFloat(style.borderTopWidth);
        const borderLeft = parseFloat(style.borderLeftWidth);
        if (axis === "y") {
          bar.root.style.height = `${el.clientHeight - end}px`;
          place(bar.root, el.offsetLeft + borderLeft + el.clientWidth - size, el.offsetTop + borderTop);
        } else {
          bar.root.style.width = `${el.clientWidth - end}px`;
          place(bar.root, el.offsetLeft + borderLeft, el.offsetTop + borderTop + el.clientHeight - size);
        }
      }
      bar.root.toggleAttribute("data-disabled", scrollRange(bar.scrollSize, bar.clientSize) === 0);
      bar.length = axis === "y" ? bar.track.clientHeight : bar.track.clientWidth;
      paintThumb(s, bar);
    }
    s.corner.hidden = !both;
    if (both && !s.page) {
      place(
        s.corner,
        el.offsetLeft + parseFloat(style.borderLeftWidth) + el.clientWidth - size,
        el.offsetTop + parseFloat(style.borderTopWidth) + el.clientHeight - size
      );
    }
  };

  /** Presses on a bar: an arrow or the track repeats while held, the thumb drags. */
  const wire = (s: Scroller, bar: Bar) => {
    const { axis, root, track } = bar;
    const coordinate = (e: PointerEvent) => (axis === "y" ? e.clientY : e.clientX);
    const trackStart = () => track.getBoundingClientRect()[axis === "y" ? "top" : "left"];
    let end: (() => void) | null = null;

    root.addEventListener("pointerdown", (e) => {
      // Never takes focus, starts a selection or reaches what is under it.
      e.preventDefault();
      e.stopPropagation();
      if (e.button !== 0 || root.hasAttribute("data-disabled")) return;
      end?.();
      const part = (e.target as HTMLElement).dataset.part;
      let at = coordinate(e);
      let inside = true;
      let timer = 0;
      let move: ((event: PointerEvent) => void) | null = null;
      let pressed: HTMLElement | null = null;

      const repeat = (step: () => void) => {
        step();
        const again = (wait: number) => {
          timer = window.setTimeout(() => {
            step();
            again(REPEAT_EVERY_MS);
          }, wait);
        };
        again(REPEAT_DELAY_MS);
      };

      if (part === "thumb" && bar.box) {
        const from = at;
        const { offset, size: thumbSize } = bar.box;
        move = (event) =>
          scrollTo(s, axis, scrollForThumb(offset + coordinate(event) - from, thumbSize, bar.length, bar.scrollSize, bar.clientSize));
      } else if (part === "back" || part === "forward") {
        pressed = e.target as HTMLElement;
        const button = pressed;
        const delta = part === "back" ? -LINE_STEP_PX : LINE_STEP_PX;
        button.toggleAttribute("data-pressed", true);
        move = (event) => {
          const box = button.getBoundingClientRect();
          inside = event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom;
          button.toggleAttribute("data-pressed", inside);
        };
        repeat(() => {
          if (inside) scrollBy(s, axis, delta);
        });
      } else if (bar.box) {
        const direction = pageDirection(at - trackStart(), bar.box);
        move = (event) => {
          at = coordinate(event);
        };
        repeat(() => {
          paintThumb(s, bar);
          if (bar.box && pageDirection(at - trackStart(), bar.box) === direction) scrollBy(s, axis, direction * pageStep(bar.clientSize));
        });
      }

      const onMove = move;
      if (onMove) root.addEventListener("pointermove", onMove);
      end = () => {
        window.clearTimeout(timer);
        if (onMove) root.removeEventListener("pointermove", onMove);
        pressed?.removeAttribute("data-pressed");
        end = null;
      };
      root.setPointerCapture(e.pointerId);
    });
    const stop = () => end?.();
    root.addEventListener("pointerup", stop);
    root.addEventListener("pointercancel", stop);
    root.addEventListener("lostpointercapture", stop);
    root.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    root.addEventListener("contextmenu", (e) => e.preventDefault());
    // Over a bar the wheel would scroll the box around the scroller; the page's bar needs no help.
    if (!s.page) {
      root.addEventListener(
        "wheel",
        (e) => {
          if (e.ctrlKey || e.defaultPrevented) return; // zoom, or taken by steppedScroll.ts
          const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_STEP_PX : 1;
          const { scrollLeft, scrollTop } = s.el;
          s.el.scrollBy({ left: e.deltaX * unit, top: e.deltaY * unit, behavior: "instant" });
          // At the end of its travel the wheel goes on to the page.
          if (s.el.scrollLeft !== scrollLeft || s.el.scrollTop !== scrollTop) e.preventDefault();
        },
        { passive: false }
      );
    }
    return stop;
  };

  const part = (className: string, name: string) => {
    const node = document.createElement("div");
    node.className = `${BAR_CLASS}__${className}`;
    node.dataset.part = name;
    return node;
  };

  const createBar = (axis: Axis, page: boolean): Bar => {
    const root = document.createElement("div");
    root.className = BAR_CLASS;
    root.dataset.axis = axis;
    if (page) root.dataset.page = "";
    root.setAttribute("aria-hidden", "true");
    root.hidden = true;
    const track = part("track", "track");
    const thumb = part("thumb", "thumb");
    track.append(thumb);
    root.append(part("back", "back"), track, part("forward", "forward"));
    return { axis, root, track, thumb, length: 0, scrollSize: 0, clientSize: 0, box: null };
  };

  const mount = (s: Scroller) => {
    const nodes = [s.bars.y.root, s.bars.x.root, s.corner];
    if (s.page) document.body.append(...nodes);
    else s.el.after(...nodes);
  };

  const attach = (el: HTMLElement) => {
    const page = el === document.documentElement;
    const corner = document.createElement("div");
    corner.className = `${BAR_CLASS}__corner`;
    corner.setAttribute("aria-hidden", "true");
    corner.hidden = true;
    if (page) corner.dataset.page = "";
    const s: Scroller = {
      el,
      page,
      bars: { y: createBar("y", page), x: createBar("x", page) },
      corner,
      padding: null,
      resize: new ResizeObserver(schedule),
      release: () => {},
    };
    const scrolled = () => onScroll(s);
    const target: Window | HTMLElement = page ? window : el;
    target.addEventListener("scroll", scrolled, { passive: true });
    // Typing changes a text box's height of content without touching the DOM.
    if (el instanceof HTMLTextAreaElement) el.addEventListener("input", schedule);
    for (const bar of [s.bars.y, s.bars.x]) barScrollers.set(bar.root, el);
    const releases = [wire(s, s.bars.y), wire(s, s.bars.x)];
    s.release = () => {
      target.removeEventListener("scroll", scrolled);
      el.removeEventListener("input", schedule);
      releases.forEach((release) => release());
    };
    s.resize.observe(page ? document.body : el);
    scrollers.set(el, s);
  };

  const discover = (from: Element) => {
    for (const el of [from, ...from.querySelectorAll("*")]) {
      if (!(el instanceof HTMLElement) || scrollers.has(el) || el === document.body || el === document.documentElement) continue;
      if (el instanceof HTMLSelectElement || el instanceof HTMLIFrameElement || el.closest(`.${BAR_CLASS}`)) continue;
      const style = getComputedStyle(el);
      if (!(scrolls(style.overflowY) || scrolls(style.overflowX)) || style.scrollbarWidth === "none") continue;
      attach(el);
    }
  };

  function flush() {
    frame = 0;
    for (const el of added) if (el.isConnected) discover(el);
    added.clear();
    for (const s of [...scrollers.values()]) {
      // React moved or replaced what was around it.
      if (s.corner.isConnected && s.el.isConnected && !s.page && s.corner.parentNode !== s.el.parentNode) mount(s);
      layout(s);
    }
    relayout = false;
  }

  const mutations = new MutationObserver((records) => {
    let changed = false;
    for (const record of records) {
      const element = record.target instanceof Element ? record.target : record.target.parentElement;
      if (element == null || element.closest(`.${BAR_CLASS}, .${BAR_CLASS}__corner`) || record.attributeName === ATTR) continue;
      if (record.type === "childList") {
        const own = (node: Node) => node instanceof HTMLElement && node.className.startsWith(BAR_CLASS);
        if ([...record.addedNodes, ...record.removedNodes].every(own)) continue;
        record.addedNodes.forEach((node) => {
          if (node instanceof Element && !own(node)) added.add(node);
        });
      } else if (record.type === "attributes" && record.attributeName !== "style") {
        added.add(element);
      }
      changed = true;
    }
    if (changed) schedule();
  });

  /** A new window size can change which boxes scroll and their padding: read every one again. */
  const onResize = () => {
    relayout = true;
    added.add(document.documentElement);
    schedule();
  };

  mutations.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  window.addEventListener("resize", onResize);
  // What moves a scroller or changes its content without a mutation: a transition, a font, an image.
  document.addEventListener("transitionend", schedule, true);
  document.addEventListener("animationend", schedule, true);
  document.addEventListener("load", schedule, true);
  document.fonts?.addEventListener("loadingdone", onResize);

  attach(document.documentElement);
  added.add(document.documentElement);
  schedule();

  return () => {
    cancelAnimationFrame(frame);
    mutations.disconnect();
    window.removeEventListener("resize", onResize);
    document.removeEventListener("transitionend", schedule, true);
    document.removeEventListener("animationend", schedule, true);
    document.removeEventListener("load", schedule, true);
    document.fonts?.removeEventListener("loadingdone", onResize);
    for (const s of [...scrollers.values()]) destroy(s);
  };
}

/** Called once at boot. In a browser that styles its own scrollbars, or under a theme that does not
    ask, no bar is drawn and nothing watches the page. */
export function installDrawnScrollbars(): void {
  if (CSS.supports("selector(::-webkit-scrollbar)")) return;
  let stop: (() => void) | null = null;
  const apply = () => {
    const { kind, size } = traits.get();
    stop?.();
    stop = null;
    if (kind !== "drawn-if-unstylable") return;
    if (size == null) throw new Error("theme trait: --scrollbar-kind is drawn-if-unstylable with no --sbar-size");
    stop = start(size);
  };
  traits.subscribe(apply);
  apply();
}
