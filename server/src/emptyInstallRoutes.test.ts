/**
 * Every GET route on a brand-new install, before its first import, with the parameters the client's pages send:
 * with nothing stored, with rates only, and with rates and one empty account. A new route is walked without being listed
 * (one that needs a parameter it has no value for here fails the walk). No answer is a 500, and a refusal says
 * what is missing by its `code` or is listed for its route.
 *
 * The server runs in its own process on an in-memory database (`test/emptyInstallServer.ts`), so the walk
 * depends on no other test's rows.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Install = { child: ChildProcess; base: string; routes: string[]; account: number | null };

async function bootEmptyInstall(args: readonly string[]): Promise<Install> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/test/emptyInstallServer.ts", ...args], {
    cwd: SERVER_DIR,
    // Its own environment: none of this run's, so a new machine's.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NW_TRACKER_TEST_DB: ":memory:", BACKGROUND_JOBS_ENABLED: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let errors = "";
  // A server that never says it is up is killed, so none outlives a test that timed out.
  const giveUp = setTimeout(() => child.kill(), 180_000);
  child.stderr!.on("data", (d) => (errors = (errors + String(d)).slice(-4000)));
  const ready = await new Promise<{ port: number; routes: string[]; account: number | null }>((resolve, reject) => {
    child.stdout!.on("data", (d) => {
      out += String(d);
      const line = /^\{"port".*\}$/m.exec(out);
      // json-ok: the line the script above prints
      if (line) resolve(JSON.parse(line[0]) as { port: number; routes: string[]; account: number | null });
    });
    child.on("exit", (code) => reject(new Error(`the empty-install server exited ${code}\n${out.slice(-4000)}\n${errors}`)));
  }).finally(() => clearTimeout(giveUp));
  return { child, base: `http://127.0.0.1:${ready.port}`, routes: ready.routes, account: ready.account };
}

/** A row id no table of a new install holds. */
const NO_ID = 999_999;

/** The queries the client sends a route; `[""]` (the default) is the bare path. A page asks in its unit too. */
const UNIT = ["", "unit=usd"];
const withUnit = (query: string) => [query, `${query}&unit=usd`];

/** Built per walk: `ids` is the account the walk asks for, `taxYears` the years the tax page offers. */
function queriesByRoute(ids: { account: number; taxYears: number[] }): Record<string, string[]> {
  const perYear = ids.taxYears.map((y) => `tax_year=${y}`);
  return {
    "/api/dashboard/nav-snapshot": UNIT,
    "/api/dashboard/page-bundle": UNIT,
    "/api/dashboard/nav-context": withUnit("root=net_worth"),
    "/api/daily-series": [...withUnit("portfolio_group=net_worth&days=30&perf_levels=1"), ...withUnit(`account_id=${ids.account}&days=30`)],
    "/api/dashboard/overview-daily": withUnit("days=30"),
    "/api/dashboard/hero-series": withUnit("days=30"),
    "/api/dashboard/valuation-timeseries": [...UNIT, "unit=uf", "portfolio_group=:slug", "portfolio_group=:slug&unit=usd"],
    "/api/accounts": ["", "portfolio_group=:slug", "portfolio_group=:slug&unit=usd"],
    "/api/accounts/:id/detail-bundle": ["", "unit=usd", "granularity=daily", "granularity=daily&unit=usd"],
    "/api/accounts/:id/flows": ["", "page=1&page_size=20"],
    "/api/accounts/:id/performance-monthly": UNIT,
    "/api/accounts/:id/depto-prepayments": ["benchmark=spy&unit=clp"],
    "/api/accounts/:id/loan-cuota-candidates": ["q="],
    "/api/groups/:slug/consolidated-tables": UNIT,
    "/api/groups/:slug/period-returns": UNIT,
    "/api/groups/:slug/consolidated-monthly": ["", "unit=usd", "period=year", "installment_mode=split", "installment_mode=total&unit=usd"],
    "/api/groups/:slug/flows": ["", "page=1&page_size=20"],
    "/api/groups/:slug/performance-monthly": UNIT,
    "/api/groups/:slug/export.xlsx": withUnit("sections=closings,aportes,pl,movements"),
    "/api/accounts/:id/export.xlsx": withUnit("sections=closings,aportes,pl,movements"),
    "/api/portfolio-groups/:slug/cc-ledger": UNIT,
    "/api/portfolio-groups/:slug/cc-lanes": UNIT,
    "/api/portfolio-groups/:slug/mortgage-ledger": UNIT,
    "/api/portfolio-groups/:slug/mortgage-glance": UNIT,
    "/api/portfolio-groups/:slug/real-estate-glance": UNIT,
    "/api/portfolio-groups/:slug/liabilities-glance": UNIT,
    "/api/portfolio-groups/:slug/mortgage-prepayments": ["benchmark=spy&unit=clp"],
    "/api/benchmark-comparison": [...withUnit("benchmark=spy&portfolio_group=net_worth"), `benchmark=spy&account_id=${ids.account}`],
    "/api/market-series": UNIT,
    "/api/rates/glance": UNIT,
    "/api/market-ticker": UNIT,
    "/api/watchlist": UNIT,
    "/api/watchlist/search": ["q=spy"],
    "/api/live-quotes/stamp": ["", "since=0"],
    "/api/calendar": withUnit("months=3"),
    "/api/flows/deposits": ["unit=clp", "unit=usd"],
    "/api/flows/deposits/reconciliation": ["unit=clp", "unit=usd"],
    "/api/flows/deposits/reconciliation/cash/search": [`withdrawal=${NO_ID}&unit=clp`],
    "/api/flows/pl": [...withUnit("days=30"), "unit=clp"],
    "/api/flows/overview": [...withUnit("installment_mode=split&days=30"), "unit=clp&installment_mode=total"],
    "/api/income": ["unit=clp", "unit=usd"],
    "/api/flows/expenses/lines": [...withUnit("list=uncategorized"), "unit=clp&list=deposit_matched"],
    "/api/flows/expenses/summary": ["unit=clp", "unit=usd"],
    "/api/flows/expenses/spent": ["unit=clp", "unit=usd"],
    "/api/flows/expenses/spent/lines": ["unit=clp&month=2026-01"],
    "/api/flows/expenses/line-pieces": [`source=cc&line_id=${NO_ID}`],
    "/api/flows/expenses/refund-candidates": [`unit=clp&account_id=${ids.account}&line_id=${NO_ID}`],
    "/api/flows/expenses/real-estate/candidates": [`expense_entry_id=${NO_ID}`],
    "/api/projections": UNIT,
    "/api/wealth-percentile": UNIT,
    "/api/tax-return": ["", ...perYear],
    "/api/tax-return/us": ["", ...ids.taxYears.map((y) => `tax_year=${y - 1}`)],
    "/api/tax-return/dj1929": perYear,
    "/api/tax-return/dj1929.csv": perYear,
    "/api/broker-catalogs/issuers": ["market=all&buyable=all"],
    "/api/conditions/findings/:id/review": ["option=a"],
    "/api/usage/report": ["days=7"],
    "/api/usage/endpoint-trend": ["method=GET&route=/api/health&params=&days=7"],
    "/api/messages": ["", "job=none"],
  };
}

/** Path parameters other than `:slug` and an account's `:id`: rows a new install has none of. */
const OTHER_PARAMS: Record<string, string> = {
  id: String(NO_ID),
  accountId: String(NO_ID),
  month: "2026-01",
  dir: "none",
  name: "none",
  job: String(NO_ID),
  file: "none",
  key: "none",
};

type Answer = { route: string; path: string; status: number; body: string };

async function walk(install: Install): Promise<Answer[]> {
  const account = install.account ?? NO_ID;
  const get = async (route: string, p: string): Promise<Answer> => {
    const res = await fetch(`${install.base}${p}`, { signal: AbortSignal.timeout(60_000) });
    return { route, path: p, status: res.status, body: (await res.text()).slice(0, 400) };
  };
  type Node = { slug: string; account_id: number | null; children?: Node[] };
  const nav = (await (await fetch(`${install.base}/api/meta/sidebar-nav`)).json()) as Record<string, unknown>;
  const slugs = new Set<string>();
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const node = value as Partial<Node>;
    // An account's own node is its page, not a group.
    if (typeof node.slug === "string" && Array.isArray(node.children) && node.account_id == null) slugs.add(node.slug);
    for (const child of Object.values(value)) visit(child);
  };
  visit(nav);
  expect(slugs.size).toBeGreaterThan(10);

  const years = (await (await fetch(`${install.base}/api/tax-return/years`)).json()) as { years: { tax_year: number }[] };
  const queries = queriesByRoute({ account, taxYears: years.years.map((y) => y.tax_year) });
  const answers: Answer[] = [];
  for (const route of install.routes) {
    for (const query of queries[route] ?? [""]) {
      const template = query === "" ? route : `${route}?${query}`;
      for (const slug of template.includes(":slug") ? [...slugs] : [""]) {
        const url = template.replace(/:(\w+)/g, (_match, name: string) => {
          if (name === "slug") return slug;
          if (name === "id" && route.startsWith("/api/accounts/")) return String(account);
          const value = OTHER_PARAMS[name];
          if (value === undefined) throw new Error(`no value for :${name} of ${route}`);
          return value;
        });
        answers.push(await get(route, url));
      }
    }
  }
  return answers;
}

/**
 * What may answer other than 200, by route. `missing` is a 409 whose `code` says what the install does not have;
 * any route may answer it. The rest is listed: a 400 or 404 is a row or a page kind that does not exist, and a
 * 502 or 503 is this server's cut network. Never a 500.
 */
const MISSING = new Set(["series_not_synced", "unit_without_rates", "no_data_yet"]);

const REFUSALS: Record<string, readonly number[]> = {
  "/api/accounts/:id/detail-bundle": [404],
  // A group with no account, or an account that does not exist, has nothing to export.
  "/api/accounts/:id/export.xlsx": [404],
  "/api/groups/:slug/export.xlsx": [404],
  "/api/accounts/:id/flows": [404],
  "/api/accounts/:id/performance-monthly": [404],
  "/api/accounts/:id/depto-prepayments": [400],
  "/api/accounts/:id/checking-statement": [400],
  "/api/accounts/:id/loan-cuota-links": [400],
  "/api/accounts/:id/loan-cuota-candidates": [400],
  "/api/accounts/:id/credit-card-config": [404],
  "/api/accounts/:id/savings-rows": [404],
  "/api/portfolio-groups/:slug/mortgage-glance": [404],
  "/api/portfolio-groups/:slug/real-estate-glance": [404],
  "/api/portfolio-groups/:slug/liabilities-glance": [404],
  "/api/portfolio-groups/:slug/mortgage-prepayments": [400],
  // A group with no account. The group pages do not ask for one.
  "/api/daily-series": [404],
  "/api/groceries/products/:id": [404],
  "/api/groceries/receipt-photos": [503],
  "/api/groceries/receipt-photos/:dir/thumbnail": [404],
  "/api/tax-return/us": [404],
  // The year in progress, or one with no row to file, has no file.
  "/api/tax-return/dj1929.csv": [409],
  "/api/watchlist/search": [502],
  "/api/flows/deposits/reconciliation/cash/search": [409],
  "/api/flows/expenses/line-pieces": [404],
  "/api/flows/expenses/refund-candidates": [404],
  "/api/import-sync/ingest-runs/:id/pipeline": [404],
  "/api/import-sync/documents/:accountId/:month/file": [404],
  "/api/import-sync/documents/:accountId/:month/sheet": [404],
  "/api/conditions/findings/:id/review": [404],
  "/api/conditions/findings/:id/review/files/:name": [404],
  "/api/conditions/triage/shadow/:job/:name/:file": [404],
};

/** What the one account, a peso cash one, is not: the routes of another kind of account refuse it. */
const OTHER_KINDS_ROUTES = new Set([
  "/api/accounts/:id/depto-prepayments",
  "/api/accounts/:id/loan-cuota-links",
  "/api/accounts/:id/loan-cuota-candidates",
  "/api/accounts/:id/credit-card-config",
  "/api/accounts/:id/savings-rows",
]);

function unexpected(a: Answer, account: number | null): boolean {
  if (a.status === 200) return false;
  if (a.status === 409) {
    // json-ok: the app's own error body
    const code = (JSON.parse(a.body) as { code?: string }).code;
    if (code !== undefined && MISSING.has(code)) return false;
  }
  // The install's own account is a row that exists: asked about it, only another kind's route refuses.
  if (account !== null && a.path.includes(`/accounts/${account}/`) && !OTHER_KINDS_ROUTES.has(a.route)) return true;
  return !(REFUSALS[a.route] ?? []).includes(a.status);
}

const STATES = {
  "with nothing stored": ["bare"],
  "with rates only": ["rates"],
  "with only last year's rates": ["recent"],
  "with one empty account": ["rates", "clp_cash"],
} as const;

describe("every GET route on a new install", () => {
  for (const [name, args] of Object.entries(STATES)) {
    // One server at a time, each gone before the next: they are whole servers.
    it(name, async () => {
      const install = await bootEmptyInstall(args);
      try {
        expect((await walk(install)).filter((a) => unexpected(a, install.account))).toEqual([]);
      } finally {
        install.child.kill();
      }
    }, 240_000);
  }
});
