import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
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

export default defineConfig({
  // pdfjsAssets: pdf.js's fonts and decoders for the document viewer (scripts/vite-pdfjs-assets.mjs).
  plugins: [react(), pdfjsAssets()],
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
