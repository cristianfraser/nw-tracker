import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { comparedPeriods } from "../scripts/lib/demoPeriods.js";
import { demoVisitTables } from "../scripts/lib/demoVisitReport.js";
import { prepareDemoUsageDb } from "./usageDb.js";

it("counts who opened the app apart from request-only visits, and leaves the owner out", () => {
  const db = new Database(":memory:");
  prepareDemoUsageDb(db);
  db.exec(`
    CREATE TABLE demo_visits (day TEXT, visitor TEXT, src TEXT, referrer TEXT, country TEXT, user_agent TEXT,
      first_seen_at TEXT, last_seen_at TEXT, request_count INTEGER, owner INTEGER);
    INSERT INTO demo_visits VALUES
      ('2026-01-05', 'reader',  'homepage', 'https://example.com', 'CL', 'ua', '2026-01-05 12:00:00', '2026-01-05 12:01:30', 40, 0),
      ('2026-01-05', 'glance',  NULL, 'https://nw-demo.crfrsr.io', 'US', 'ua', '2026-01-05 13:00:00', '2026-01-05 13:00:10', 14, 0),
      ('2026-01-05', 'crawler', 'homepage', NULL, 'SG', 'ua', '2026-01-05 14:00:00', '2026-01-05 14:00:20', 71, 0),
      ('2026-01-05', 'me',      NULL, NULL, 'CL', 'ua', '2026-01-05 15:00:00', '2026-01-05 15:10:00', 90, 1);
    INSERT INTO usage_page_views (viewed_at, route, path, visitor, initial, outcome, settle_ms, fetched_queries) VALUES
      ('2026-01-05T12:00:01.000Z', '/', '/', 'reader', 1, 'settled', 900, 3),
      ('2026-01-05T12:01:00.000Z', '/dashboard', '/dashboard', 'reader', 0, 'left', NULL, 3),
      ('2026-01-05T13:00:01.000Z', '/', '/', 'glance', 1, 'settled', 1100, 3),
      ('2026-01-05T15:00:01.000Z', '/', '/', 'me', 1, 'settled', 9000, 3);
    CREATE TABLE demo_interactions (id INTEGER PRIMARY KEY, received_at TEXT, visitor TEXT, route TEXT, section TEXT, control TEXT);
    INSERT INTO demo_interactions (received_at, visitor, route, section, control) VALUES
      ('2026-01-05T12:00:40.000Z', 'reader', '/', 'about', 'link:/dashboard'),
      ('2026-01-05T12:01:10.000Z', 'reader', '/dashboard', 'net-worth-chart', 'range:1y'),
      ('2026-01-05T15:00:10.000Z', 'me', '/', 'about', 'link:/dashboard');
  `);
  const tables = demoVisitTables(db);
  const rows = (prefix: string) => tables.find((t) => t.title.startsWith(prefix))?.rows;

  expect(rows("Visitors per day")).toEqual([{ day: "2026-01-05", opened: 2, explored: 1, clicked: 1, requests_only: 1 }]);
  expect(rows("What visitors used")).toEqual([
    { route: "/", section: "about", control: "link:/dashboard", clicks: 1, visitors: 1 },
    { route: "/dashboard", section: "net-worth-chart", control: "range:1y", clicks: 1, visitors: 1 },
  ]);
  expect(rows("Latest clicks")).toMatchObject([
    { visitor: "reader", utc: "12:00:40", control: "link:/dashboard" },
    { visitor: "reader", utc: "12:01:10", control: "range:1y" },
  ]);
  expect(rows("Arrivals by src")).toEqual([
    { src: "homepage", opened: 1, requests_only: 1 },
    { src: "(none)", opened: 1, requests_only: 0 },
  ]);
  expect(rows("Arrivals by referrer")).toEqual([
    { referrer: "(direct)", opened: 1, requests_only: 1 },
    { referrer: "https://example.com", opened: 1, requests_only: 0 },
  ]);
  expect(rows("Depth")).toEqual([
    { pages: 1, visitors: 1, stayed_a_minute: 0 },
    { pages: 2, visitors: 1, stayed_a_minute: 1 },
  ]);
  expect(rows("Most-visited pages")).toEqual([
    { route: "/", views: 2, visitors: 2 },
    { route: "/dashboard", views: 1, visitors: 1 },
  ]);
  db.close();
});

it("gives speed and errors per period, and compares the latest with the last that is no rollout", () => {
  const db = new Database(":memory:");
  prepareDemoUsageDb(db);
  db.exec(`
    CREATE TABLE demo_visits (day TEXT, visitor TEXT, src TEXT, referrer TEXT, country TEXT, user_agent TEXT,
      first_seen_at TEXT, last_seen_at TEXT, request_count INTEGER, owner INTEGER);
    CREATE TABLE demo_interactions (id INTEGER PRIMARY KEY, received_at TEXT, visitor TEXT, route TEXT, section TEXT, control TEXT);
    INSERT INTO demo_visits (day, visitor, first_seen_at, last_seen_at, request_count, owner) VALUES
      ('2026-01-05', 'guest', '2026-01-05 12:00:00', '2026-01-05 12:01:30', 1, 0),
      ('2026-01-05', 'me', '2026-01-05 12:00:00', '2026-01-05 12:01:30', 1, 1);
  `);
  const view = db.prepare(
    `INSERT INTO usage_page_views (viewed_at, route, path, visitor, initial, outcome, settle_ms, fetched_queries)
     VALUES (?, '/', '/', ?, ?, ?, ?, 1)`
  );
  view.run("2026-01-01T10:00:00.000Z", "guest", 1, "settled", 99_000);
  view.run("2026-01-05T09:59:59.000Z", "guest", 1, "settled", 8000);
  view.run("2026-01-05T10:00:00.000Z", "guest", 1, "settled", 70_000);
  view.run("2026-01-05T12:00:00.000Z", "guest", 1, "settled", 1000);
  view.run("2026-01-05T12:01:00.000Z", "guest", 1, "settled", 3000);
  view.run("2026-01-05T12:02:00.000Z", "guest", 1, "hidden", null);
  view.run("2026-01-05T12:03:00.000Z", "guest", 0, "settled", 1);
  view.run("2026-01-05T12:04:00.000Z", "me", 1, "settled", 500);

  // Every request of an hour in the (1000, 2500] bucket or the (5000, 10000] one.
  const hour = (start: string, count: number, bucket: "h09" | "h11", maxMs: number, errors: number) => {
    const columns = Array.from({ length: 15 }, (_, i) => `h${String(i).padStart(2, "0")}`);
    db.prepare(
      `INSERT INTO usage_endpoint_hourly VALUES (?, 'GET', '/api/home', '', ?, 0, ?, 0, ?, 0, 0, 0, 0, 0,
        ${columns.map((c) => (c === bucket ? count : 0)).join(", ")})`
    ).run(start, count, maxMs, errors);
  };
  hour("2026-01-05T09:00:00.000Z", 10, "h11", 9000, 2);
  hour("2026-01-05T10:00:00.000Z", 10, "h11", 9900, 0);
  hour("2026-01-05T12:00:00.000Z", 10, "h09", 2400, 1);

  const periods = [
    { name: "before", start: "2026-01-05T00:00:00.000Z" },
    { name: "rolling out", start: "2026-01-05T10:00:00.000Z", rollout: true as const },
    { name: "after", start: "2026-01-05T12:00:00.000Z" },
  ];
  const tables = demoVisitTables(db, periods);
  const rows = (prefix: string) => tables.find((t) => t.title.startsWith(prefix))?.rows;

  const load = { route: "/", who: "visitors" };
  expect(rows("Page loads by period")).toEqual([
    { ...load, period: "before", loads: 1, timed: 1, median_ms: 8000, p90_ms: 8000, slowest_ms: 8000 },
    { ...load, period: "rolling out", loads: 1, timed: 1, median_ms: 70_000, p90_ms: 70_000, slowest_ms: 70_000 },
    { ...load, period: "after", loads: 3, timed: 2, median_ms: 1000, p90_ms: 3000, slowest_ms: 3000 },
    { ...load, who: "owner", period: "after", loads: 1, timed: 1, median_ms: 500, p90_ms: 500, slowest_ms: 500 },
  ]);
  expect(rows("Server errors by period")).toEqual([
    { period: "after", endpoint: "GET /api/home", errors_5xx: 1, requests: 10, last_error_hour: "2026-01-05T12:00:00.000Z" },
    { period: "before", endpoint: "GET /api/home", errors_5xx: 2, requests: 10, last_error_hour: "2026-01-05T09:00:00.000Z" },
  ]);
  expect(rows("Slowest endpoints in «after»")).toEqual([
    {
      endpoint: "GET /api/home",
      requests: 10, median_ms: 1750, p90_ms: 2350, max_ms: 2400,
      was_requests: 10, was_median_ms: 7500, was_p90_ms: 9000, was_max_ms: 9000,
    },
  ]);
  db.close();
});

it("refuses a period that does not start on an hour, or out of order", () => {
  const hour = (name: string, start: string) => ({ name, start });
  expect(() => comparedPeriods([hour("a", "2026-01-05T10:30:00.000Z")])).toThrow("not a UTC hour");
  expect(() => comparedPeriods([hour("a", "2026-01-05T10:00:00.000Z"), hour("b", "2026-01-05T09:00:00.000Z")])).toThrow("does not start after");
});
