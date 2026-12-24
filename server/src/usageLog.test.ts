import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAggregationCached } from "./cacheRegistry.js";
import { usageDb } from "./usageDb.js";
import { histogramPercentile, usageHistogramBucket } from "./usageHistogram.js";
import { registerUsageRoutes } from "./routes/usage.js";
import {
  flushUsageLog,
  recordUsagePageView,
  recordUsageRequest,
  resetUsageLogBufferForTest,
  usageLogMiddleware,
  usageParamsKey,
} from "./usageLog.js";
import { usagePageRoute } from "./usagePagePath.js";
import { buildUsageEndpointTrend, buildUsageReport } from "./usageReport.js";

function clearTables(): void {
  usageDb().prepare(`DELETE FROM usage_endpoint_hourly`).run();
  usageDb().prepare(`DELETE FROM usage_page_views`).run();
}

describe("usage log keys", () => {
  it("keeps only the work-changing params, sorted", () => {
    expect(usageParamsKey({ unit: "usd", account_id: "12", days: "0", q: "lider" })).toBe("days=0&unit=usd");
    expect(usageParamsKey({})).toBe("");
  });

  it("groups page paths by their numeric segments", () => {
    expect(usagePageRoute("/account/123")).toBe("/account/:id");
    expect(usagePageRoute("/inversiones/brokerage/acciones")).toBe("/inversiones/brokerage/acciones");
  });

  it("puts a duration in the bucket of the first bound it does not exceed", () => {
    expect(usageHistogramBucket(0.4)).toBe(0);
    expect(usageHistogramBucket(2)).toBe(0);
    expect(usageHistogramBucket(3)).toBe(1);
    expect(usageHistogramBucket(120_000)).toBe(14);
  });

  it("interpolates a percentile inside its bucket and never above the max", () => {
    const hist = new Array<number>(15).fill(0);
    hist[5] = 10; // (50, 100]
    expect(histogramPercentile(hist, 0.5, 90)).toBe(75);
    expect(histogramPercentile(hist, 0.95, 90)).toBe(90);
    expect(histogramPercentile(new Array<number>(15).fill(0), 0.5, 0)).toBeNull();
  });
});

describe("usage log over HTTP", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(usageLogMiddleware());
    app.use(express.json());
    const router = express.Router();
    router.get("/:slug/thing", (req, res) => {
      res.json({ value: getAggregationCached(`daily.series|vitest-usage|${req.params.slug}`, () => req.params.slug) });
    });
    app.use("/api/test-groups", router);
    app.get("/api/boom", (_req, res) => void res.status(500).json({ error: "boom" }));
    registerUsageRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
    clearTables();
  });

  beforeEach(() => {
    resetUsageLogBufferForTest();
    clearTables();
  });

  it("records route pattern, params, status and cache outcome; the report aggregates them", async () => {
    await fetch(`${base}/api/test-groups/a/thing?unit=usd&account_id=4`);
    await fetch(`${base}/api/test-groups/a/thing?unit=usd`);
    await fetch(`${base}/api/test-groups/b/thing?unit=usd`);
    await fetch(`${base}/api/boom`);
    await fetch(`${base}/api/nowhere`);
    const beacon = await fetch(`${base}/api/usage/page-view`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/account/7", initial: true, outcome: "settled", settle_ms: 840, fetched_queries: 3 }),
    });
    expect(beacon.status).toBe(204);
    const bad = await fetch(`${base}/api/usage/page-view`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/x", initial: false, outcome: "left", settle_ms: 3, fetched_queries: 0 }),
    });
    expect(bad.status).toBe(400);

    expect(flushUsageLog()).toEqual({ endpoints: 3, page_views: 1 });

    const report = buildUsageReport(7);
    const thing = report.endpoints.find((e) => e.route === "/api/test-groups/:slug/thing");
    expect(thing).toMatchObject({ method: "GET", params: "unit=usd", count: 3, server_errors: 0 });
    // a: miss then hit; b: miss → one warm request in three.
    expect(thing!.cache_warm_share).toBeCloseTo(1 / 3);
    expect(thing!.cache_cold_share).toBeCloseTo(2 / 3);
    expect(thing!.avg_bytes).toBeGreaterThan(0);
    expect(report.endpoints.find((e) => e.route === "/api/boom")?.server_errors).toBe(1);
    expect(report.endpoints.find((e) => e.route === "(unmatched)")?.client_errors).toBe(1);
    // The beacon itself is not timed.
    expect(report.endpoints.some((e) => e.route.startsWith("/api/usage"))).toBe(false);
    expect(report.pages).toEqual([
      expect.objectContaining({ route: "/account/:id", views: 1, settle_p50_ms: 840, avg_fetched_queries: 3 }),
    ]);

    const trend = buildUsageEndpointTrend({ method: "GET", route: "/api/test-groups/:slug/thing", params: "unit=usd" }, 7);
    expect(trend.points).toHaveLength(7);
    expect(trend.points.at(-1)?.count).toBe(3);
    expect(trend.points[0]?.count).toBe(0);
  });

  it("records a page that found nothing under /404, keeping the paths that led there", async () => {
    const view = (path: string, notFound?: boolean) =>
      fetch(`${base}/api/usage/page-view`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path,
          initial: true,
          outcome: "settled",
          settle_ms: 100,
          fetched_queries: 0,
          ...(notFound === undefined ? {} : { not_found: notFound }),
        }),
      });
    expect((await view("/accounts/32", true)).status).toBe(204);
    await view("/accounts/32", true);
    await view("/nowhere", true);
    await view("/account/32", false);
    await view("/account/33");
    const bad = await fetch(`${base}/api/usage/page-view`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/x", initial: true, outcome: "left", settle_ms: null, fetched_queries: 0, not_found: "yes" }),
    });
    expect(bad.status).toBe(400);
    flushUsageLog();

    const pages = buildUsageReport(7).pages;
    expect(pages.map((p) => [p.route, p.views])).toEqual([
      ["/404", 3],
      ["/account/:id", 2],
    ]);
    expect(pages[0]!.not_found_paths?.map((p) => [p.path, p.views])).toEqual([
      ["/accounts/32", 2],
      ["/nowhere", 1],
    ]);
    expect(pages[1]!.not_found_paths).toBeNull();
  });

  it("adds a second flush of the same hour onto the stored row", async () => {
    await fetch(`${base}/api/boom`);
    flushUsageLog();
    await fetch(`${base}/api/boom`);
    flushUsageLog();
    const row = usageDb().prepare(`SELECT count, server_errors FROM usage_endpoint_hourly WHERE route = '/api/boom'`).get();
    expect(row).toEqual({ count: 2, server_errors: 2 });
  });
});

describe("a flush whose write fails", () => {
  const view = (path: string) =>
    recordUsagePageView({
      viewed_at: "2026-05-27T14:00:00.000Z",
      route: "/vitest-usage-fail",
      path,
      visitor: null,
      initial: true,
      outcome: "settled",
      settle_ms: 10,
      fetched_queries: 1,
    });
  const request = () =>
    recordUsageRequest({
      // Within the retention: the flush prunes older hours.
      at: new Date(),
      method: "GET",
      route: "/api/vitest-usage-fail",
      params: "",
      ms: 5,
      status: 200,
      bytes: null,
      cache: "none",
    });
  const refuseWrites = () =>
    usageDb()
      .prepare(
        `CREATE TEMP TRIGGER vitest_usage_refuse BEFORE INSERT ON usage_page_views
         BEGIN SELECT RAISE(ABORT, 'vitest usage write refused'); END`
      )
      .run();
  const allowWrites = () => usageDb().prepare(`DROP TRIGGER IF EXISTS temp.vitest_usage_refuse`).run();
  const views = () =>
    (usageDb().prepare(`SELECT path FROM usage_page_views WHERE route = '/vitest-usage-fail' ORDER BY id`).all() as { path: string }[]).map(
      (r) => r.path
    );

  beforeEach(() => {
    resetUsageLogBufferForTest();
    clearTables();
  });
  afterAll(() => {
    allowWrites();
    resetUsageLogBufferForTest();
    clearTables();
  });

  it("keeps its samples and writes them with the next flush", () => {
    view("/a");
    request();
    refuseWrites();
    expect(() => flushUsageLog()).toThrow("vitest usage write refused");
    allowWrites();
    expect(views()).toEqual([]);
    request();
    expect(flushUsageLog()).toEqual({ endpoints: 2, page_views: 1 });
    expect(views()).toEqual(["/a"]);
    expect(usageDb().prepare(`SELECT count FROM usage_endpoint_hourly WHERE route = '/api/vitest-usage-fail'`).get()).toEqual({ count: 2 });
  });

  it("holds at most one flush's worth: a second failure drops the older batch", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    view("/a");
    refuseWrites();
    expect(() => flushUsageLog()).toThrow();
    view("/b");
    expect(() => flushUsageLog()).toThrow();
    allowWrites();
    view("/c");
    flushUsageLog();
    expect(views()).toEqual(["/b", "/c"]);
  });
});
