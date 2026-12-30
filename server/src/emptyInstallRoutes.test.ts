/**
 * Every GET route on a brand-new install, with the parameters the client's pages send, from nothing stored to its
 * first rates, account and movements, and with movements and no rate. A new route is walked without being listed
 * (one that needs a parameter it has no value for here fails the walk). No answer is a 500, and a refusal says
 * what is missing by its `code` or is listed for its route.
 *
 * The server runs in its own process on an in-memory database (`test/emptyInstallServer.ts`), so the walk
 * depends on no other test's rows.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chileCalendarTodayYmd } from "./chileDate.js";
import type { InstallStep } from "./test/emptyInstallServer.js";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const WALK_TIMEOUT_MS = 240_000;

type Install = { base: string; routes: string[]; to: (step: InstallStep) => Promise<number | null>; stop: () => Promise<void> };

/** The server, up on an empty database; `to` moves it one step on and answers the install's account. */
async function bootEmptyInstall(): Promise<Install> {
  // A folder that does not exist: the personal files and the syncs' state of the checkout are not a new install's.
  const none = path.join(os.tmpdir(), `nw-empty-install-${process.pid}`);
  const child = spawn(process.execPath, ["--import", "tsx", "src/test/emptyInstallServer.ts"], {
    cwd: SERVER_DIR,
    // Its own environment: none of this run's nor of the checkout's `.env`, so a new machine's.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NW_TRACKER_TEST_DB: ":memory:",
      BACKGROUND_JOBS_ENABLED: "0",
      NW_TRACKER_ROOT_DOTENV: "0",
      NW_TRACKER_CC_CARDS: path.join(none, "cc-cards.json"),
      NW_TRACKER_SYNC_FILES_DIR: none,
      NW_CONDITION_TRIAGE_DIR: path.join(none, "condition-triage"),
    },
    // It ends when the channel closes, so none outlives this process however it ends.
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr!.on("data", (d) => (errors = (errors + String(d)).slice(-4000)));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const answer = <T>() =>
    new Promise<T>((resolve, reject) => {
      const onExit = (code: number | null) => reject(new Error(`the empty-install server exited ${code}\n${errors}`));
      child.once("exit", onExit);
      child.once("message", (message) => {
        child.off("exit", onExit);
        resolve(message as T);
      });
    });
  // A server that never says it is up is killed, and the boot fails with what it wrote.
  const giveUp = setTimeout(() => child.kill(), 170_000);
  const { port, routes } = await answer<{ port: number; routes: string[] }>().finally(() => clearTimeout(giveUp));
  return {
    base: `http://127.0.0.1:${port}`,
    routes,
    to: async (step) => {
      const answered = answer<{ account: number | null }>();
      child.send(step);
      return (await answered).account;
    },
    stop: async () => {
      child.kill();
      await exited;
    },
  };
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
    "/api/flows/expenses/refund-candidates": [`unit=clp&source=cc&account_id=${ids.account}&line_id=${NO_ID}`],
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

const refusedUnexpectedly = async (install: Install, account: number | null) => (await walk(install, account)).filter((a) => unexpected(a, account));

async function walk(install: Install, accountId: number | null): Promise<Answer[]> {
  const account = accountId ?? NO_ID;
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
  "/api/income/payslips/waiting": [503],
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

describe("every GET route on a new install", () => {
  let install: Install;
  beforeAll(async () => {
    install = await bootEmptyInstall();
  }, 180_000);
  afterAll(() => install?.stop());

  const taxReturn = async (taxYear: number) => {
    const res = await fetch(`${install.base}/api/tax-return?tax_year=${taxYear}`);
    return { status: res.status, body: (await res.json()) as { code?: string; error?: string; rows?: { code: number }[] } };
  };
  /** The año tributario of the year the server's documents are dated in. */
  const taxYear = Number(chileCalendarTodayYmd().slice(0, 4)) - 1;

  // The order an install goes through; each test takes the server on from the one before it.
  it("with nothing stored", async () => {
    expect(await refusedUnexpectedly(install, null)).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("with only last year's rates", async () => {
    expect(await refusedUnexpectedly(install, await install.to("recent_rates"))).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("with rates only", async () => {
    expect(await refusedUnexpectedly(install, await install.to("rates"))).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("a year with a boleta has its return without a ledger, and another year still has nothing", async () => {
    await install.to("fee_receipt");
    const stated = await taxReturn(taxYear);
    expect(stated.status, stated.body.error).toBe(200);
    expect(stated.body.rows!.map((r) => r.code)).toContain(547);
    expect((await taxReturn(taxYear + 1)).body).toMatchObject({ code: "no_data_yet", reason: "ledger" });
  });

  it("with one empty account", async () => {
    expect(await refusedUnexpectedly(install, await install.to("account"))).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("with its first movement", async () => {
    expect(await refusedUnexpectedly(install, await install.to("movement"))).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("a ledger whose year has no closing rate is an error, not an empty install", async () => {
    await install.to("no_closing_rate");
    const res = await taxReturn(taxYear);
    expect(res.status).toBe(500);
    expect(res.body.code).toBeUndefined();
    expect(res.body.error).toMatch(/dólar observado/);
  });

  it("with movements and only the dollar's rates, as the first import may find it", async () => {
    await install.to("dollar_account");
    expect(await refusedUnexpectedly(install, await install.to("only_dollar_rates"))).toEqual([]);
  }, WALK_TIMEOUT_MS);

  it("with movements before any rate", async () => {
    expect(await refusedUnexpectedly(install, await install.to("no_rates"))).toEqual([]);
  }, WALK_TIMEOUT_MS);
});

/** What each install's own account may answer besides: a card and a goal are no cash account, and the card's statement has no PDF on disk. */
const noCashLedger = (a: Answer) => a.status === 400 && a.route === "/api/accounts/:id/checking-statement";
const NOT_OF = {
  only_a_card: (a: Answer) => noCashLedger(a) || (a.route === "/api/import-sync/document-coverage" && a.body.includes("missing PDF for source_pdf")),
  only_a_bank_account: () => false,
  only_fintual: noCashLedger,
};

describe("every GET route on an install with one thing only", () => {
  it.each(["only_a_card", "only_a_bank_account", "only_fintual"] as const)("%s", async (step) => {
    const install = await bootEmptyInstall();
    try {
      await install.to("rates");
      const refused = await refusedUnexpectedly(install, await install.to(step));
      expect(refused.filter((a) => !NOT_OF[step](a))).toEqual([]);
    } finally {
      await install.stop();
    }
  }, WALK_TIMEOUT_MS + 180_000);
});
