/**
 * The home dashboard's world clocks (docs/dashboard-mobile-redesign-plan.md phase 4): the person's
 * ordered list in `dashboard_clocks`, each with the session state of its market now, from
 * `marketSession.ts` (holidays included). A clock closes at the exchange's own close: the close grace
 * is for prices (`marketPhase`), not for a clock. The client ticks the time itself and
 * re-reads at `next_edge_at`; it does no market arithmetic.
 */
import type { DashboardClockDto, DashboardClockSession, DashboardClocksPayload, MarketOptionDto } from "nw-tracker-contracts/dto";
import type { DashboardClocksPut } from "nw-tracker-contracts/requests/dashboardClocks";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import {
  listMarketIds,
  marketLocalInstant,
  marketPhase,
  marketSessionTimes,
  requireMarket,
  wallClockIn,
  type MarketRow,
} from "./marketSession.js";

/** Exchange names, proper nouns shown as they are (a market with no entry here throws: add it with the market). */
const MARKET_LABELS: Readonly<Record<string, string>> = {
  santiago: "Bolsa de Santiago",
  nyse: "NYSE",
  london: "London Stock Exchange",
  tokyo: "Tokyo Stock Exchange",
  hong_kong: "Hong Kong Exchange",
  seoul: "Korea Exchange",
  crypto24: "Crypto (24/7)",
};

export function marketLabel(id: string): string {
  const label = MARKET_LABELS[id];
  if (label === undefined) throw new Error(`dashboardClocks: market ${id} has no exchange name (dashboardClocks.ts MARKET_LABELS)`);
  return label;
}

/** Every market a clock may follow, in id order. */
export function listMarketOptions(): MarketOptionDto[] {
  return listMarketIds().map((id) => ({ id, label: marketLabel(id), time_zone: requireMarket(id).time_zone }));
}

const LOOKAHEAD_DAYS = 10;

function stepDays(ymd: string, n: number): string {
  return new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)) + n)).toISOString().slice(0, 10);
}

function hhmmOf(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * The sessions on file cover the day. `marketSessionTimes` throws on a day outside a `throw`-coverage
 * market's sessions (the calendar ingest keeps them ahead); a clock is a display, so the API says «no
 * session data» for it instead of failing the dashboard. The only place that reads this as a state.
 */
function dayHasSessionData(row: MarketRow, ymd: string): boolean {
  if (row.session_source !== "sessions" || row.past_coverage !== "throw") return true;
  if (row.covered_from == null || row.covered_through == null) throw new Error(`market ${row.id}: session-sourced with no coverage`);
  return ymd >= row.covered_from && ymd <= row.covered_through;
}

type Edge = { at: Date; kind: "open" | "close"; local: string };

/** The market's next state change after `now`, null when none is on file within the look-ahead. */
function nextEdge(row: MarketRow, now: Date): Edge | null {
  const today = wallClockIn(row.time_zone, now).ymd;
  for (let i = 0; i <= LOOKAHEAD_DAYS; i++) {
    const ymd = stepDays(today, i);
    if (!dayHasSessionData(row, ymd)) return null;
    const times = marketSessionTimes(row.id, ymd);
    if (times == null) continue;
    const edges: { minutes: number; kind: "open" | "close" }[] = [{ minutes: times.open, kind: "open" }];
    if (times.breakStart != null && times.breakEnd != null) {
      edges.push({ minutes: times.breakStart, kind: "close" }, { minutes: times.breakEnd, kind: "open" });
    }
    edges.push({ minutes: times.close, kind: "close" });
    for (const e of edges) {
      const at = marketLocalInstant(row.id, ymd, e.minutes);
      if (at.getTime() > now.getTime()) return { at, kind: e.kind, local: hhmmOf(e.minutes) };
    }
  }
  return null;
}

/** Trading at `now` by the exchange's own hours: `marketPhase` without the close grace. */
function tradingNow(row: MarketRow, now: Date): boolean {
  if (marketPhase(row.id, now) !== "open") return false;
  const clock = wallClockIn(row.time_zone, now);
  const times = marketSessionTimes(row.id, clock.ymd);
  if (times == null) throw new Error(`market ${row.id}: open on ${clock.ymd} with no session times`);
  return clock.hour * 60 + clock.minute < times.close;
}

/** The market's session state at `now`. */
export function dashboardClockSession(marketId: string, now: Date = new Date()): DashboardClockSession {
  const row = requireMarket(marketId);
  if (row.session_source === "always") return { state: "open", next_edge_at: null, next_edge: null };
  if (!dayHasSessionData(row, wallClockIn(row.time_zone, now).ymd)) return { state: "unknown", next_edge_at: null, next_edge: null };
  const state = tradingNow(row, now) ? "open" : "closed";
  const edge = nextEdge(row, now);
  if (edge == null) return { state, next_edge_at: null, next_edge: null };
  return {
    state,
    next_edge_at: edge.at.toISOString(),
    next_edge: edge.kind,
    ...(edge.kind === "close" ? { closes_local: edge.local } : { opens_local: edge.local }),
  };
}

type ClockRow = { id: number; position: number; label: string; time_zone: string; market_id: string | null; shown: number };

export function listDashboardClocks(now: Date = new Date()): DashboardClocksPayload {
  const rows = db.prepare(`SELECT id, position, label, time_zone, market_id, shown FROM dashboard_clocks ORDER BY position, id`).all() as ClockRow[];
  const clocks: DashboardClockDto[] = rows.map((r) => ({
    id: r.id,
    position: r.position,
    label: r.label,
    time_zone: r.time_zone,
    market_id: r.market_id,
    market_label: r.market_id == null ? null : marketLabel(r.market_id),
    shown: r.shown === 1,
    session: r.market_id == null ? null : dashboardClockSession(r.market_id, now),
  }));
  return { clocks };
}

function assertTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    // convention-ok: user-facing validation of a typed time zone name
    throw new InputError(`time_zone "${timeZone}" is not a known time zone`);
  }
}

/** Replaces the list: rows named by `id` are updated, others inserted, the rest removed; positions follow the order. */
export function replaceDashboardClocks(body: DashboardClocksPut): void {
  const marketIds = new Set(listMarketIds());
  for (const c of body.clocks) {
    assertTimeZone(c.time_zone);
    if (c.market_id != null && !marketIds.has(c.market_id)) throw new InputError(`market_id "${c.market_id}" is not a market`);
  }
  const existing = new Set((db.prepare(`SELECT id FROM dashboard_clocks`).all() as { id: number }[]).map((r) => r.id));
  const named = body.clocks.flatMap((c) => (c.id == null ? [] : [c.id]));
  for (const id of named) if (!existing.has(id)) throw new InputError(`clock ${id} does not exist`);
  if (new Set(named).size !== named.length) throw new InputError("a clock id is listed twice");
  db.transaction(() => {
    for (const id of existing) if (!named.includes(id)) db.prepare(`DELETE FROM dashboard_clocks WHERE id = ?`).run(id);
    body.clocks.forEach((c, position) => {
      if (c.id == null) {
        db.prepare(`INSERT INTO dashboard_clocks (position, label, time_zone, market_id, shown) VALUES (?, ?, ?, ?, ?)`).run(position, c.label, c.time_zone, c.market_id, c.shown ? 1 : 0);
      } else {
        db.prepare(`UPDATE dashboard_clocks SET position = ?, label = ?, time_zone = ?, market_id = ?, shown = ? WHERE id = ?`).run(position, c.label, c.time_zone, c.market_id, c.shown ? 1 : 0, c.id);
      }
    });
  })();
}
