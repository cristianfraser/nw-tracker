/**
 * Theme scopes: an element with `data-theme-scope="<theme>"` draws what is inside it in that theme,
 * whatever the page's theme is (the demo's offer of the other theme). Generated from the stylesheet
 * itself, so a theme's values are written once:
 *
 * - a scope block per theme: the `:root` values, then the theme's own (the default scope unsets
 *   every value only another theme declares);
 * - every `:root[data-theme="x"] <descendant>` rule also applies inside an `x` scope, and no longer
 *   inside another theme's scope (`:not(:where())`, so no specificity changes).
 *
 * Only top-level blocks give a scope its values: a theme's by-width values stay the page's. The
 * library's `--crfrsr-*` variables are set on `<html>` and keep the page's theme.
 */
const DEFAULT_THEME = "default";
const THEME_ROOT = /^:root\[data-theme="([a-z0-9-]+)"\]$/;
const THEME_DESCENDANT = /^:root\[data-theme="([a-z0-9-]+)"\]\s+(?=\S)/;
/** The type a root or body gives its page, taken again from the scope's own values. */
const PAGE_TYPE = {
  "font-family": "var(--font-sans)",
  "font-weight": "400",
  "font-size": "var(--font-size-body)",
  "line-height": "var(--line-height-body)",
  "letter-spacing": "normal",
  "text-transform": "none",
  "text-align": "start",
  color: "var(--text)",
};

const scope = (theme) => `[data-theme-scope="${theme}"]`;

/** `selector` with `extra` on its last compound, before any pseudo-element. */
function narrowed(selector, extra) {
  let depth = 0;
  for (let i = 0; i < selector.length - 1; i++) {
    if (selector[i] === "(") depth++;
    else if (selector[i] === ")") depth--;
    else if (depth === 0 && selector[i] === ":" && selector[i + 1] === ":") {
      return selector.slice(0, i) + extra + selector.slice(i);
    }
  }
  return selector + extra;
}

export function themeScope() {
  return {
    postcssPlugin: "nw-theme-scope",
    Once(root, { list, Rule, Declaration }) {
      const base = new Map();
      const themes = new Map();
      for (const node of root.nodes) {
        if (node.type !== "rule") continue;
        const theme = THEME_ROOT.exec(node.selector)?.[1];
        const into = node.selector === ":root" ? base : theme ? (themes.get(theme) ?? themes.set(theme, new Map()).get(theme)) : null;
        if (!into) continue;
        node.each((d) => {
          if (d.type === "decl") into.set(d.prop, d.value);
        });
      }
      // Only the app's own stylesheet declares themes.
      if (themes.size === 0) return;
      const names = [DEFAULT_THEME, ...themes.keys()];

      root.walkRules((rule) => {
        if (!rule.selector.includes(":root[data-theme=")) return;
        const out = [];
        for (const part of list.comma(rule.selector)) {
          const match = THEME_DESCENDANT.exec(part);
          // Scrollbar parts stay the page's: the scopes hold no scroll box.
          if (!match || part.includes("::-webkit-scrollbar")) {
            out.push(part);
            continue;
          }
          const theme = match[1];
          const rest = part.slice(match[0].length);
          const others = names.filter((n) => n !== theme).flatMap((n) => [scope(n), `${scope(n)} *`]);
          out.push(narrowed(part, `:not(:where(${others.join(", ")}))`));
          out.push(`${scope(theme)}[data-theme-scope] ${rest}`);
        }
        rule.selector = out.join(",\n");
      });

      for (const name of names) {
        const values = new Map();
        for (const [theme, decls] of themes) {
          if (theme !== name) for (const prop of decls.keys()) values.set(prop, "initial");
        }
        for (const [prop, value] of [...base, ...(themes.get(name) ?? [])]) values.set(prop, value);
        for (const [prop, value] of Object.entries(PAGE_TYPE)) values.set(prop, value);
        const rule = new Rule({ selector: scope(name) });
        for (const [prop, value] of values) rule.append(new Declaration({ prop, value }));
        root.append(rule);
      }
    },
  };
}
