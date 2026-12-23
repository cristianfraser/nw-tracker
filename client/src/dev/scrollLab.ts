/**
 * Dev-only: tries the scrolling traits live (`scroll/scrollTraits.ts`), set on `<html>` over the
 * theme's. «Theme» and the sliders' «Reset» leave the theme's own values.
 * Nothing here runs at import time: the module is dropped from production builds with the panel.
 */
import { scrollTraits } from "../scroll/scrollTraits";
import { gridAt } from "../scroll/steppedScroll";

const STORAGE_KEY = "nw-tracker.dev.scroll";
const KIND = "--scroll-kind";
const SLIDERS = [
  { token: "--scroll-step-min", label: "Min px", min: 4, max: 64, step: 1, unit: "px", theirs: "20px" },
  { token: "--scroll-step-ratio", label: "× height", min: 0.005, max: 0.1, step: 0.001, unit: "", theirs: "0.044" },
  { token: "--scroll-step-max", label: "Max px", min: 4, max: 96, step: 1, unit: "px", theirs: "36px" },
  { token: "--scroll-wheel-lines", label: "Lines", min: 1, max: 10, step: 1, unit: "", theirs: "3" },
] as const;
const KINDS = ["theme", "native", "stepped"] as const;

/** `token → value` of what is overridden. */
function stored(): Map<string, string> {
  const pairs = localStorage.getItem(STORAGE_KEY)?.split(";").filter(Boolean) ?? [];
  return new Map(pairs.map((pair) => pair.split("=", 2) as [string, string]));
}

export function mountScrollLab(): HTMLElement {
  const overrides = stored();
  const root = document.createElement("div");
  const title = document.createElement("div");
  title.className = "dp-label";
  title.textContent = "Scroll";
  const seg = document.createElement("div");
  seg.className = "dp-seg";
  root.append(title, seg);

  const apply = () => {
    const style = document.documentElement.style;
    for (const token of [KIND, ...SLIDERS.map((s) => s.token)]) {
      const value = overrides.get(token);
      if (value === undefined) style.removeProperty(token);
      else style.setProperty(token, value);
    }
    // A theme with native scrolling names no steps: forced stepped, it takes Windows 95's.
    if (overrides.get(KIND) === "stepped") {
      const css = getComputedStyle(document.documentElement);
      for (const { token, theirs } of SLIDERS) if (!css.getPropertyValue(token)) style.setProperty(token, theirs);
    }
    if (overrides.size === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, [...overrides].map((pair) => pair.join("=")).join(";"));
    scrollTraits.refresh();
    refresh();
  };

  const buttons = KINDS.map((kind) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = kind;
    button.onclick = () => {
      if (kind === "theme") overrides.delete(KIND);
      else overrides.set(KIND, kind);
      apply();
    };
    seg.appendChild(button);
    return { kind, button };
  });

  const rows = SLIDERS.map((slider) => {
    const row = document.createElement("label");
    row.title = slider.token;
    row.style.cssText = "display:grid;grid-template-columns:56px 1fr 34px;align-items:center;gap:6px;margin:4px 0 0";
    const name = document.createElement("span");
    name.textContent = slider.label;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(slider.min);
    input.max = String(slider.max);
    input.step = String(slider.step);
    input.style.cssText = "min-width:0;margin:0;padding:0";
    const output = document.createElement("output");
    input.oninput = () => {
      overrides.set(slider.token, `${input.value}${slider.unit}`);
      apply();
    };
    row.append(name, input, output);
    root.appendChild(row);
    return { slider, input, output };
  });

  // The step of the box under the pointer, or of the last one scrolled.
  const readout = document.createElement("div");
  readout.className = "dp-label";
  root.appendChild(readout);
  let watched: Element = document.documentElement;
  const show = () => {
    const { stepped } = scrollTraits.get();
    if (!stepped) readout.textContent = "native";
    else {
      const { height, ideal, line, rows, step } = gridAt(watched, stepped);
      const px = (n: number) => Math.round(n * 10) / 10;
      readout.textContent = `box ${height}px: ideal ${px(ideal)} → ${rows ? "row" : "line"} ${px(line)} → step ${px(step)}px, notch ${px(step * stepped.lines)}px`;
    }
  };
  const watch = (e: Event) => {
    const target = e.target instanceof Element ? e.target : document.documentElement;
    // Not the panel's own box, and nothing while it is closed.
    if (!readout.offsetParent || target.closest("[data-dev-panel]")) return;
    watched = target;
    show();
  };
  document.addEventListener("pointerover", watch, { passive: true });
  document.addEventListener("scroll", watch, { capture: true, passive: true });

  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "dp-action";
  reset.textContent = "Reset scroll";
  reset.onclick = () => {
    overrides.clear();
    apply();
  };
  root.appendChild(reset);

  function refresh(): void {
    const active = overrides.get(KIND) ?? "theme";
    for (const { kind, button } of buttons) button.setAttribute("aria-pressed", String(kind === active));
    const css = getComputedStyle(document.documentElement);
    for (const { slider, input, output } of rows) {
      const value = css.getPropertyValue(slider.token).trim().replace("px", "");
      input.value = value || String(slider.min);
      output.textContent = value || "–";
    }
    // Not while the panel is being built: the app has no layout yet.
    if (readout.offsetParent) show();
  }
  apply();
  return root;
}
