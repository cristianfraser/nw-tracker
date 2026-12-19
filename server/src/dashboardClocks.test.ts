import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { daysBetweenIso } from "nw-tracker-contracts";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { creditCardUpcomingDueBySlug } from "./ccUpcomingDue.js";
import { buildDashboardCcUpcomingPayments } from "./dashboardCcUpcomingPayments.js";
import { CREDIT_CARD_GROUP_SLUG } from "./navTreeModel.js";
import { dashboardClockSession, listDashboardClocks, listMarketOptions } from "./dashboardClocks.js";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import { buildHeroSeries } from "./heroSeries.js";
import { listMarketIds, marketLocalInstant, marketSessionTimes, requireMarket } from "./marketSession.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["dashboard_clocks"]);

let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  registerDashboardRoutes(app);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  restoreTables();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

// A Tuesday, a normal NYSE session (the holiday calendar covers it).
const TUESDAY = "2026-12-22";
// Christmas Day 2026 (Friday): NYSE closed; the next session is Monday 12-28.
const HOLIDAY = "2026-12-25";

describe("dashboardClockSession", () => {
  it("is open during the NYSE session and names the close (the grace is after it)", () => {
    const at = marketLocalInstant("nyse", TUESDAY, 11 * 60);
    const s = dashboardClockSession("nyse", at);
    expect(s.state).toBe("open");
    expect(s.next_edge).toBe("close");
    expect(s.closes_local).toBe("16:00");
    expect(s.next_edge_at).toBe(marketLocalInstant("nyse", TUESDAY, 16 * 60 + requireMarket("nyse").close_grace_minutes).toISOString());
  });

  it("stays open through the close grace and closes at close + grace", () => {
    const grace = requireMarket("nyse").close_grace_minutes;
    expect(grace).toBeGreaterThan(0);
    expect(dashboardClockSession("nyse", marketLocalInstant("nyse", TUESDAY, 16 * 60 + grace - 1)).state).toBe("open");
    const after = dashboardClockSession("nyse", marketLocalInstant("nyse", TUESDAY, 16 * 60 + grace));
    expect(after.state).toBe("closed");
    expect(after.next_edge).toBe("open");
    expect(after.opens_local).toBe("09:30");
  });

  it("is closed before the open, with the open as its next edge", () => {
    const s = dashboardClockSession("nyse", marketLocalInstant("nyse", TUESDAY, 8 * 60));
    expect(s.state).toBe("closed");
    expect(s.next_edge_at).toBe(marketLocalInstant("nyse", TUESDAY, 9 * 60 + 30).toISOString());
  });

  it("is closed on a holiday and its next open skips to the next session", () => {
    const s = dashboardClockSession("nyse", marketLocalInstant("nyse", HOLIDAY, 11 * 60));
    expect(s.state).toBe("closed");
    expect(s.next_edge).toBe("open");
    expect(s.next_edge_at).toBe(marketLocalInstant("nyse", "2026-12-28", 9 * 60 + 30).toISOString());
  });

  it("is open all the time for a 24/7 market, with no edge", () => {
    expect(dashboardClockSession("crypto24", new Date("2026-12-25T03:00:00Z"))).toEqual({ state: "open", next_edge_at: null, next_edge: null });
  });

  it("reports «unknown» for a market whose sessions are not on file for the day, instead of throwing", () => {
    const seoul = requireMarket("seoul");
    expect(seoul.past_coverage).toBe("throw");
    const past = new Date(`${seoul.covered_through}T00:00:00Z`);
    past.setUTCDate(past.getUTCDate() + 40);
    expect(dashboardClockSession("seoul", past)).toEqual({ state: "unknown", next_edge_at: null, next_edge: null });
  });

  it("reads a covered Seoul session from its stored times", () => {
    const seoul = requireMarket("seoul");
    const day = new Date(`${seoul.covered_from}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + 30);
    // Walk to a weekday the stored sessions hold.
    let ymd = day.toISOString().slice(0, 10);
    let s = dashboardClockSession("seoul", marketLocalInstant("seoul", ymd, 10 * 60));
    for (let i = 0; i < 7 && s.state !== "open"; i++) {
      day.setUTCDate(day.getUTCDate() + 1);
      ymd = day.toISOString().slice(0, 10);
      s = dashboardClockSession("seoul", marketLocalInstant("seoul", ymd, 10 * 60));
    }
    expect(s.state).toBe("open");
    const times = marketSessionTimes("seoul", ymd)!;
    expect(s.closes_local).toBe(`${String(Math.floor(times.close / 60)).padStart(2, "0")}:${String(times.close % 60).padStart(2, "0")}`);
  });
});

describe("clocks routes", () => {
  it("serves the seeded clocks in order, each market's session attached", async () => {
    const body = (await (await fetch(`${base}/api/dashboard/clocks`)).json()) as ReturnType<typeof listDashboardClocks>;
    const names = body.clocks.map((c) => c.label);
    expect(names.slice(0, 2)).toEqual(["Santiago", "New York"]);
    const santiago = body.clocks[0]!;
    expect(santiago).toMatchObject({ time_zone: "America/Santiago", market_id: "santiago", shown: true });
    expect(santiago.session?.state).toMatch(/open|closed/);
  });

  it("replaces the list: reorder, add (no market), hide, remove", async () => {
    const before = listDashboardClocks().clocks;
    const [first, second] = before;
    const put = await fetch(`${base}/api/dashboard/clocks`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clocks: [
          { id: second!.id, label: "NYC", time_zone: second!.time_zone, market_id: second!.market_id, shown: false },
          { label: "UTC", time_zone: "UTC", market_id: null, shown: true },
          { id: first!.id, label: first!.label, time_zone: first!.time_zone, market_id: first!.market_id, shown: true },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const after = ((await put.json()) as ReturnType<typeof listDashboardClocks>).clocks;
    expect(after.map((c) => c.label)).toEqual(["NYC", "UTC", first!.label]);
    expect(after.map((c) => c.position)).toEqual([0, 1, 2]);
    expect(after[0]).toMatchObject({ id: second!.id, shown: false });
    expect(after[1]).toMatchObject({ market_id: null, market_label: null, session: null });
    expect(listDashboardClocks().clocks.length).toBe(3);
  });

  it("refuses a bad time zone, an unknown market, an unknown or repeated id, and a malformed body", async () => {
    const put = (clocks: unknown) =>
      fetch(`${base}/api/dashboard/clocks`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ clocks }) });
    const ok = { label: "X", time_zone: "UTC", market_id: null, shown: true };
    const bad = await put([{ ...ok, time_zone: "Not/AZone" }]);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("time zone");
    expect((await put([{ ...ok, market_id: "nowhere" }])).status).toBe(400);
    expect((await put([{ ...ok, id: 999999 }])).status).toBe(400);
    const existing = listDashboardClocks().clocks[0]!.id;
    expect((await put([{ ...ok, id: existing }, { ...ok, id: existing }])).status).toBe(400);
    expect((await put([{ ...ok, label: "  " }])).status).toBe(400);
    expect((await put(Array.from({ length: 13 }, () => ok))).status).toBe(400);
    expect((await fetch(`${base}/api/dashboard/clocks`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  });

  it("lists the markets a clock may follow, each with an exchange name", async () => {
    const body = (await (await fetch(`${base}/api/markets`)).json()) as { markets: ReturnType<typeof listMarketOptions> };
    expect(body.markets.map((m) => m.id)).toEqual(listMarketIds());
    expect(body.markets.find((m) => m.id === "seoul")).toMatchObject({ time_zone: "Asia/Seoul" });
  });
});

describe("hero series", () => {
  it("is the net-worth line of the overview-daily payload it reads, default 30 days", async () => {
    const hero = (await (await fetch(`${base}/api/dashboard/hero-series?unit=clp`)).json()) as ReturnType<typeof buildHeroSeries>;
    const overview = getDashboardOverviewDaily("clp", 30);
    expect(hero.days).toBe(30);
    expect(hero.points).toEqual(
      overview.points.filter((p) => p.net_worth != null).map((p) => ({ as_of_date: p.as_of_date, value: p.net_worth }))
    );
    expect(hero.points.length).toBeGreaterThan(20);
    expect(hero.points.at(-1)?.as_of_date).toBe(overview.end_ymd);
  });

  it("serves another unit and window, and refuses a window outside 1..365", async () => {
    const usd = (await (await fetch(`${base}/api/dashboard/hero-series?unit=usd&days=7`)).json()) as ReturnType<typeof buildHeroSeries>;
    expect(usd.unit).toBe("usd");
    expect(usd.points.length).toBeLessThanOrEqual(7);
    expect((await fetch(`${base}/api/dashboard/hero-series?days=0`)).status).toBe(400);
    expect((await fetch(`${base}/api/dashboard/hero-series?days=366`)).status).toBe(400);
  });
});

describe("credit-card «due in N days»", () => {
  it("lists the pay-by days of what is owed, earliest first, with days from Chile today", () => {
    const due = creditCardUpcomingDueBySlug()[CREDIT_CARD_GROUP_SLUG] ?? [];
    const upcoming = buildDashboardCcUpcomingPayments().months.flatMap((m) => m.payments.map((p) => p.row.pay_by_iso));
    expect(due.map((d) => d.due_iso)).toEqual([...new Set(upcoming)].sort());
    const today = chileCalendarTodayYmd();
    for (const d of due) {
      expect(d.days_until).toBe(daysBetweenIso(today, d.due_iso));
      expect(d.overdue).toBe(d.due_iso < today);
    }
  });
});
