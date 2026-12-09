#!/usr/bin/env node
/**
 * One browser smoke run over every page of the app, on the synthetic database and a BUILT client.
 *
 *   npm run browser-smoke [-- --only=<substring>] [--headed] [--full] [--workers=4]
 *                         [--no-build] [--keep]
 *
 * What it does: builds the client (`npm run build -w nw-tracker-client`) into `client/dist` when
 * that path does not exist (the server serves only that path, `staticClientDist.ts`, and the build
 * cannot be redirected without touching it; a `client/dist` that exists, directory or symlink, is
 * used as it is, never rebuilt or removed, and the output says so); copies the Vitest person
 * (`server/data/nw-tracker.test.db`, read only, `VACUUM INTO`) into a temporary directory; starts ONE
 * server from source on a free port with background jobs off (the way `scripts/payload-diff.sh`
 * does); opens every route in system Chrome (playwright-core, headless, no browser download) and
 * records what is visibly broken. The server, the temporary directory and a build this run made
 * are removed at exit, also on a failure or SIGINT.
 *
 * Routes are discovered, not written down: every route of the sidebar nav tree
 * (`GET /api/meta/sidebar-nav`, each node's `route_path`), every account (`GET /api/accounts`), the
 * panel pages (`panelSubroutes.ts`) and a short list of static routes that no nav node lists. The
 * static `<Route path>` patterns of `client/src/App.tsx` are matched against what is visited; a
 * pattern no visited route matches is a failure (a page that went missing from the smoke), and a
 * 404 route is visited once to check the not-found page itself.
 *
 * Each load is a fresh browser context with the language (`nw-tracker.language`) and the display
 * unit (`nw-tracker.displayUnit`) in localStorage. The full matrix is routes x {es, en} x every core
 * currency (`GET /api/currencies`); it is run with `--full`. By default every route is loaded once
 * in (es, first unit) and the other combinations rotate across the routes of the same page KIND
 * (the route pattern, an account's nav group), so each language and each unit is seen on every kind
 * (the other units alternate en/es: with clp, eur, usd a kind sees es+clp, en+eur, es+usd).
 *
 * FAILURES (exit 1): a `console.error` or uncaught page error; an error boundary shown; a response
 * of 400 or more or a failed request on the app's own origin; visible text «NaN», «undefined»,
 * «Invalid Date», «[object Object]» or a raw i18n key (a dotted path that exists in master.json).
 * WARNINGS (exit 0): in English, visible Spanish UI words taken from master.json (account names and
 * merchants are Spanish by nature, so this is a hint), and a page still dimmed (`aria-busy`) when
 * the wait for it ended.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const only = opt("only");
const headed = flag("headed");
const full = flag("full");
const noBuild = flag("no-build");
const workers = Number(opt("workers", "4"));

/** Static routes no nav node lists (the router has them; the coverage check below proves it). */
const EXTRA_ROUTES = [
  "/dashboard",
  "/flows/deposits/reconciliation",
  "/flows/expenses/real_estate",
  "/liabilities/mortgage",
];
/** A path no route matches: the not-found page itself. */
const NOT_FOUND_ROUTE = "/this-page-does-not-exist";

/** Per-load bounds (ms): navigation, the API going quiet, the dimmed (aria-busy) markers going away. */
const NAV_TIMEOUT = 30000;
const QUIET_MS = 700;
const SETTLE_CAP = 30000;

/**
 * Known issues and environment limits, named here with their reasons, never silently dropped. An entry is
 * `{ match: RegExp tested against "<route> <what>", reason: string }`; a match is printed as
 * KNOWN, not counted as a failure.
 */
const KNOWN_ISSUES = [
  {
    // The receipt-photo tile reads the ingest SERVICE (a separate process this smoke does not start); the route
    // answers 503 `ingest_unavailable` by design and the tile words it («loadError»).
    match: /^\/flows\/expenses\/groceries HTTP 503: GET \/api\/groceries\/receipt-photos$/,
    reason: "no ingest service in the smoke; the server answers 503 ingest_unavailable and the tile shows it",
  },
];

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (m) => console.log(`[${secs().padStart(5)}s] ${m}`);

// ---- lifecycle -----------------------------------------------------------------------------------
let tmpDir = null;
let serverProc = null;
let builtDist = null;
let browser = null;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (serverProc && serverProc.exitCode === null) {
    try {
      serverProc.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  if (builtDist && !flag("keep")) fs.rmSync(builtDist, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function buildClient() {
  const dist = path.join(REPO, "client", "dist");
  if (noBuild && !fs.existsSync(path.join(dist, "index.html"))) throw new Error("--no-build, but client/dist/index.html does not exist");
  let exists = false;
  try {
    fs.lstatSync(dist);
    exists = true;
  } catch {
    // absent
  }
  if (exists) {
    log(`client/dist exists (${fs.lstatSync(dist).isSymbolicLink() ? "symlink" : "directory"}): used as it is, not rebuilt (remove it to have this run build one)`);
    return;
  }
  log("building the client into client/dist (removed at exit; the server serves only that path)");
  const r = spawnSync("npm", ["run", "build", "-w", "nw-tracker-client"], { cwd: REPO, encoding: "utf8", env: { ...process.env, DEMO_MODE: "", VITE_DEMO_MODE: "" } });
  builtDist = dist;
  if (r.status !== 0) throw new Error(`client build failed:\n${(r.stdout ?? "").slice(-2000)}\n${(r.stderr ?? "").slice(-2000)}`);
}

async function startServer() {
  const base = path.join(REPO, "server", "data", "nw-tracker.test.db");
  if (!fs.existsSync(base)) throw new Error(`no ${base}: run the server tests once to generate the test database`);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-browser-smoke."));
  const db = path.join(tmpDir, "smoke.db");
  const r = spawnSync("sqlite3", [base, `VACUUM INTO '${db}'`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`copying the test database failed: ${r.stderr}`);
  const port = await freePort();
  let output = "";
  serverProc = spawn("node", ["--import", "tsx", "src/index.ts"], {
    cwd: path.join(REPO, "server"),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", NW_TRACKER_TEST_DB: db, BACKGROUND_JOBS_ENABLED: "0", SERVE_CLIENT_DIST: "1", DEMO_MODE: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.on("data", (d) => (output += d));
  serverProc.stderr.on("data", (d) => (output += d));
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120000;
  for (;;) {
    if (serverProc.exitCode !== null) throw new Error(`the server exited (${serverProc.exitCode}):\n${output.slice(-3000)}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`the server did not answer /api/health in 120 s:\n${output.slice(-3000)}`);
    await new Promise((r2) => setTimeout(r2, 250));
  }
  return { baseUrl, serverOutput: () => output };
}

// ---- discovery -----------------------------------------------------------------------------------
async function getJson(baseUrl, p) {
  const res = await fetch(baseUrl + p);
  if (!res.ok) throw new Error(`GET ${p} -> ${res.status}`);
  return res.json();
}

/** @returns {Promise<{units: string[], routes: {path: string, kind: string}[]}>} */
async function discover(baseUrl) {
  const currencies = (await getJson(baseUrl, "/api/currencies")).currencies ?? [];
  const units = currencies.filter((c) => c.tier === "core").map((c) => c.code);
  if (units.length === 0) throw new Error("GET /api/currencies lists no core currency");
  const nav = await getJson(baseUrl, "/api/meta/sidebar-nav");
  /** path -> kind */
  const routes = new Map();
  const add = (p, kind) => {
    if (p && !routes.has(p)) routes.set(p, kind);
  };
  const walk = (node, parentSlug) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.route_path === "string") {
      const isAccount = /^\/account\/\d+$/.test(node.route_path);
      add(node.route_path, isAccount ? `/account/:id under ${parentSlug ?? "root"}` : node.route_path.replace(/\/\d+(?=\/|$)/g, "/:id"));
    }
    for (const c of node.children ?? []) walk(c, node.slug);
  };
  for (const [k, v] of Object.entries(nav)) {
    if (k === "schema_version") continue;
    if (Array.isArray(v)) for (const n of v) walk(n, null);
    else walk(v, null);
  }
  // Accounts the tree does not list (hidden or outside the totals).
  const accounts = (await getJson(baseUrl, "/api/accounts")).accounts ?? [];
  for (const a of accounts) add(`/account/${a.id}`, `/account/:id under ${a.bucket_slug ?? "none"}`);
  // Panel pages.
  const panelSrc = fs.readFileSync(path.join(REPO, "client/src/pages/panel/panelSubroutes.ts"), "utf8");
  for (const m of panelSrc.matchAll(/slug:\s*"([^"]+)"/g)) add(`/panel/${m[1]}`, "/panel/:page");
  for (const p of EXTRA_ROUTES) add(p, p);
  add(NOT_FOUND_ROUTE, "not-found");
  return { units, routes: [...routes].map(([p, kind]) => ({ path: p, kind })) };
}

/** Every `<Route path>` of App.tsx must be matched by a visited route (a page the smoke would miss). */
function routerCoverageGaps(visited) {
  const src = fs.readFileSync(path.join(REPO, "client/src/App.tsx"), "utf8");
  const gaps = [];
  const panel = visited.filter((p) => p.startsWith("/panel/"));
  const toRe = (pattern) => new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\/\*$/, "(/.*)?").replace(/:[A-Za-z]+/g, "[^/]+") + "$");
  for (const m of src.matchAll(/<Route\s[^>]*path=\{?"([^"]+)"/g)) {
    const pattern = m[1];
    if (pattern === "*" || pattern === "/privacy") continue; // the not-found route; /privacy is the demo tour's
    const full2 = pattern.startsWith("/") ? pattern : `/flows/${pattern}`;
    if (full2 === "/panel") continue;
    if (!visited.some((p) => toRe(full2).test(p))) gaps.push(pattern);
  }
  if (panel.length === 0) gaps.push("/panel/*");
  return gaps;
}

// ---- text checks ---------------------------------------------------------------------------------
const master = JSON.parse(fs.readFileSync(path.join(REPO, "client/src/i18n/master.json"), "utf8"));
const NAMESPACES = Object.keys(master);
const isLeaf = (v) => v && typeof v === "object" && typeof v.en === "string" && typeof v.es === "string";
function keyExists(dotted) {
  // A key may itself contain dots (`"accountType.equity"`): match greedily by trying every split.
  const parts = dotted.split(".");
  const go = (node, i) => {
    if (i === parts.length) return true;
    if (!node || typeof node !== "object" || isLeaf(node)) return false;
    for (let j = i + 1; j <= parts.length; j++) {
      const k = parts.slice(i, j).join(".");
      if (k in node && go(node[k], j)) return true;
    }
    return false;
  };
  return go(master, 0);
}
const RAW_KEY_RE = new RegExp(`(?<![\\w./@-])(?:${NAMESPACES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:\\.[A-Za-z][A-Za-z0-9_]*)+(?![\\w@-])`, "g");

/** Single-word Spanish UI labels of the shared namespaces that are not an English word anywhere in the master. */
const SPANISH_WORDS = (() => {
  const enWords = new Set();
  const leaves = [];
  const walk = (node, ns) => {
    if (isLeaf(node)) {
      for (const w of node.en.toLowerCase().split(/[^a-záéíóúñü]+/)) if (w) enWords.add(w);
      leaves.push({ ns, es: node.es, en: node.en });
      return;
    }
    if (node && typeof node === "object") for (const v of Object.values(node)) walk(v, ns);
  };
  for (const [ns, v] of Object.entries(master)) walk(v, ns);
  const wanted = new Set(["common", "table", "sidebar", "surfaceControls", "flows", "dashboard", "accountDetail", "rates", "calendar"]);
  const words = new Set();
  for (const l of leaves) {
    if (!wanted.has(l.ns)) continue;
    for (const w of l.es.toLowerCase().split(/[^a-záéíóúñü]+/)) {
      if (w.length >= 5 && !enWords.has(w) && /[a-z]/.test(w)) words.add(w);
    }
  }
  return words;
})();

function textFindings(text, lang) {
  const failures = [];
  const warnings = [];
  for (const [re, what] of [
    [/\bNaN\b/, "visible text «NaN»"],
    [/\bundefined\b/, "visible text «undefined»"],
    [/Invalid Date/, "visible text «Invalid Date»"],
    [/\[object Object\]/, "visible text «[object Object]»"],
  ]) {
    const m = re.exec(text);
    if (m) failures.push(`${what}: …${text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, " ")}…`);
  }
  const rawKeys = new Set();
  for (const m of text.matchAll(RAW_KEY_RE)) if (keyExists(m[0])) rawKeys.add(m[0]);
  if (rawKeys.size > 0) failures.push(`raw i18n key shown: ${[...rawKeys].slice(0, 5).join(", ")}`);
  if (lang === "en") {
    const hits = new Map();
    for (const w of text.toLowerCase().split(/[^a-záéíóúñü]+/)) if (SPANISH_WORDS.has(w)) hits.set(w, (hits.get(w) ?? 0) + 1);
    if (hits.size > 0) warnings.push(`Spanish words in English mode: ${[...hits.keys()].slice(0, 8).join(", ")}`);
  }
  return { failures, warnings };
}

// ---- one load ------------------------------------------------------------------------------------
async function loadOnce(browser2, baseUrl, route, lang, unit) {
  const failures = [];
  const warnings = [];
  const context = await browser2.newContext({ viewport: { width: 1440, height: 1000 }, baseURL: baseUrl });
  await context.addInitScript(([l, u]) => {
    localStorage.setItem("nw-tracker.language", l);
    localStorage.setItem("nw-tracker.displayUnit", u);
  }, [lang, unit]);
  const page = await context.newPage();
  let inflight = 0;
  let lastActivity = Date.now();
  const origin = new URL(baseUrl).origin;
  const sameOrigin = (u) => u.startsWith(origin);
  const short = (u) => u.replace(origin, "");
  page.on("request", (r) => {
    if (sameOrigin(r.url()) && !/\/stream(\?|$)/.test(r.url())) {
      inflight++;
      lastActivity = Date.now();
    }
  });
  const done = (r) => {
    if (sameOrigin(r.url()) && !/\/stream(\?|$)/.test(r.url())) {
      inflight = Math.max(0, inflight - 1);
      lastActivity = Date.now();
    }
  };
  page.on("requestfinished", done);
  page.on("requestfailed", (r) => {
    done(r);
    const why = r.failure()?.errorText ?? "failed";
    // A request the client cancelled itself (react-query on a key change, a navigation) is no failure.
    if (sameOrigin(r.url()) && !/ERR_ABORTED/.test(why)) failures.push(`request failed (${why}): ${r.method()} ${short(r.url())}`);
  });
  page.on("response", (res) => {
    if (sameOrigin(res.url()) && res.status() >= 400) failures.push(`HTTP ${res.status()}: ${res.request().method()} ${short(res.url())}`);
  });
  page.on("console", (m) => {
    // «Failed to load resource» repeats a response recorded above.
    if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) failures.push(`console.error: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => failures.push(`uncaught error: ${String(e.message ?? e).slice(0, 300)}`));

  try {
    await page.goto(route, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    // Settle: the API quiet for QUIET_MS and no dimmed (aria-busy) surface left, bounded.
    const deadline = Date.now() + SETTLE_CAP;
    let busy = true;
    while (Date.now() < deadline) {
      await page.waitForTimeout(150);
      if (inflight > 0 || Date.now() - lastActivity < QUIET_MS) continue;
      busy = await page.evaluate(() => document.querySelector('[aria-busy="true"]') !== null);
      if (!busy) break;
    }
    if (busy) warnings.push(`still dimmed (aria-busy) or loading after ${SETTLE_CAP / 1000} s`);
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => ({
      text: document.body.innerText,
      routeError: document.querySelector("main > p.error") !== null,
      appError: document.querySelector('[role="alert"]') !== null,
    }));
    // The boundaries' markers: RouteErrorBoundary's `routeError.title` paragraph, AppErrorBoundary's role="alert".
    const routeErrorTitle = master.routeError.title[lang];
    if (state.routeError && state.text.includes(routeErrorTitle)) failures.push(`route error boundary shown: «${routeErrorTitle}»`);
    if (state.appError) failures.push("app error boundary / alert shown");
    if (state.text.trim().length < 40) failures.push("blank page (almost no visible text)");
    const found = textFindings(state.text, lang);
    failures.push(...found.failures);
    warnings.push(...found.warnings);
    if (route === NOT_FOUND_ROUTE && !state.text.includes(master.notFound.title[lang])) failures.push("the not-found page did not render its title");
    if (route !== NOT_FOUND_ROUTE && state.text.includes(master.notFound.title[lang])) failures.push("not-found page shown for a route the app lists");
  } catch (e) {
    failures.push(`navigation: ${String(e.message ?? e).split("\n")[0]}`);
  } finally {
    await context.close();
  }
  // The not-found route answers 200 with the SPA shell; nothing else may 404.
  return { failures: [...new Set(failures)], warnings };
}

// ---- matrix --------------------------------------------------------------------------------------
function planLoads(routes, units) {
  const combos = [];
  for (const u of units) for (const l of ["es", "en"]) combos.push({ lang: l, unit: u });
  const base = combos[0]; // es + first unit
  const loads = [];
  if (full) {
    for (const r of routes) for (const c of combos) loads.push({ route: r.path, ...c });
    return loads;
  }
  const byKind = new Map();
  for (const r of routes) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r]);
  for (const r of routes) loads.push({ route: r.path, ...base });
  // Per kind, two more loads on different routes: the second language with the second unit, the base
  // language with the third (and so on): every language and every unit is seen on every kind.
  const extras = units.slice(1).map((u, i) => ({ lang: i % 2 === 0 ? "en" : "es", unit: u }));
  if (extras.every((c) => c.lang === "es")) extras.push({ lang: "en", unit: units[0] });
  for (const list of byKind.values()) extras.forEach((c, i) => loads.push({ route: list[(i + 1) % list.length].path, ...c }));
  return loads;
}

// ---- main ----------------------------------------------------------------------------------------
async function main() {
  let tBuild = 0;
  let t = Date.now();
  buildClient();
  tBuild = (Date.now() - t) / 1000;
  t = Date.now();
  const { baseUrl, serverOutput } = await startServer();
  const tServer = (Date.now() - t) / 1000;
  log(`server up at ${baseUrl} (${tServer.toFixed(1)} s, build ${tBuild.toFixed(1)} s)`);

  const { units, routes: all } = await discover(baseUrl);
  const gaps = routerCoverageGaps(all.map((r) => r.path));
  const routes = only ? all.filter((r) => r.path.includes(only)) : all;
  const loads = planLoads(routes, units).filter((l) => !only || l.route.includes(only));
  const languages = new Set(loads.map((l) => l.lang));
  log(`${routes.length} routes · units ${units.join(",")} · languages ${[...languages].join(",")} · ${loads.length} page loads (${full ? "full matrix" : "rotated matrix: every route in es+" + units[0] + ", then per page kind (route pattern, an account's nav group) one more route in each other unit, alternating en/es"}) · ${workers} workers`);

  browser = await chromium.launch({ channel: "chrome", headless: !headed });
  t = Date.now();
  const results = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= loads.length) return;
      const l = loads[i];
      const started = Date.now();
      const r = await loadOnce(browser, baseUrl, l.route, l.lang, l.unit);
      results.push({ ...l, ...r, ms: Date.now() - started });
      const mark = r.failures.length > 0 ? "FAIL" : r.warnings.length > 0 ? "warn" : "ok  ";
      process.stdout.write(`${mark} ${String(results.length).padStart(4)}/${loads.length} ${l.route} ${l.lang} ${l.unit}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, workers) }, worker));
  const tBrowse = (Date.now() - t) / 1000;
  await browser.close();
  browser = null;

  // ---- report ----
  results.sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : a.unit < b.unit ? -1 : 1));
  let failureCount = 0;
  let knownCount = 0;
  let warningCount = 0;
  console.log("");
  for (const r of results) {
    for (const f of r.failures) {
      const known = KNOWN_ISSUES.find((k) => k.match.test(`${r.route} ${f}`));
      if (known) {
        knownCount++;
        console.log(`KNOWN   ${r.route}  ${r.lang}  ${r.unit}  ${f}  [${known.reason}]`);
      } else {
        failureCount++;
        console.log(`FAILURE ${r.route}  ${r.lang}  ${r.unit}  ${f}`);
      }
    }
  }
  // One warning line per route, language and text: the units that showed it are listed.
  const warned = new Map();
  for (const r of results) {
    for (const w of r.warnings) {
      const key = `${r.route}  ${r.lang}  ${w}`;
      warned.set(key, [...(warned.get(key) ?? []), r.unit]);
    }
  }
  for (const [key, us] of warned) {
    warningCount++;
    const [route, lang, ...rest] = key.split("  ");
    console.log(`WARNING ${route}  ${lang}  [${us.join(",")}]  ${rest.join("  ")}`);
  }
  for (const g of gaps) {
    // A pattern with a parameter needs a row the synthetic person may not have (no property, so no
    // «real_estate/:accountSlug» place): only a warning. A static pattern no discovery reached is a failure.
    if (/:/.test(g)) {
      warningCount++;
      console.log(`WARNING router  App.tsx route pattern «${g}» has no discovered parameter value on this database: not visited`);
    } else {
      failureCount++;
      console.log(`FAILURE router  App.tsx route pattern «${g}» is matched by no route this smoke visits`);
    }
  }
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => `${r.route} ${r.lang} ${r.unit} ${(r.ms / 1000).toFixed(1)}s`);
  console.log(`slowest loads: ${slowest.join(" · ")}`);
  const serverErrors = serverOutput().split("\n").filter((l) => /\b(error|unhandled|exception)\b/i.test(l) && !/^\s*at /.test(l));
  if (serverErrors.length > 0) {
    warningCount += serverErrors.length;
    for (const l of serverErrors.slice(0, 10)) console.log(`WARNING server log  ${l.slice(0, 200)}`);
  }
  console.log(
    `\n${routes.length} routes · ${results.length} page loads · ${failureCount} failures · ${knownCount} known · ${warningCount} warnings · ` +
      `${secs()} s (build ${tBuild.toFixed(1)} s, server start ${tServer.toFixed(1)} s, browsing ${tBrowse.toFixed(1)} s)`
  );
  return failureCount > 0 ? 1 : 0;
}

main().then(
  (code) => {
    cleanup();
    process.exit(code);
  },
  async (e) => {
    console.error(e);
    try {
      await browser?.close();
    } catch {
      // closing a browser that never opened
    }
    cleanup();
    process.exit(2);
  }
);
