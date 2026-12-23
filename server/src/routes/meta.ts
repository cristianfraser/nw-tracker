/** Health check + nav/meta trees (sidebar nav, rates instruments). Split verbatim from index.ts; paths unchanged. */
import express from "express";
import { performance } from "node:perf_hooks";
import { getAppVersion } from "../appVersion.js";
import { servedClientBuildId } from "../clientBuild.js";
import { demoModeEnabled, servedDemoStory } from "../demoMode.js";
import { currenciesPayload } from "../displayUnits.js";
import { getNetWorthNavGroupNodeWithLiabilities } from "../navTree.js";
import { cachedSidebarNavPayload } from "../sidebarNavChartBuckets.js";

/** A sidebar answer slower than this is logged (a cached one takes a few ms). */
const SIDEBAR_NAV_SLOW_MS = 100;

export function registerMetaRoutes(app: express.Express): void {
app.get("/api/health", (_req, res) => {
  const demoStory = servedDemoStory();
  res.json({
    ok: true,
    version: getAppVersion(),
    client_build: servedClientBuildId(),
    // The demo's next build reads it to know whether the database on the disk can stay (demoStory.ts).
    ...(demoStory && { demo_story: demoStory }),
  });
});

/** Loaded currencies (code, symbol, minor digits, tier): the client's display-unit picker and money formats. */
app.get("/api/currencies", (_req, res) => {
  res.json(currenciesPayload());
});

/** Recursive portfolio groups (accounts + nested groups) with resolved colors. */
/** Sidebar navigation tree (DB-driven; matches legacy layout). `main` nodes carry `chart_buckets`.
 * The hosted demo hides the wealth-percentile link (personal-context page; its API 404s there too);
 * the tax return shows, on the demo person's own documents. */
app.get("/api/meta/sidebar-nav", (_req, res) => {
  const t = performance.now();
  const payload = cachedSidebarNavPayload();
  const ms = performance.now() - t;
  // Every page's frame waits on it: a slow answer (a cold build) is worth a line in the log.
  if (ms >= SIDEBAR_NAV_SLOW_MS) console.log(`sidebar-nav: built in ${ms.toFixed(0)}ms (cache miss)`);
  res.json({
    ...payload,
    wealth_percentile: demoModeEnabled() ? null : payload.wealth_percentile,
  });
});

/** Control panel account tree — all portfolio-linked accounts (includes chart-inactive) and the Pasivos groups. */
app.get("/api/meta/panel-net-worth-tree", (_req, res) => {
  res.json({ net_worth: getNetWorthNavGroupNodeWithLiabilities({ includeChartInactiveAccounts: true }) });
});

}
