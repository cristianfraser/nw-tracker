/**
 * The demo tour's highlight in a theme with `--tour-highlight: dim`: one fixed layer of 1px checker
 * over the page with a hole at each target, and round each hole the checkered rectangle of a window
 * being dragged. Takes no clicks. Classes: `styles/base.css`.
 */
export type TourBox = { left: number; top: number; right: number; bottom: number };

/** How thick the drag rectangle is (px). */
const FRAME_PX = 4;
/** Left undimmed outside it: against the dim checker the rectangle's own checker barely reads. */
const GAP_PX = 2;

const SVG_NS = "http://www.w3.org/2000/svg";
/** Two of the four pixels of a 2px tile: the checker. */
const CHECKER = "M0 0h1v1H0zM1 1h1v1H1z";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>, ...children: SVGElement[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  el.append(...children);
  return el;
}

const grown = (b: TourBox, by: number): TourBox => ({ left: b.left - by, top: b.top - by, right: b.right + by, bottom: b.bottom + by });

const rectPath = (b: TourBox) => `M${b.left} ${b.top}H${b.right}V${b.bottom}H${b.left}Z`;

/**
 * The part of a target's box its scrolling or clipping ancestors leave in view, on whole pixels and
 * `pad` wider; null when none of it is on screen. A target at the window's side keeps room there for
 * its rectangle.
 */
export function tourHole(el: Element, box: TourBox, pad: number): TourBox | null {
  let { left, top, right, bottom } = box;
  for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const clip = parent.getBoundingClientRect();
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  const { clientWidth, clientHeight } = document.documentElement;
  if (right <= Math.max(left, 0) || bottom <= Math.max(top, 0) || left >= clientWidth || top >= clientHeight) return null;
  return {
    left: Math.max(Math.floor(left) - pad, FRAME_PX),
    top: Math.floor(top) - pad,
    right: Math.min(Math.ceil(right) + pad, clientWidth - FRAME_PX),
    bottom: Math.ceil(bottom) + pad,
  };
}

export function createTourDim(): { draw: (holes: readonly TourBox[]) => void; remove: () => void } {
  const checker = (id: string, paper: boolean) =>
    svg(
      "pattern",
      { id, width: "2", height: "2", patternUnits: "userSpaceOnUse" },
      ...(paper ? [svg("rect", { width: "2", height: "2", class: "demo-tour-dim__paper" })] : []),
      svg("path", { d: CHECKER, class: "demo-tour-dim__ink" })
    );
  const holesPath = svg("path", { fill: "#000" });
  const mask = svg(
    "mask",
    { id: "demo-tour-holes", maskUnits: "userSpaceOnUse", x: "0", y: "0", width: "100%", height: "100%" },
    svg("rect", { width: "100%", height: "100%", fill: "#fff" }),
    holesPath
  );
  const frames = svg("g", { fill: "url(#demo-tour-drag)" });
  const root = svg(
    "svg",
    { class: "demo-tour-dim", "aria-hidden": "true", "shape-rendering": "crispEdges" },
    svg("defs", {}, checker("demo-tour-checker", false), checker("demo-tour-drag", true), mask),
    svg("rect", { width: "100%", height: "100%", fill: "url(#demo-tour-checker)", mask: "url(#demo-tour-holes)" }),
    frames
  );
  let drawn = "";
  return {
    draw(holes) {
      const next = holes.map((h) => rectPath(grown(h, FRAME_PX + GAP_PX))).join("");
      if (next === drawn) return;
      drawn = next;
      // With nothing on screen to point at, nothing is dimmed.
      if (holes.length === 0) {
        root.remove();
        return;
      }
      holesPath.setAttribute("d", next);
      frames.replaceChildren(
        ...holes.map((h) => svg("path", { "fill-rule": "evenodd", d: rectPath(grown(h, FRAME_PX)) + rectPath(h) }))
      );
      if (!root.isConnected) document.body.appendChild(root);
    },
    remove() {
      root.remove();
    },
  };
}
