#!/usr/bin/env node
/**
 * The client files the link-preview image (client/public/og-image.png) is drawn from: what the
 * demo's `/dashboard` renders, as `scripts/render-og-image.mjs` shoots it (the sidebar hidden).
 * That is the import closure — static and dynamic imports, CSS `@import`s and CSS modules — of
 * the dashboard page (`DemoHomePage`), the ticker and the currency bar above it, plus the shell
 * that lays them out (`App.tsx` itself, not the other pages it imports) and the global stylesheet.
 * Tests and the locale files are left out: a locale change is nearly always another page's copy.
 *
 * Prints one repo-relative path per line; `scripts/release-demo.sh` counts the commits since the
 * image was rendered that touch them, so it asks for a re-render only when the dashboard changed.
 *
 *   node scripts/og-image-inputs.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_SRC = "client/src";
const ENTRIES = [
  "client/src/pages/DemoHomePage.tsx",
  "client/src/components/layout/MarketTickerPanel.tsx",
  "client/src/components/layout/AppDisplayPreferencesBar.tsx",
  "client/src/index.css",
];
/** Read for its own markup only: it imports every page. */
const SHELL = ["client/src/App.tsx", "client/index.html"];

const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join("/");

const files = new Set();
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.add(rel(p));
  }
})(path.join(ROOT, CLIENT_SRC));
for (const f of [...ENTRIES, ...SHELL]) if (!fs.existsSync(path.join(ROOT, f))) throw new Error(`og-image inputs: ${f} is gone — update ENTRIES`);

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const TS_SPECIFIER = /(?:\bimport|\bexport)\s+(?:type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g;
const CSS_SPECIFIER = /@import\s+(?:url\()?["']([^"']+)["']/g;

function resolve(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const stem = base.replace(/\.(js|jsx|ts|tsx|mjs)$/, "");
  for (const c of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`]) if (files.has(c)) return c;
  return null;
}

const seen = new Set();
const queue = [...ENTRIES];
while (queue.length) {
  const f = queue.pop();
  if (seen.has(f)) continue;
  seen.add(f);
  const src = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
  for (const m of src.matchAll(f.endsWith(".css") ? CSS_SPECIFIER : TS_SPECIFIER)) {
    const target = resolve(f, m[1] ?? m[2] ?? m[3]);
    if (target && !seen.has(target)) queue.push(target);
  }
}
for (const f of SHELL) seen.add(f);
process.stdout.write([...seen].sort().join("\n") + "\n");
