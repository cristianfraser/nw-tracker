import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import { describe, expect, it } from "vitest";
import { parseServerConfig } from "./config.js";
import {
  apiCorsMiddleware,
  caseSensitiveRouter,
  crossSiteWriteGuardMiddleware,
  demoReadOnlyMiddleware,
  frameGuardMiddleware,
  hostAllowlistMiddleware,
  useCaseSensitiveRouting,
} from "./httpSecurity.js";
import { USAGE_PAGE_VIEW_PATH } from "./usagePagePath.js";

/** Runs one middleware on an Express-shaped double: method, path, headers and status().json(). */
function runGuard(guard: RequestHandler, method: string, path: string, headers: Record<string, string>) {
  let nexted = false;
  let statusCode: number | null = null;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return { json: (payload: unknown) => void (body = payload) };
    },
  };
  guard({ method, path, headers } as any, res as any, () => void (nexted = true));
  return { nexted, statusCode, body };
}

describe("hostAllowlistMiddleware", () => {
  const personal = parseServerConfig({
    CORS_ALLOWED_ORIGINS: "http://dev-box.test:5173",
    ALLOWED_HOSTS: "Tracker.Example.org, 10.0.0.5",
  });
  const get = (host: string | undefined) =>
    runGuard(hostAllowlistMiddleware(personal), "GET", "/api/dashboard/page-bundle", host == null ? {} : { host });

  it("lets loopback in on any port (the deploy agent and the ingest service call 127.0.0.1)", () => {
    for (const host of ["127.0.0.1:3001", "localhost:3299", "localhost", "[::1]:3001", "LOCALHOST."]) {
      expect(get(host).nexted, host).toBe(true);
    }
  });

  it("lets in the CORS origins' hosts and ALLOWED_HOSTS, port ignored, case folded", () => {
    expect(get("dev-box.test:3001").nexted).toBe(true);
    expect(get("tracker.example.org").nexted).toBe(true);
    expect(get("TRACKER.example.org:443").nexted).toBe(true);
    expect(get("10.0.0.5:3001").nexted).toBe(true);
  });

  it("refuses any other Host, and a request with none", () => {
    for (const host of ["rebound.attacker.test:3001", "127.0.0.2:3001", "tracker.example.org.attacker.test", undefined]) {
      const r = get(host);
      expect(r.nexted, String(host)).toBe(false);
      expect(r.statusCode).toBe(421);
      expect(r.body).toEqual({ error: "host_not_allowed" });
    }
  });

  it("is off in the demo, which serves public data on its platform hostname", () => {
    const demo = parseServerConfig({ DEMO_MODE: "1" });
    expect(runGuard(hostAllowlistMiddleware(demo), "GET", "/api/health", { host: "demo.platform.test" }).nexted).toBe(true);
  });

  it("refuses to boot on an ALLOWED_HOSTS entry that is a URL", () => {
    expect(() => parseServerConfig({ ALLOWED_HOSTS: "https://tracker.example.org" })).toThrow(/ALLOWED_HOSTS/);
  });
});

describe("crossSiteWriteGuardMiddleware", () => {
  const personal = parseServerConfig({ ALLOWED_HOSTS: "tracker.example.org" });
  const write = (headers: Record<string, string>, path = "/api/import-sync/jobs/7/cancel", method = "POST") =>
    runGuard(crossSiteWriteGuardMiddleware(personal), method, path, { host: "127.0.0.1:3001", ...headers });

  it("refuses a write from another site's page", () => {
    for (const headers of <Record<string, string>[]>[
      { origin: "https://attacker.test", "sec-fetch-site": "cross-site" },
      { origin: "https://attacker.test" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { origin: "http://localhost:8080", "sec-fetch-site": "same-site" },
    ]) {
      const r = write(headers);
      expect(r.nexted, JSON.stringify(headers)).toBe(false);
      expect(r.statusCode).toBe(403);
      expect(r.body).toEqual({ error: "cross_site_write" });
    }
    expect(write({ origin: "https://attacker.test" }, "/api/ingest/batches").statusCode).toBe(403);
    expect(write({ origin: "https://attacker.test" }, "/api/movements/3", "DELETE").statusCode).toBe(403);
  });

  it("passes requests with no Origin: curl, the ingest service, the deploy agent", () => {
    expect(write({}).nexted).toBe(true);
    expect(write({ "sec-fetch-mode": "cors" }, "/api/jobs/claim").nexted).toBe(true);
  });

  it("passes the app's own pages", () => {
    // Served by the server itself (same Host), through the Vite proxy (Host rewritten, the browser
    // says same-origin), a CORS-allowed dev origin, and the public name behind a proxy.
    expect(write({ origin: "http://127.0.0.1:3001", "sec-fetch-site": "same-origin" }).nexted).toBe(true);
    expect(write({ origin: "http://127.0.0.1:3001" }).nexted).toBe(true);
    expect(write({ origin: "http://localhost:5199", "sec-fetch-site": "same-origin" }).nexted).toBe(true);
    expect(write({ origin: "http://localhost:5173", "sec-fetch-site": "same-site" }).nexted).toBe(true);
    expect(write({ origin: "https://tracker.example.org" }).nexted).toBe(true);
    // The page-view beacon is a same-origin sendBeacon POST.
    expect(write({ origin: "http://127.0.0.1:3001", "sec-fetch-site": "same-origin" }, USAGE_PAGE_VIEW_PATH).nexted).toBe(true);
  });

  it("leaves reads and non-api paths alone", () => {
    const guard = crossSiteWriteGuardMiddleware(personal);
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(runGuard(guard, method, "/api/dashboard/page-bundle", { origin: "https://attacker.test" }).nexted).toBe(true);
    }
    expect(runGuard(guard, "POST", "/apifoo", { origin: "https://attacker.test" }).nexted).toBe(true);
  });

  it("is off in the demo (its counted edits and beacon come from its own pages anyway)", () => {
    const demo = parseServerConfig({ DEMO_MODE: "1" });
    const guard = crossSiteWriteGuardMiddleware(demo);
    expect(runGuard(guard, "PATCH", "/api/flows/expenses/lines/12/category", { origin: "https://elsewhere.test" }).nexted).toBe(true);
  });
});

describe("demoReadOnlyMiddleware", () => {
  /** Minimal Express-shaped doubles: the guard only touches method/path and status().json(). */
  function run(method: string, path: string) {
    const guard = demoReadOnlyMiddleware();
    let nexted = false;
    let statusCode: number | null = null;
    let body: unknown = null;
    const res = {
      status(code: number) {
        statusCode = code;
        return { json: (payload: unknown) => void (body = payload) };
      },
    };
    guard({ method, path } as any, res as any, () => void (nexted = true));
    return { nexted, statusCode, body };
  }

  it("passes reads through", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(run(method, "/api/dashboard/page-bundle").nexted).toBe(true);
    }
  });

  it("rejects /api mutations with the demo_read_only sentinel", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const r = run(method, "/api/movements");
      expect(r.nexted).toBe(false);
      expect(r.statusCode).toBe(403);
      expect(r.body).toEqual({ error: "demo_read_only" });
    }
  });

  it("lets the allowlisted demo edits through (counted by the quota middleware)", () => {
    expect(run("PATCH", "/api/flows/expenses/lines/12/category").nexted).toBe(true);
    expect(run("POST", "/api/flows/expenses/manual").nexted).toBe(true);
    expect(run("PATCH", "/api/flows/expenses/purchase-notes").statusCode).toBe(403);
  });

  it("exempts the analytics beacon and non-api paths", () => {
    expect(run("POST", USAGE_PAGE_VIEW_PATH).nexted).toBe(true);
    expect(run("POST", "/login").nexted).toBe(true);
    expect(run("POST", "/apifoo").nexted).toBe(true);
  });
});

describe("case-sensitive routing behind the guards (real Express)", () => {
  /** An app as index.ts builds it: the setting first, the guards, an /api route and a cased router mount. */
  async function withApp(demo: boolean, fn: (base: string) => Promise<void>) {
    const config = parseServerConfig(demo ? { DEMO_MODE: "1" } : {});
    const app = express();
    useCaseSensitiveRouting(app);
    app.use(frameGuardMiddleware());
    app.use(crossSiteWriteGuardMiddleware(config));
    if (demo) app.use(demoReadOnlyMiddleware());
    app.post("/api/x", (_req, res) => void res.json({ wrote: true }));
    const router = caseSensitiveRouter();
    router.post("/claim", (_req, res) => void res.json({ claimed: true }));
    app.use("/api/jobs", router);
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  const evil = { origin: "https://evil.example" };

  it("a cased /API path matches no route, so no guard can be stepped around", async () => {
    await withApp(false, async (base) => {
      expect((await fetch(`${base}/API/x`, { method: "POST", headers: evil })).status).toBe(404);
      expect((await fetch(`${base}/Api/x`, { method: "POST", headers: evil })).status).toBe(404);
      expect((await fetch(`${base}/api/x`, { method: "POST", headers: evil })).status).toBe(403);
      expect((await fetch(`${base}/API/jobs/claim`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/api/jobs/CLAIM`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/api/jobs/claim`, { method: "POST" })).status).toBe(200);
    });
  });

  it("the demo's read-only guard cannot be stepped around by case", async () => {
    await withApp(true, async (base) => {
      expect((await fetch(`${base}/API/x`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/api/x`, { method: "POST" })).status).toBe(403);
    });
  });
});

describe("apiCorsMiddleware", () => {
  const allowed = "http://localhost:5173";
  const corsHeaderNames = (r: Response) => [...r.headers.keys()].filter((k) => k.startsWith("access-control-"));

  /** The middleware as index.ts mounts it, before an API route and stand-ins for the static client. */
  async function withApp(fn: (base: string) => Promise<void>) {
    const app = express();
    useCaseSensitiveRouting(app);
    app.use(apiCorsMiddleware(["X-Exposed"], parseServerConfig({})));
    app.get("/api/x", (_req, res) => void res.json({}));
    app.get("/assets/font.woff2", (_req, res) => void res.send("font"));
    app.use((_req, res) => void res.send("index.html"));
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("keeps CORS headers and Vary: Origin off the static client, whatever the Origin", async () => {
    await withApp(async (base) => {
      // `/API/x` is no API route (case-sensitive): it gets the fallback, as a page path does.
      for (const path of ["/assets/font.woff2", "/", "/dashboard", "/apifoo", "/API/x"]) {
        for (const headers of <Record<string, string>[]>[{}, { origin: allowed }]) {
          const r = await fetch(`${base}${path}`, { headers });
          expect(r.status, path).toBe(200);
          expect(r.headers.get("vary"), path).toBeNull();
          expect(corsHeaderNames(r), path).toEqual([]);
        }
      }
    });
  });

  it("answers the API for an allowed origin, preflight included, and allows no other", async () => {
    await withApp(async (base) => {
      const ok = await fetch(`${base}/api/x`, { headers: { origin: allowed } });
      expect(ok.headers.get("access-control-allow-origin")).toBe(allowed);
      expect(ok.headers.get("access-control-expose-headers")).toBe("X-Exposed");
      expect(ok.headers.get("vary")).toBe("Origin");

      const preflight = await fetch(`${base}/api/x`, {
        method: "OPTIONS",
        headers: { origin: allowed, "access-control-request-method": "PATCH" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(allowed);
      expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");

      const other = await fetch(`${base}/api/x`, { headers: { origin: "https://evil.example" } });
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
      expect(other.headers.get("vary")).toBe("Origin");
    });
  });
});

describe("frameGuardMiddleware", () => {
  it("forbids other sites to frame any response, refusals included", async () => {
    const app = express();
    app.use(frameGuardMiddleware());
    app.use(crossSiteWriteGuardMiddleware(parseServerConfig({})));
    app.get("/", (_req, res) => void res.send("ok"));
    app.post("/api/x", (_req, res) => void res.json({}));
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const r of [
        await fetch(`${base}/`),
        await fetch(`${base}/api/x`, { method: "POST", headers: { origin: "https://evil.example" } }),
      ]) {
        expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
        expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
