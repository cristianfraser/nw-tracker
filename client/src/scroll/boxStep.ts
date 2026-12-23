/**
 * The step of a box: a whole number of its lines, near a share of its visible height
 * (`resolveStep`). Its line is the pitch of its rows when they are all one height, else the CSS
 * line height; the page's is the body text's. Read when a gesture starts, so a new size, theme or
 * font is taken by the next one.
 */
import { resolveStep, rowPitch, type Axis, type StepGrid, type StepSizes } from "./stepper";

export type BoxGrid = StepGrid & {
  height: number;
  ideal: number;
  line: number;
};

/** How deep a list can be inside its box's wrappers. */
const ROWS_DEPTH = 6;
/** Fewer do not show that a height repeats. */
const ROWS_MIN = 4;
const ROWS_SAMPLE = 6;
/** Children looked at in each element: enough to show rows, and a long list is not walked each gesture. */
const ROWS_CHILDREN = 8;

function lineHeight(el: Element): number {
  const set = el.ownerDocument.defaultView!.getComputedStyle(el).lineHeight;
  if (set !== "normal") return parseFloat(set);
  const probe = el.ownerDocument.createElement("div");
  probe.textContent = "x";
  probe.style.cssText = "position:absolute;visibility:hidden;line-height:normal";
  el.append(probe);
  const height = probe.offsetHeight;
  probe.remove();
  return height;
}

const inFlow = (el: Element) => {
  const style = el.ownerDocument.defaultView!.getComputedStyle(el);
  return style.position !== "absolute" && style.position !== "fixed" && el.getBoundingClientRect().height > 0;
};

/** A list that is one of several alike (a month of several) does not set the box's grid. */
function repeated(box: Element, list: Element): boolean {
  for (let el = list; el !== box && el.parentElement; el = el.parentElement) {
    const { className, tagName } = el;
    if ([...el.parentElement.children].some((other) => other !== el && other.tagName === tagName && other.className === className && other.children.length > 0)) return true;
  }
  return false;
}

type Rows = { first: Element; second: Element; pitch: number };

/** The first list of equally tall rows inside `box`, outermost first. */
function findRows(box: Element, maxPitch: number): Rows | null {
  let level: Element[] = [box];
  for (let depth = 0; depth < ROWS_DEPTH && level.length; depth++) {
    const next: Element[] = [];
    for (const el of level) {
      const children = [...el.children].slice(0, ROWS_CHILDREN).filter(inFlow);
      if (children.length >= ROWS_MIN) {
        const pitch = rowPitch(children.slice(0, ROWS_SAMPLE).map((c) => c.getBoundingClientRect().top));
        if (pitch && pitch <= maxPitch && !repeated(box, el)) return { first: children[0]!, second: children[1]!, pitch };
      }
      next.push(...children);
    }
    level = next;
  }
  return null;
}

/** The height of what stays stuck above the rows: a list's sticky head hides what passes under it. */
function stuckAbove(box: Element, first: Element): number {
  const view = box.ownerDocument.defaultView!;
  let height = 0;
  for (let el: Element | null = first.parentElement; el && el !== box; el = el.parentElement) {
    for (let before = el.previousElementSibling; before; before = before.previousElementSibling) {
      const stuck = [before, before.querySelector("th")].some((node) => node && view.getComputedStyle(node).position === "sticky");
      if (stuck) height += before.getBoundingClientRect().height;
    }
  }
  return height;
}

export function boxGrid(box: Element, axis: Axis, sizes: StepSizes): BoxGrid {
  const root = box === box.ownerDocument.documentElement;
  const height = box.clientHeight;
  // A row taller than two of the largest steps is a section, not a line.
  const rows = !root && axis === "y" ? findRows(box, 2 * sizes.max) : null;
  const line = rows?.pitch ?? lineHeight(root ? box.ownerDocument.body : box);
  const { ideal, step } = resolveStep(height, line, sizes);
  let origin = 0;
  if (rows) {
    // From the second row: the first may lack the border the others start with.
    const top = rows.second.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop + box.scrollTop;
    origin = Math.max(0, top - line - stuckAbove(box, rows.first)) % line;
  }
  return { height, ideal, line, step, origin, rows: rows !== null };
}
