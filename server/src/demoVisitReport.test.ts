import Database from "better-sqlite3";
import { expect, it } from "vitest";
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
    { route: "/", views: 2, visitors: 2, timed: 2, avg_load_ms: 1000, max_load_ms: 1100 },
    { route: "/dashboard", views: 1, visitors: 1, timed: 0, avg_load_ms: null, max_load_ms: null },
  ]);
  db.close();
});
