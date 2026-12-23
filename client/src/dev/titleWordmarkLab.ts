/**
 * Dev-only: the size and the boldness of the About title's lettering (`--about-title-brand-scale` /
 * `-weight`), set on `<html>` so the page reacts live. Only themes that draw the lettering read them.
 * Nothing here runs at import time: the module is dropped from production builds with the panel.
 */
const STORAGE_KEY = "nw-tracker.dev.titleWordmark";

/** `defaultValue` is what the theme's stylesheet sets: at it, nothing is overridden. */
const SLIDERS = [
  { token: "--about-title-brand-scale", label: "Size ×", min: 1, max: 4, defaultValue: 2 },
  { token: "--about-title-brand-weight", label: "Boldness", min: 0, max: 3, defaultValue: 0 },
] as const;

function storedValues(): number[] {
  const parts = localStorage.getItem(STORAGE_KEY)?.split(",") ?? [];
  return SLIDERS.map((slider, i) => {
    const value = Number.parseInt(parts[i] ?? "", 10); // convention-ok: this module's own stored digit
    return value >= slider.min && value <= slider.max ? value : slider.defaultValue;
  });
}

export function mountTitleWordmarkLab(): HTMLElement {
  const values = storedValues();
  const root = document.createElement("div");
  const title = document.createElement("div");
  title.className = "dp-label";
  title.textContent = "Title wordmark";
  root.appendChild(title);

  const apply = (i: number) => {
    const slider = SLIDERS[i];
    const value = values[i];
    if (!slider || value === undefined) throw new Error(`title wordmark: no slider ${i}`);
    const style = document.documentElement.style;
    if (value === slider.defaultValue) style.removeProperty(slider.token);
    else style.setProperty(slider.token, String(value));
  };

  SLIDERS.forEach((slider, i) => {
    const row = document.createElement("label");
    row.title = slider.token;
    row.style.cssText = "display:grid;grid-template-columns:56px 1fr 12px;align-items:center;gap:6px;margin:0";
    const name = document.createElement("span");
    name.textContent = slider.label;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(slider.min);
    input.max = String(slider.max);
    input.step = "1";
    input.value = String(values[i]);
    input.style.cssText = "min-width:0;margin:0;padding:0";
    const output = document.createElement("output");
    output.textContent = input.value;
    input.oninput = () => {
      values[i] = input.valueAsNumber;
      output.textContent = input.value;
      apply(i);
      localStorage.setItem(STORAGE_KEY, values.join(","));
    };
    row.append(name, input, output);
    root.appendChild(row);
    apply(i);
  });
  return root;
}
