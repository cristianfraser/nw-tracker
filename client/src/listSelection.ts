/**
 * Row selection, Windows 95's list view (`--pointer-feedback: select` only; under `hover` nothing is
 * installed and no element is touched). One controller for every list, on the document, so a list
 * says what it is in its markup and owns no state:
 *
 * - `data-select-list` on the container. Its rows are its `li`, `tbody > tr`, `[role="row"]` or `"listitem"`,
 *   `[data-row-click]` and `[data-select-row]` descendants, the nearest list's only, never a column
 *   header, an `aria-hidden` one, or one under `data-select-skip`.
 * - A press selects a row (`data-selected`, one per list); Enter or Space on a focused row selects it
 *   and runs it; a press on the list's empty room or Escape clears. What an opened row holds
 *   (`data-row-detail`) is not the row.
 * - Focus is apart from selection. With focus in a row, Up/Down/Home/End move the focus alone to
 *   another row, and are swallowed at the ends: they never scroll the page from inside a list. Tab is
 *   the browser's, and no row joins the tab order (`tabindex="-1"`, set when first needed).
 *
 * The attributes are set on the DOM React renders and React leaves them alone. The stylesheets paint
 * `[data-selected]` (`--row-selected-*`), inactive while the list holds no focus.
 */

/** Fired on the row (or, cleared, on the list) when the selection changes; `detail.key` is its `data-select-key`. */
export const ROW_SELECT_EVENT = "nw:rowselect";

const LIST = "[data-select-list]";
const BOXES = 'li, tbody > tr, [role="row"], [role="listitem"], [data-select-row]';
const ROWS = `${BOXES}, [data-row-click]`;
/** Controls that take the arrows themselves; a checkbox does not. */
const TEXT_ENTRY =
  'input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="slider"], [role="spinbutton"], [role="combobox"], [role="listbox"], [role="menu"]';
/** Elements the browser runs on Enter or Space by itself. */
const NATIVE_ACTS = "a[href], button, summary, input, select, textarea";
const CONTROLS = `${NATIVE_ACTS}, label, [role="button"], [tabindex]`;

export type RowKey = {
  key: string;
  modified: boolean;
  /** Focus is on a row itself, not on a control inside one. */
  onRow: boolean;
  inTextEntry: boolean;
};

export type RowKeyAction =
  /** Move the focus to this row; `null` at an end: the key is swallowed all the same. */
  | { type: "focus"; index: number | null }
  | { type: "activate" }
  | { type: "clear" }
  | { type: "none" };

/** What a key does while focus is in row `index` of `count`. */
export function rowKeyAction({ key, modified, onRow, inTextEntry }: RowKey, index: number, count: number): RowKeyAction {
  if (modified || inTextEntry) return { type: "none" };
  switch (key) {
    case "ArrowUp":
      return { type: "focus", index: index > 0 ? index - 1 : null };
    case "ArrowDown":
      return { type: "focus", index: index < count - 1 ? index + 1 : null };
    case "Home":
      return { type: "focus", index: index > 0 ? 0 : null };
    case "End":
      return { type: "focus", index: index < count - 1 ? count - 1 : null };
    case "Enter":
    case " ":
      return onRow ? { type: "activate" } : { type: "none" };
    case "Escape":
      return { type: "clear" };
    default:
      return { type: "none" };
  }
}

function isRow(el: Element): boolean {
  return (
    el.matches(ROWS) &&
    // A wrapper of the marked row (an arrival's `li`, a tree's branch) is not a second row.
    !el.querySelector(":scope > [data-select-row]") &&
    el.getAttribute("aria-hidden") !== "true" &&
    !el.querySelector(':scope > [role="columnheader"], :scope > th[scope="col"]') &&
    !el.closest("[data-select-skip], [inert]")
  );
}

/** The row `el` is in, within its nearest list; none for what an opened row holds. */
export function rowOf(el: Element): Element | null {
  const list = el.closest(LIST);
  if (!list) return null;
  const detail = el.closest("[data-row-detail]");
  // The nearest box that is a row (a tree's row, not the branch that holds it); else the row's button.
  let box: Element | null = null;
  let button: Element | null = null;
  for (let at: Element | null = el; at && at !== list && !box; at = at.parentElement) {
    if (!isRow(at)) continue;
    if (at.matches(BOXES)) box = at;
    else button ??= at;
  }
  const row = box ?? button;
  if (row && detail && row !== detail && row.contains(detail)) return null;
  return row;
}

function rowsOf(list: Element): Element[] {
  return Array.from(list.querySelectorAll(ROWS)).filter((el) => el.closest(LIST) === list && rowOf(el) === el && el.getClientRects().length > 0);
}

/** Where a row's focus sits: itself, unless it is, or is filled by, a control of its own. */
function focusTarget(row: Element): HTMLElement {
  if (row.matches(CONTROLS)) return row as HTMLElement;
  const main = row.querySelector<HTMLElement>(":scope > [data-row-click], :scope > * > [data-row-click]");
  // A button that is only a part of the row (a date, a chevron) would dot that part alone.
  const target = main && main.offsetWidth >= (row as HTMLElement).offsetWidth * 0.9 ? main : (row as HTMLElement);
  // A plain box (an opening row's head) takes no focus by itself.
  if (!target.matches(CONTROLS)) target.setAttribute("tabindex", "-1");
  return target;
}

function say(on: Element, row: Element | null): void {
  on.dispatchEvent(new CustomEvent(ROW_SELECT_EVENT, { bubbles: true, detail: { key: row?.getAttribute("data-select-key") ?? null } }));
}

function clearList(list: Element): void {
  const marked = Array.from(list.querySelectorAll("[data-selected]")).filter((el) => el.closest(LIST) === list);
  if (marked.length === 0) return;
  marked.forEach((el) => el.removeAttribute("data-selected"));
  say(list, null);
}

/** Selects `row`, alone in its list. */
export function selectRow(row: Element): void {
  const list = row.closest(LIST);
  if (!list || row.hasAttribute("data-selected")) return;
  list.querySelectorAll("[data-selected]").forEach((el) => {
    if (el.closest(LIST) === list) el.removeAttribute("data-selected");
  });
  row.setAttribute("data-selected", "");
  say(row, row);
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0 || !(e.target instanceof Element)) return;
  const row = rowOf(e.target);
  if (row) {
    selectRow(row);
    // Before the press's own default: the row can then take the focus that press gives.
    const control = e.target.closest(CONTROLS);
    if (!control || control === row || !row.contains(control)) focusTarget(row);
    return;
  }
  const list = e.target.closest(LIST);
  if (list && !e.target.closest(`${CONTROLS}, [data-row-detail]`)) clearList(list);
}

/** A press from the keyboard (or a script) on a row or a control in it. */
function onClick(e: MouseEvent): void {
  if (e.detail !== 0 || !(e.target instanceof Element)) return;
  const row = rowOf(e.target);
  if (row) selectRow(row);
}

function onKeyDown(e: KeyboardEvent): void {
  if (!(e.target instanceof Element)) return;
  const list = e.target.closest(LIST);
  if (!list) return;
  const row = rowOf(e.target);
  const onRow = row != null && (e.target === row || e.target === focusTarget(row));
  const key: RowKey = { key: e.key, modified: e.altKey || e.ctrlKey || e.metaKey || e.shiftKey, onRow, inTextEntry: e.target.closest(TEXT_ENTRY) != null };
  const rows = row ? rowsOf(list) : [];
  const action = rowKeyAction(key, row ? rows.indexOf(row) : -1, rows.length);
  if (action.type === "clear") {
    clearList(list);
    return;
  }
  // A handler of the list's own that took the key keeps it.
  if (!row) return;
  if (action.type === "activate") {
    selectRow(row);
    if (e.defaultPrevented || e.target.matches(NATIVE_ACTS)) return;
    e.preventDefault();
    const main = row.matches("[data-row-click]") ? row : (row.querySelector("[data-row-click]") ?? row);
    (main as HTMLElement).click();
    return;
  }
  if (action.type !== "focus" || e.defaultPrevented) return;
  e.preventDefault();
  if (action.index == null) return;
  focusTarget(rows[action.index]!).focus({ preventScroll: true });
  revealRow(rows[action.index]!);
}

/**
 * Scrolls as little as shows `row`. The browser counts what sits under a bar pinned to the top of
 * the window (the ticker, a sticky header) as shown: the page then moves by what the bar covers.
 */
export function revealRow(row: Element): void {
  row.scrollIntoView({ block: "nearest", inline: "nearest" });
  const doc = row.ownerDocument;
  const { left, width, top } = row.getBoundingClientRect();
  for (let at = doc.elementFromPoint(left + width / 2, top + 1); at && !at.contains(row) && !row.contains(at); at = at.parentElement) {
    const { position } = doc.defaultView!.getComputedStyle(at);
    if (position !== "fixed" && position !== "sticky") continue;
    // Only a bar across the top: a card floating lower down is not moved away from.
    const { bottom } = at.getBoundingClientRect();
    if (bottom > doc.defaultView!.innerHeight / 2) return;
    doc.defaultView!.scrollBy({ top: top - bottom, behavior: "instant" });
    return;
  }
}

/** Listens on `doc`; the returned function stops and takes every mark back. */
export function installListSelection(doc: Document): () => void {
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("click", onClick);
  doc.addEventListener("keydown", onKeyDown);
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("click", onClick);
    doc.removeEventListener("keydown", onKeyDown);
    doc.querySelectorAll("[data-selected]").forEach((el) => el.removeAttribute("data-selected"));
  };
}

/** Installed while the mode is `select`, gone under `hover`. */
export function followPointerFeedback(mode: { get: () => "hover" | "select"; subscribe: (listener: () => void) => () => void }, doc: Document): void {
  let stop: (() => void) | null = null;
  const sync = () => {
    const wanted = mode.get() === "select";
    if (wanted && !stop) stop = installListSelection(doc);
    else if (!wanted && stop) {
      stop();
      stop = null;
    }
  };
  mode.subscribe(sync);
  sync();
}
