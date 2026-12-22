import type { Database as BetterSqliteDb } from "better-sqlite3";

/**
 * The tables of `npm run demo:visits` (print-demo-visits.ts), read from the demo's analytics file.
 *
 * A row of `demo_visits` is any browser-like client that made a request, and most are scripts:
 * scanners that read one page, and crawlers that fetch every API address found in the bundle. A page
 * view is sent by the running app, so a visitor with one had a browser that ran it («opened»), which
 * is what every table about visitors counts. It is not proof of a person (some automated browsers run
 * the app; one that also «clicked» likely is one), and a tab left open past midnight becomes a new visitor of the next day without a view.
 *
 * The owner's marked browsers are left out everywhere but in their own table and in the endpoint
 * tables, whose hourly totals carry no visitor.
 */

/** The demo's own addresses: as a referrer they are the app's own requests, not where one came from. */
const DEMO_HOSTS = ["nw-demo.crfrsr.io", "nw-tracker-demo.onrender.com"] as const;
const OWN_ORIGINS_SQL = DEMO_HOSTS.flatMap((h) => [`'https://${h}'`, `'http://${h}'`]).join(", ");

/** One row per visit that is not the owner's. The visitor id changes daily, so it names one day's visit. */
const VISITS_SQL = `
  WITH views AS (
    SELECT visitor, COUNT(*) AS views, COUNT(DISTINCT path) AS pages, GROUP_CONCAT(DISTINCT route) AS routes
    FROM usage_page_views WHERE visitor IS NOT NULL GROUP BY visitor
  ),
  clicks AS (SELECT visitor, COUNT(*) AS clicks FROM demo_interactions GROUP BY visitor),
  visits AS (
    SELECT v.day, v.visitor, v.country, v.user_agent, v.request_count, v.first_seen_at,
           COALESCE(v.src, '(none)') AS src,
           CASE WHEN v.referrer IS NULL OR v.referrer IN (${OWN_ORIGINS_SQL}) THEN '(direct)' ELSE v.referrer END AS referrer,
           CAST(ROUND((julianday(v.last_seen_at) - julianday(v.first_seen_at)) * 86400) AS INTEGER) AS seconds,
           p.visitor IS NOT NULL AS opened,
           COALESCE(p.pages, 0) AS pages, p.routes, COALESCE(c.clicks, 0) AS clicks
    FROM demo_visits v LEFT JOIN views p ON p.visitor = v.visitor LEFT JOIN clicks c ON c.visitor = v.visitor
    WHERE v.owner = 0
  )`;

export type DemoVisitTable = { title: string; rows: unknown[] };

export function demoVisitTables(db: BetterSqliteDb): DemoVisitTable[] {
  const table = (title: string, sql: string): DemoVisitTable => ({ title, rows: db.prepare(sql).all() });
  const arrivals = (column: "src" | "referrer") =>
    `${VISITS_SQL}
     SELECT ${column}, SUM(opened) AS opened, SUM(NOT opened) AS requests_only
     FROM visits GROUP BY ${column} ORDER BY opened DESC, requests_only DESC LIMIT 20`;
  return [
    table(
      "Visitors per day (opened = ran the app; explored = 2+ pages; clicked = used something; requests_only = no page view: crawlers, scanners, a tab left open overnight)",
      `${VISITS_SQL}
       SELECT day, SUM(opened) AS opened, SUM(pages >= 2) AS explored, SUM(clicks > 0) AS clicked, SUM(NOT opened) AS requests_only
       FROM visits GROUP BY day ORDER BY day DESC LIMIT 60`
    ),
    table(
      "Recent visitors who opened the app (seconds = first to last request)",
      `${VISITS_SQL}
       SELECT day, first_seen_at AS first_seen_utc, visitor, country, src, referrer, pages, clicks, seconds, routes,
              substr(REPLACE(REPLACE(user_agent, 'Mozilla/5.0 ', ''), 'AppleWebKit/537.36 (KHTML, like Gecko) ', ''), 1, 90) AS browser
       FROM visits WHERE opened ORDER BY first_seen_at DESC LIMIT 40`
    ),
    table(
      "What visitors used (section and control names are the code's: data-tile, data-track)",
      `${VISITS_SQL}
       SELECT i.route, i.section, i.control, COUNT(*) AS clicks, COUNT(DISTINCT i.visitor) AS visitors
       FROM demo_interactions i JOIN visits v ON v.visitor = i.visitor
       GROUP BY i.route, i.section, i.control ORDER BY visitors DESC, clicks DESC LIMIT 40`
    ),
    table(
      "Latest clicks, each visitor's in order",
      `${VISITS_SQL}, latest AS (SELECT * FROM demo_interactions WHERE visitor IN (SELECT visitor FROM visits) ORDER BY id DESC LIMIT 100)
       SELECT v.day, l.visitor, v.country, substr(l.received_at, 12, 8) AS utc, l.route, l.section, l.control
       FROM latest l JOIN visits v ON v.visitor = l.visitor
       ORDER BY v.first_seen_at DESC, l.visitor, l.id`
    ),
    table("Arrivals by src tag", arrivals("src")),
    table("Arrivals by referrer", arrivals("referrer")),
    table(
      "Depth: pages seen by the visitors who opened the app",
      `${VISITS_SQL}
       SELECT pages, COUNT(*) AS visitors, SUM(seconds >= 60) AS stayed_a_minute
       FROM visits WHERE opened GROUP BY pages ORDER BY pages`
    ),
    table(
      "Most-visited pages (load = until the page's queries settled)",
      `${VISITS_SQL}
       SELECT u.route, COUNT(*) AS views, COUNT(DISTINCT u.visitor) AS visitors,
              SUM(u.outcome = 'settled') AS timed,
              CAST(ROUND(AVG(u.settle_ms)) AS INTEGER) AS avg_load_ms,
              CAST(ROUND(MAX(u.settle_ms)) AS INTEGER) AS max_load_ms
       FROM usage_page_views u JOIN visits v ON v.visitor = u.visitor
       GROUP BY u.route ORDER BY views DESC LIMIT 25`
    ),
    table(
      "Server errors, last 30 days, everyone's requests (receipt-photos: the demo has no ingest service, only crawlers ask)",
      `SELECT method || ' ' || route AS endpoint, SUM(server_errors) AS errors_5xx, SUM(count) AS requests,
              MAX(CASE WHEN server_errors > 0 THEN hour_start END) AS last_error_hour
       FROM usage_endpoint_hourly
       WHERE hour_start >= strftime('%Y-%m-%dT%H:00:00.000Z', 'now', '-30 days')
       GROUP BY method, route HAVING errors_5xx > 0 ORDER BY last_error_hour DESC`
    ),
    table(
      "Slowest endpoints, last 30 days, everyone's requests (by mean)",
      `SELECT method || ' ' || route || CASE WHEN params = '' THEN '' ELSE '?' || params END AS endpoint,
              SUM(count) AS requests,
              CAST(ROUND(SUM(total_ms) / SUM(count)) AS INTEGER) AS avg_ms,
              CAST(ROUND(MAX(max_ms)) AS INTEGER) AS max_ms
       FROM usage_endpoint_hourly
       WHERE hour_start >= strftime('%Y-%m-%dT%H:00:00.000Z', 'now', '-30 days')
       GROUP BY method, route, params ORDER BY avg_ms DESC LIMIT 25`
    ),
    table(
      "Owner's own visits (marked browsers)",
      `SELECT day, COUNT(*) AS visits, SUM(request_count) AS requests
       FROM demo_visits WHERE owner = 1 GROUP BY day ORDER BY day DESC LIMIT 30`
    ),
  ];
}
