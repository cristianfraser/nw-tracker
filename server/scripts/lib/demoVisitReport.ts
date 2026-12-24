import type { Database as BetterSqliteDb } from "better-sqlite3";
import { USAGE_HISTOGRAM_COLUMNS, histogramPercentile, sortedPercentile } from "../../src/usageHistogram.js";
import { DEMO_PERIODS, comparedPeriods, type DemoPeriod } from "./demoPeriods.js";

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
 * tables, whose hourly totals carry no visitor, and the page loads, which show them on their own rows.
 *
 * Speed and errors are given per named period (demoPeriods.ts), never over all time: an average that
 * mixes the loads before a release with those after it describes neither.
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

const ms = (value: number | null): number | null => (value == null ? null : Math.round(value));

/** `CASE` naming the period a stored UTC instant falls in; the caller leaves out what is before the first. */
function periodIndexSql(column: string, periods: readonly DemoPeriod[]): string {
  const whens = periods.map((p, i) => `WHEN ${column} >= '${p.start}' THEN ${i}`).reverse();
  return `CASE ${whens.join(" ")} END`;
}

/** First loads of a tab, per route, period and who: the pages opened in the latest period. */
function pageLoadRows(db: BetterSqliteDb, periods: readonly DemoPeriod[], since: string, currentStart: string): unknown[] {
  const views = db
    .prepare(
      `SELECT u.route, ${periodIndexSql("u.viewed_at", periods)} AS period, v.owner, u.settle_ms
       FROM usage_page_views u
       JOIN (SELECT visitor, MAX(owner) AS owner FROM demo_visits GROUP BY visitor) v ON v.visitor = u.visitor
       WHERE u.initial = 1 AND u.viewed_at >= @since
         AND u.route IN (SELECT route FROM usage_page_views WHERE initial = 1 AND outcome = 'settled' AND viewed_at >= @currentStart)
       ORDER BY u.route, period, v.owner`
    )
    .all({ since, currentStart }) as { route: string; period: number; owner: number; settle_ms: number | null }[];
  const groups = new Map<string, { route: string; period: number; owner: number; loads: number; settled: number[] }>();
  for (const { route, period, owner, settle_ms } of views) {
    const key = JSON.stringify([route, period, owner]);
    const group = groups.get(key) ?? { route, period, owner, loads: 0, settled: [] };
    group.loads += 1;
    if (settle_ms != null) group.settled.push(settle_ms);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ route, period, owner, loads, settled }) => {
    settled.sort((a, b) => a - b);
    return {
      route,
      period: periods[period]?.name,
      who: owner ? "owner" : "visitors",
      loads,
      timed: settled.length,
      median_ms: ms(sortedPercentile(settled, 0.5)),
      p90_ms: ms(sortedPercentile(settled, 0.9)),
      slowest_ms: ms(settled.at(-1) ?? null),
    };
  });
}

/** An endpoint asked for fewer times than this in the latest period says nothing about its speed. */
const MIN_ENDPOINT_REQUESTS = 5;

type EndpointSpeed = { requests: number; median_ms: number | null; p90_ms: number | null; max_ms: number | null };

function endpointSpeeds(db: BetterSqliteDb, from: string, until: string | null): Map<string, EndpointSpeed> {
  const rows = db
    .prepare(
      `SELECT method || ' ' || route AS endpoint, SUM(count) AS requests, MAX(max_ms) AS slowest,
              ${USAGE_HISTOGRAM_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(", ")}
       FROM usage_endpoint_hourly WHERE hour_start >= @from AND (@until IS NULL OR hour_start < @until)
       GROUP BY method, route`
    )
    .all({ from, until }) as ({ endpoint: string; requests: number; slowest: number } & Record<string, number>)[];
  return new Map(
    rows.map((row) => {
      const hist = USAGE_HISTOGRAM_COLUMNS.map((c) => Number(row[c]));
      return [
        row.endpoint,
        {
          requests: row.requests,
          median_ms: ms(histogramPercentile(hist, 0.5, row.slowest)),
          p90_ms: ms(histogramPercentile(hist, 0.9, row.slowest)),
          max_ms: ms(row.slowest),
        },
      ];
    })
  );
}

/** The latest period's slowest endpoints, each beside its own figures in the baseline period. */
function endpointRows(db: BetterSqliteDb, periods: readonly DemoPeriod[]): unknown[] {
  const { current, baseline } = comparedPeriods(periods);
  const baselineEnd = baseline && periods[periods.indexOf(baseline) + 1]?.start;
  const before = baseline && baselineEnd ? endpointSpeeds(db, baseline.start, baselineEnd) : new Map<string, EndpointSpeed>();
  return [...endpointSpeeds(db, current.start, null)]
    .filter(([, now]) => now.requests >= MIN_ENDPOINT_REQUESTS)
    .sort(([, a], [, b]) => (b.p90_ms ?? 0) - (a.p90_ms ?? 0))
    .slice(0, 25)
    .map(([endpoint, now]) => {
      const was = before.get(endpoint);
      return {
        endpoint,
        ...now,
        was_requests: was?.requests ?? 0,
        was_median_ms: was?.median_ms ?? null,
        was_p90_ms: was?.p90_ms ?? null,
        was_max_ms: was?.max_ms ?? null,
      };
    });
}

export function demoVisitTables(db: BetterSqliteDb, periods: readonly DemoPeriod[] = DEMO_PERIODS): DemoVisitTable[] {
  const { current, baseline } = comparedPeriods(periods);
  const since = periods[0]?.start ?? current.start;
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
      "Most-visited pages",
      `${VISITS_SQL}
       SELECT u.route, COUNT(*) AS views, COUNT(DISTINCT u.visitor) AS visitors
       FROM usage_page_views u JOIN visits v ON v.visitor = u.visitor
       GROUP BY u.route ORDER BY views DESC LIMIT 25`
    ),
    {
      title: "Periods compared below (demoPeriods.ts)",
      rows: periods.map(({ name, start }) => ({ period: name, from_utc: start })),
    },
    {
      title:
        "Page loads by period: a tab's first page, until its queries settled (untimed = left or hidden before that; visitors include unmarked browsers of the owner's)",
      rows: pageLoadRows(db, periods, since, current.start),
    },
    table(
      "Server errors by period, everyone's requests (receipt-photos: the demo has no ingest service, only crawlers ask)",
      `SELECT CASE period ${periods.map((p, i) => `WHEN ${i} THEN '${p.name.replaceAll("'", "''")}'`).join(" ")} END AS period,
              endpoint, SUM(server_errors) AS errors_5xx, SUM(count) AS requests,
              MAX(CASE WHEN server_errors > 0 THEN hour_start END) AS last_error_hour
       FROM (SELECT *, method || ' ' || route AS endpoint, ${periodIndexSql("hour_start", periods)} AS period
             FROM usage_endpoint_hourly WHERE hour_start >= '${since}') AS hours
       GROUP BY hours.period, endpoint HAVING errors_5xx > 0 ORDER BY hours.period DESC, last_error_hour DESC`
    ),
    {
      title: `Slowest endpoints in «${current.name}», everyone's requests, by p90 (was_ = «${baseline?.name ?? "no earlier period"}»)`,
      rows: endpointRows(db, periods),
    },
    table(
      "Owner's own visits (marked browsers)",
      `SELECT day, COUNT(*) AS visits, SUM(request_count) AS requests
       FROM demo_visits WHERE owner = 1 GROUP BY day ORDER BY day DESC LIMIT 30`
    ),
  ];
}
