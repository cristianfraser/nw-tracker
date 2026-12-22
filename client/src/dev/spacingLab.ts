/**
 * Dev-only token lab: overrides a group of design tokens with inline custom properties on `<html>`
 * (they beat the stylesheet), so the whole app reacts live. Spacing is the first group; another
 * (radius, type) is one more `TokenGroup` and one more `TOOLS` entry in `devPanel.ts`.
 *
 * Values are edited in px and written in the group's unit. The state is ten base values plus a
 * scale factor, so dragging the dial never compounds or drifts.
 *
 * Nothing here runs at import time: the module is dropped from production builds with the panel.
 * The lab's own CSS is in literal px on purpose, so the tool does not move with the tokens.
 */
import { formatNumberInput, parseNumberInput } from "../format";

type TokenPreset = {
  id: string;
  label: string;
  /** Px per token; null = no override (the stylesheet's values). */
  values: readonly number[] | null;
};

export type TokenGroup = {
  id: string;
  label: string;
  /** `?<queryParam>=<preset id | comma-separated px>` applies on load. */
  queryParam: string;
  storageKey: string;
  tokens: readonly string[];
  /** The stylesheet's values in px, one per token. */
  defaults: readonly number[];
  unit: "rem" | "px";
  presets: readonly TokenPreset[];
};

export type TokenState = {
  /** Base px per token; null = the group's defaults. */
  px: readonly number[] | null;
  scale: number;
};

export const SPACING_GROUP: TokenGroup = {
  id: "spacing",
  label: "Spacing",
  queryParam: "space",
  storageKey: "nw-tracker.dev.spacingScale",
  tokens: [
    "--space-1",
    "--space-2",
    "--space-3",
    "--space-4",
    "--space-5",
    "--space-6",
    "--space-7",
    "--space-8",
    "--space-9",
    "--space-10",
  ],
  defaults: [2, 4, 6, 8, 10, 12, 16, 20, 24, 32],
  unit: "rem",
  presets: [
    { id: "default", label: "Default", values: null },
    { id: "tight", label: "Tight", values: [1, 2, 3, 4, 6, 8, 10, 12, 16, 24] },
    { id: "tighter", label: "Tighter", values: [1, 2, 2, 4, 4, 6, 8, 10, 12, 16] },
    { id: "flat-small", label: "Flat small", values: [1, 2, 2, 4, 6, 8, 10, 12, 16, 16] },
    { id: "powers", label: "Powers", values: [2, 2, 2, 4, 4, 8, 8, 16, 16, 32] },
    { id: "spacious", label: "Spacious", values: [4, 6, 8, 12, 14, 16, 24, 28, 32, 48] },
    { id: "extra-spacious", label: "Extra spacious", values: [4, 8, 12, 16, 20, 24, 32, 40, 48, 64] },
  ],
};

const SCALE_MIN = 0.5;
const SCALE_MAX = 2;
const SCALE_STEP = 0.05;

/** A token value: zero or more px with at most one decimal. */
const TOKEN_TEXT = /^\d+(\.\d)?$/;

function isTokenValue(value: unknown): value is number {
  return typeof value === "number" && TOKEN_TEXT.test(String(value));
}

/** `?space=` text: a preset id, or exactly one px value per token. Null = malformed. */
export function parseQueryValue(group: TokenGroup, raw: string): TokenState | null {
  const preset = group.presets.find((p) => p.id === raw);
  if (preset) return { px: preset.values, scale: 1 };
  const parts = raw.split(",");
  if (parts.length !== group.tokens.length || !parts.every((part) => TOKEN_TEXT.test(part))) return null;
  return { px: parts.map(Number), scale: 1 };
}

/** The stored JSON; null = not a state this group could have written. */
export function parseStoredState(group: TokenGroup, text: string): TokenState | null {
  let raw: unknown;
  try {
    // json-ok: both fields are checked below, anything else is dropped with a warning
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || !("px" in raw) || !("scale" in raw)) return null;
  const { px, scale } = raw;
  if (typeof scale !== "number" || !(scale >= SCALE_MIN && scale <= SCALE_MAX)) return null;
  if (px === null) return { px, scale };
  if (!Array.isArray(px) || px.length !== group.tokens.length || !px.every(isTokenValue)) return null;
  return { px, scale };
}

/** Each value × factor, to one decimal. Multiplied in tenths × hundredths so halves round up. */
export function scaleValues(values: readonly number[], factor: number): number[] {
  const hundredths = Math.round(factor * 100);
  return values.map((value) => Math.round((Math.round(value * 10) * hundredths) / 100) / 10);
}

/** `[property, value]` per token. */
export function declarations(group: TokenGroup, values: readonly number[]): [string, string][] {
  if (values.length !== group.tokens.length) {
    throw new Error(`${group.id}: ${values.length} values for ${group.tokens.length} tokens`);
  }
  const text = (px: number) => (group.unit === "px" ? `${px}px` : `${Number((px / 16).toFixed(5))}rem`);
  return group.tokens.map((token, i) => {
    const px = values[i];
    if (px === undefined) throw new Error(`${group.id}: no value for ${token}`);
    return [token, text(px)];
  });
}

export function cssBlock(group: TokenGroup, values: readonly number[]): string {
  const lines = declarations(group, values).map(([name, value]) => `  ${name}: ${value};`);
  return `:root {\n${lines.join("\n")}\n}\n`;
}

function effectiveValues(group: TokenGroup, state: TokenState): number[] {
  return scaleValues(state.px ?? group.defaults, state.scale);
}

function sameValues(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** The preset the state is, or null for «Custom». */
export function activePresetId(group: TokenGroup, state: TokenState): string | null {
  if (state.scale !== 1) return null;
  const px = sameValues(state.px, group.defaults) ? null : state.px;
  return group.presets.find((p) => sameValues(p.values, px))?.id ?? null;
}

function isOverride(group: TokenGroup, state: TokenState): boolean {
  return activePresetId(group, state) !== "default";
}

function applyState(group: TokenGroup, state: TokenState): void {
  const style = document.documentElement.style;
  if (!isOverride(group, state)) {
    for (const token of group.tokens) style.removeProperty(token);
    return;
  }
  for (const [name, value] of declarations(group, effectiveValues(group, state))) style.setProperty(name, value);
}

function saveState(group: TokenGroup, state: TokenState): void {
  if (isOverride(group, state)) localStorage.setItem(group.storageKey, JSON.stringify(state));
  else localStorage.removeItem(group.storageKey);
}

/** The state to start with: the URL parameter (then removed, so later edits survive a reload), else storage. */
function initialState(group: TokenGroup): TokenState {
  const url = new URL(window.location.href);
  const query = url.searchParams.get(group.queryParam);
  if (query !== null) {
    const parsed = parseQueryValue(group, query);
    if (parsed) {
      url.searchParams.delete(group.queryParam);
      window.history.replaceState(window.history.state, "", url);
      saveState(group, parsed);
      return parsed;
    }
    console.warn(`[dev] ignored ?${group.queryParam}=${query}: not a preset id or ${group.tokens.length} px values`);
  }
  const stored = localStorage.getItem(group.storageKey);
  if (stored !== null) {
    const parsed = parseStoredState(group, stored);
    if (parsed) return parsed;
    console.warn(`[dev] dropped an unreadable ${group.storageKey}`);
    localStorage.removeItem(group.storageKey);
  }
  return { px: null, scale: 1 };
}

const LAB_CSS = `
[data-dev-panel] .tl{display:grid;gap:6px;width:240px}
[data-dev-panel] .tl-presets{display:grid;grid-template-columns:1fr 1fr;gap:2px}
[data-dev-panel] .tl-presets button{padding:3px 6px;border-radius:6px;background:#e5e5e5;text-align:left}
[data-dev-panel] .tl-presets button[aria-pressed=true]{background:#111;color:#fff}
[data-dev-panel] .tl-row{display:grid;grid-template-columns:20px 56px 1fr;align-items:center;gap:6px;margin:0}
[data-dev-panel] .tl-row input{box-sizing:border-box;width:56px;height:20px;margin:0;padding:0 4px;border:1px solid #ccc;border-radius:4px;background:#fff;color:#111;font:inherit;text-align:right}
[data-dev-panel] .tl-row input[aria-invalid=true]{border-color:#c00;background:#fee}
[data-dev-panel] .tl-bar{height:8px;max-width:100%;border-radius:2px;background:#4a7bd0}
[data-dev-panel] .tl-scale{display:flex;align-items:center;gap:6px;margin:0}
[data-dev-panel] .tl-scale input{flex:1;min-width:0;margin:0;padding:0}
[data-dev-panel] .tl-scale output{width:36px;text-align:right}
`;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

/** Applies the persisted (or URL) state and returns the group's controls for the panel. */
export function mountTokenLab(group: TokenGroup): HTMLElement {
  let state = initialState(group);
  applyState(group, state);

  const root = node("div", "tl");
  root.appendChild(node("style", "", LAB_CSS));
  const title = node("div", "dp-label");
  root.appendChild(title);

  const update = (next: TokenState) => {
    state = next;
    applyState(group, state);
    saveState(group, state);
    refresh();
  };

  const presetGrid = node("div", "tl-presets");
  const presetButtons = group.presets.map((preset) => {
    const button = node("button", "", preset.label);
    button.type = "button";
    button.onclick = () => update({ px: preset.values, scale: 1 });
    presetGrid.appendChild(button);
    return { id: preset.id, button };
  });
  root.appendChild(presetGrid);

  const rows = group.tokens.map((token, index) => {
    const row = node("label", "tl-row");
    row.title = token;
    const input = node("input", "");
    input.type = "text";
    input.inputMode = "decimal";
    input.onchange = () => {
      const parsed = parseNumberInput(input.value);
      const value = parsed.ok ? parsed.value : null;
      if (!isTokenValue(value)) {
        input.setAttribute("aria-invalid", "true");
        return;
      }
      update({ px: effectiveValues(group, state).map((v, i) => (i === index ? value : v)), scale: 1 });
    };
    const bar = node("div", "tl-bar");
    row.append(node("span", "", String(index + 1)), input, bar);
    root.appendChild(row);
    return { input, bar };
  });

  const scaleRow = node("label", "tl-scale");
  const slider = node("input", "");
  slider.type = "range";
  slider.min = String(SCALE_MIN);
  slider.max = String(SCALE_MAX);
  slider.step = String(SCALE_STEP);
  slider.oninput = () => update({ px: state.px, scale: Number(slider.value) });
  const scaleText = node("output", "");
  scaleRow.append(node("span", "", "Scale ×"), slider, scaleText);
  root.appendChild(scaleRow);

  const copy = node("button", "dp-action", "Copy CSS");
  copy.type = "button";
  copy.onclick = () => {
    navigator.clipboard.writeText(cssBlock(group, effectiveValues(group, state))).then(
      () => (copy.textContent = "Copied"),
      (error: unknown) => {
        copy.textContent = "Copy failed (see console)";
        console.error(error);
      }
    );
  };
  root.appendChild(copy);

  function refresh(): void {
    const active = activePresetId(group, state);
    title.textContent = active === null ? `${group.label} (px) · Custom` : `${group.label} (px)`;
    for (const { id, button } of presetButtons) button.setAttribute("aria-pressed", String(id === active));
    const values = effectiveValues(group, state);
    for (const [i, value] of values.entries()) {
      const row = rows[i];
      if (!row) throw new Error(`${group.id}: no row for token ${i}`);
      row.input.value = formatNumberInput(value);
      row.input.removeAttribute("aria-invalid");
      row.bar.style.width = `${value}px`;
    }
    slider.value = String(state.scale);
    scaleText.textContent = formatNumberInput(state.scale);
    copy.textContent = "Copy CSS";
  }
  refresh();
  return root;
}
