import { useEffect } from "react";
import boxStyles from "./components/ui/Tooltip.module.css";
import { BELOW_POINTER_PX, tooltipTraits } from "./tooltipTraits";

/** The wait before the box opens, the app tooltip's. */
const DELAY_MS = 250;
const EDGE_PX = 2;

/** An SVG element's `<title>` child, the other way to name a tooltip. */
function svgTitle(el: Element): SVGTitleElement | null {
  if (!(el instanceof SVGElement)) return null;
  for (const child of el.children) {
    if (child instanceof SVGTitleElement && child.textContent) return child;
  }
  return null;
}

/** The nearest element, itself or above, that the browser would show a tooltip for. */
function titled(target: Element): { el: Element; text: string } | null {
  for (let el: Element | null = target; el; el = el.parentElement) {
    const text = el.getAttribute("title") || svgTitle(el)?.textContent;
    if (text) return { el, text };
  }
  return null;
}

/** Takes `title` off the element and its ancestors (the browser falls back to theirs); an SVG
    `<title>` is emptied instead of removed, since its node is React's. */
function holdTitles(el: Element): () => void {
  const held: Element[] = [];
  const emptied: [SVGTitleElement, string][] = [];
  const ownSvgText = svgTitle(el)?.textContent ?? "";
  for (let node: Element | null = el; node; node = node.parentElement) {
    const child = svgTitle(node);
    if (child) {
      emptied.push([child, child.textContent ?? ""]);
      child.textContent = "";
    }
    const title = node.getAttribute("title");
    if (title == null) continue;
    node.setAttribute("data-held-title", title);
    node.removeAttribute("title");
    held.push(node);
  }
  // A title may be the only name the element has: keep it named meanwhile.
  const named = el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || (el.textContent ?? "").trim() !== "";
  if (!named) el.setAttribute("aria-label", el.getAttribute("data-held-title") ?? ownSvgText);
  return () => {
    if (!named) el.removeAttribute("aria-label");
    for (const node of held) {
      // A render may have written a new title meanwhile: that one stays.
      if (!node.hasAttribute("title")) node.setAttribute("title", node.getAttribute("data-held-title") ?? "");
      node.removeAttribute("data-held-title");
    }
    for (const [node, text] of emptied) if (!node.textContent) node.textContent = text;
  };
}

/** The box, in the dialog round the element when there is one (the top layer would cover it). */
function showBox(el: Element, text: string, x: number, y: number): HTMLElement {
  const box = document.createElement("div");
  box.className = boxStyles.tooltip ?? "";
  box.dataset.titleTooltip = "";
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = "position:fixed;left:0;top:0;z-index:100000;pointer-events:none";
  const body = document.createElement("div");
  body.className = boxStyles.body ?? "";
  body.textContent = text;
  box.append(body);
  (el.closest("dialog") ?? document.body).append(box);
  const { width, height } = box.getBoundingClientRect();
  const left = Math.max(EDGE_PX, Math.min(x, window.innerWidth - width - EDGE_PX));
  const below = y + BELOW_POINTER_PX;
  const top = below + height + EDGE_PX <= window.innerHeight ? below : y - height - EDGE_PX;
  // Placed at the frame's corner first: inside a transformed dialog (a dragged one) «fixed» counts
  // from the dialog, not from the window.
  const origin = box.getBoundingClientRect();
  box.style.left = `${Math.round(left - origin.left)}px`;
  box.style.top = `${Math.round(top - origin.top)}px`;
  return box;
}

/**
 * Under `--title-tooltip: themed`, a mouse resting on an element with a `title` (the attribute, or
 * an SVG's `<title>` child) gets the app's tooltip box in place of the browser's own. The title is
 * off the element while the pointer is on it and back when it leaves, so React and screen readers
 * find it where they left it.
 */
export function useTitleTooltips(): void {
  useEffect(() => {
    let current: Element | null = null;
    let release: (() => void) | null = null;
    let box: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let x = 0;
    let y = 0;

    const close = () => {
      clearTimeout(timer);
      box?.remove();
      box = null;
    };
    const leave = () => {
      close();
      release?.();
      release = null;
      current = null;
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !(e.target instanceof Element)) return;
      if (current?.isConnected && current.contains(e.target)) {
        // Deeper in, on an element with a title of its own.
        const inner = titled(e.target);
        if (!inner || inner.el === current || !current.contains(inner.el)) return;
      }
      leave();
      if (tooltipTraits.get().title !== "themed") return;
      const found = titled(e.target);
      if (!found || found.el instanceof HTMLIFrameElement) return;
      const { el, text } = found;
      current = el;
      release = holdTitles(el);
      x = e.clientX;
      y = e.clientY;
      timer = setTimeout(() => {
        if (el.isConnected) box = showBox(el, text, x, y);
      }, DELAY_MS);
    };
    const move = (e: PointerEvent) => {
      x = e.clientX;
      y = e.clientY;
      if (current && !current.isConnected) leave();
    };
    const out = (e: PointerEvent) => {
      if (current && !(e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) leave();
    };
    // A press, a key or a scroll puts the box away; the title stays held until the pointer leaves.
    const opts = { capture: true, passive: true };
    document.addEventListener("pointerover", over, opts);
    document.addEventListener("pointermove", move, opts);
    document.addEventListener("pointerout", out, opts);
    document.addEventListener("pointerdown", close, opts);
    document.addEventListener("keydown", close, opts);
    document.addEventListener("scroll", close, opts);
    return () => {
      leave();
      document.removeEventListener("pointerover", over, opts);
      document.removeEventListener("pointermove", move, opts);
      document.removeEventListener("pointerout", out, opts);
      document.removeEventListener("pointerdown", close, opts);
      document.removeEventListener("keydown", close, opts);
      document.removeEventListener("scroll", close, opts);
    };
  }, []);
}
