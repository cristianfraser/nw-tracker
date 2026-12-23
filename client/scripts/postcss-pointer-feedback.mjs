/**
 * Under `--pointer-feedback: select` (`src/pointerFeedback.ts` writes it on `<html>` as
 * `data-pointer-feedback`) nothing changes its look because the pointer is over it: every `:hover`
 * in the app's and the library's stylesheets is made false there. `:where` adds no specificity, so
 * under `hover` each rule matches and weighs as written.
 *
 * A rule that is reading data by pointer keeps its hover: a comment `pointer-reading` right before it.
 */
const EXEMPT = ':not(:where([data-pointer-feedback="select"] *))';

export function hoverUnlessSelect(selector) {
  return selector.replace(/:hover(?![\w-])/g, `:hover${EXEMPT}`);
}

export function pointerFeedbackCss() {
  return {
    postcssPlugin: "nw-pointer-feedback",
    Rule(rule) {
      if (!rule.selector.includes(":hover") || rule.selector.includes("data-pointer-feedback")) return;
      const before = rule.prev();
      if (before?.type === "comment" && before.text.startsWith("pointer-reading")) return;
      rule.selector = hoverUnlessSelect(rule.selector);
    },
  };
}
pointerFeedbackCss.postcss = true;
