import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { resolveVersionInfo } from "../scripts/version-info.mjs";
import { pointerFeedbackCss } from "./scripts/postcss-pointer-feedback.mjs";
import { pdfjsAssets } from "./scripts/vite-pdfjs-assets.mjs";

// Cloudflare Web Analytics token, substituted into %VITE_CF_ANALYTICS_TOKEN% in
// index.html. Default to "" so Vite doesn't warn about an undefined var on every
// index.html transform in local dev/build; the hosted demo's real env var (render.yaml)
// takes precedence over this default.
process.env.VITE_CF_ANALYTICS_TOKEN ??= "";
// The hosted demo builds with DEMO_MODE=1 in its env (render.yaml): the client hides what the
// demo server refuses (the usage panel). A local rehearsal sets VITE_DEMO_MODE=1 itself.
process.env.VITE_DEMO_MODE ??= process.env.DEMO_MODE === "1" ? "1" : "";

const apiProxy = {
  "/api": {
    target: process.env.NW_TRACKER_API_PROXY_TARGET ?? "http://localhost:3001",
    changeOrigin: true,
  },
};

/**
 * The built stylesheet's link, moved from `<head>` into `<body>`, just before `#root`. In the head it
 * holds back every paint, and the blank page is the browser's own colour; in the body it holds back
 * only what follows it, so the page is already the theme's colour (index.html's inline style). iOS
 * Safari also wants something above the link that it counts as content (index.html's empty svg).
 *
 * The script after the link is what keeps the app's code behind the stylesheet: a script waits for
 * it, and so the parser does. Without it WebKit runs the app's module script before the stylesheet
 * has loaded. It must not be empty: an empty script waits for nothing.
 */
function stylesheetInBody(): Plugin {
  return {
    name: "nw-stylesheet-in-body",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const links = html.match(/[ \t]*<link rel="stylesheet"[^>]*>\n?/g);
        if (links?.length !== 1) throw new Error(`index.html: expected one stylesheet link, found ${links?.length ?? 0}`);
        const [link] = links;
        const root = '<div id="root">';
        if (!html.includes(root)) throw new Error("index.html: no #root to put the stylesheet link before");
        return html.replace(link, "").replace(root, `${link.trim()}\n    <script>0</script>\n    ${root}`);
      },
    },
  };
}

export default defineConfig({
  // pdfjsAssets: pdf.js's fonts and decoders for the document viewer (scripts/vite-pdfjs-assets.mjs).
  plugins: [react(), pdfjsAssets(), stylesheetInBody()],
  // Bake the client version into the bundle (dev-server start / build time). The
  // server reports its own version at /api/health — see scripts/version-info.mjs.
  define: { __NW_CLIENT_VERSION__: JSON.stringify(resolveVersionInfo()) },
  // Every `:hover` rule, the library's too, is off under a theme that selects instead (the script's header).
  css: { postcss: { plugins: [pointerFeedbackCss()] } },
  server: {
    port: 5173,
    proxy: apiProxy,
  },
  build: {
    // One stylesheet for the app, not one per lazy page: a stylesheet that arrives restyles the whole
    // document (0,1–0,5 s each on a phone), and the idle prefetch (src/lazyChunks.ts) brought one with
    // almost every page, while a visitor was already tapping.
    cssCodeSplit: false,
    // Vite inlines a file under 4 kB into the stylesheet, which made every theme ship the others'
    // small fonts. A font or a theme's image stays a file, fetched only when something draws it;
    // `undefined` = the default.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") || file.includes("/assets/win95/") ? false : undefined),
  },
  preview: {
    port: 4173,
    proxy: apiProxy,
  },
});
