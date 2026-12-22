/**
 * Dev-only floating panel (bottom-left «DEV» pill): a home for the switches used while working on
 * a bug or a feature. Plain DOM, outside the React tree, so a tool works even when the app fails
 * to render. A new tool is one entry in `TOOLS`. Never mounted in production builds: Vite turns
 * `import.meta.env.DEV` into `false` there and the code is dropped.
 *
 * Labels are developer-facing English, not i18n copy.
 */
import { breakUiMode, setBreakUiMode, type BreakUiMode } from "./breakUiWorstCase";
import { mountTokenLab, SPACING_GROUP } from "./dev/spacingLab";
import { queryClient } from "./queryClient";

type DevTool =
  | {
      kind: "choice";
      label: string;
      options: readonly { value: string; label: string }[];
      current: () => string;
      select: (value: string) => void;
    }
  | { kind: "action"; label: string; run: () => void }
  | { kind: "custom"; render: () => HTMLElement };

const OPEN_STORAGE_KEY = "nw-tracker.dev.panelOpen";

const TOOLS: readonly DevTool[] = [
  {
    kind: "choice",
    label: "Data",
    options: [
      { value: "demo", label: "As served" },
      { value: "worst", label: "Worst case" },
    ],
    current: () => breakUiMode() ?? "demo",
    select: (value) => {
      setBreakUiMode(value === "worst" ? ("worst" satisfies BreakUiMode) : null);
      const url = new URL(window.location.href);
      url.searchParams.delete("data");
      window.location.href = url.toString();
    },
  },
  {
    kind: "action",
    label: "Refetch every query",
    run: () => void queryClient.invalidateQueries(),
  },
  { kind: "custom", render: () => mountTokenLab(SPACING_GROUP) },
];

const PANEL_CSS = `
[data-dev-panel]{position:fixed;left:12px;bottom:12px;z-index:2147483647;font:12px/1.3 system-ui,sans-serif;color:#111}
[data-dev-panel] button{font:inherit;color:inherit;cursor:pointer;border:0}
[data-dev-panel] .dp-pill{padding:3px 9px;border-radius:999px;background:#111;color:#fff;font-weight:600;letter-spacing:.04em;opacity:.55}
[data-dev-panel] .dp-pill:hover,[data-dev-panel][data-open] .dp-pill{opacity:1}
[data-dev-panel] .dp-body{display:none;margin-bottom:6px;padding:8px;min-width:200px;max-height:calc(100vh - 56px);overflow:auto;border-radius:8px;background:#fafafa;box-shadow:0 2px 10px rgba(0,0,0,.25)}
[data-dev-panel][data-open] .dp-body{display:grid;gap:8px}
[data-dev-panel] .dp-label{font-size:11px;color:#666;margin-bottom:3px}
[data-dev-panel] .dp-seg{display:flex;gap:2px;padding:2px;border-radius:999px;background:#e5e5e5}
[data-dev-panel] .dp-seg button{flex:1;padding:3px 8px;border-radius:999px;background:transparent}
[data-dev-panel] .dp-seg button[aria-pressed=true]{background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.15)}
[data-dev-panel] .dp-action{padding:4px 8px;border-radius:6px;background:#e5e5e5;text-align:left}
[data-dev-panel] .dp-action:hover{background:#d8d8d8}
@media print{[data-dev-panel]{display:none}}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderTool(tool: DevTool): HTMLElement {
  if (tool.kind === "custom") return tool.render();
  if (tool.kind === "action") {
    const button = el("button", "dp-action", tool.label);
    button.type = "button";
    button.onclick = tool.run;
    return button;
  }
  const row = el("div", "dp-tool");
  row.appendChild(el("div", "dp-label", tool.label));
  const seg = el("div", "dp-seg");
  const current = tool.current();
  for (const option of tool.options) {
    const button = el("button", "", option.label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(option.value === current));
    button.onclick = () => {
      if (option.value !== tool.current()) tool.select(option.value);
    };
    seg.appendChild(button);
  }
  row.appendChild(seg);
  return row;
}

export function mountDevPanel(): void {
  if (!import.meta.env.DEV || typeof document === "undefined") return;
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  document.head.appendChild(style);

  const panel = el("div", "");
  panel.setAttribute("data-dev-panel", "");
  const body = el("div", "dp-body");
  for (const tool of TOOLS) body.appendChild(renderTool(tool));
  const pill = el("button", "dp-pill", breakUiMode() === "worst" ? "DEV · worst" : "DEV");
  pill.type = "button";
  pill.title = "Dev panel";

  const setOpen = (open: boolean) => {
    panel.toggleAttribute("data-open", open);
    pill.setAttribute("aria-expanded", String(open));
    sessionStorage.setItem(OPEN_STORAGE_KEY, open ? "1" : "0");
  };
  pill.onclick = () => setOpen(!panel.hasAttribute("data-open"));
  setOpen(sessionStorage.getItem(OPEN_STORAGE_KEY) === "1");

  panel.append(body, pill);
  document.body.appendChild(panel);
}
