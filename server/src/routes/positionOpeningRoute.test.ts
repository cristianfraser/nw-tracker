import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { demoWriteAllowedByPolicy } from "../demoWritePolicy.js";
import { hasOpenAppMessage } from "../appMessages.js";
import { reportPositionOpenings } from "../positionOpeningCondition.js";
import { positionOpeningHolding, settlePositionOpening } from "../positionOpeningHoldings.js";
import { registerAccountsRoutes } from "./accounts.js";

/**
 * `PUT` / `DELETE /api/accounts/:id/opening-holding`: the shares a stock position held before its
 * first document, by hand. A stock that sold three shares with no purchase on file.
 */
const TICKER = "ZZOPENROUTE";
let server: Server;
let base = "";
let stock = 0;
let cash = 0;

beforeAll(async () => {
  db.prepare(
    `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
     VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'yahoo', '2098-01-01T00:00:00.000Z')`
  ).run(TICKER, TICKER);
  const group = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
  const account = (slug: string, name: string, ticker: string | null) =>
    Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`)
        .run(group(slug), `vitest opening route ${name}`, `vitest:opening-route|${name}`, ticker).lastInsertRowid
    );
  cash = account("cash_eqs__cash_savings__broker_usd__usd", "USD", null);
  stock = account("brokerage_acciones__spy", "stock", TICKER);
  db.prepare(
    `INSERT INTO movements (occurred_on, from_account_id, to_account_id, amount_minor, currency, units_delta, flow_kind, note)
     VALUES ('2098-06-03', ?, ?, 9000, 'usd', '3', 'stock_sell', 'vitest opening route sell')`
  ).run(stock, cash);
  settlePositionOpening(stock, cash);
  const app = express();
  app.use(express.json());
  registerAccountsRoutes(app);
  server = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.prepare(`DELETE FROM position_opening_holdings WHERE account_id = ?`).run(stock);
  db.prepare(`DELETE FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).run(stock);
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(stock, cash);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
});

const call = async (method: "PUT" | "DELETE", accountId: number, body?: unknown) => {
  const res = await fetch(`${base}/api/accounts/${accountId}/opening-holding`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as { error?: string; opening_holding?: Record<string, unknown> | null } };
};

describe("the «shares held before» form's routes", () => {
  it("answers a malformed body, and an entry the documents contradict, as a 400 that says why, writing nothing", async () => {
    expect(positionOpeningHolding(stock)).toMatchObject({ basis: "implied", units: 3 });
    const malformed = await call("PUT", stock, { units: -1 });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toMatch(/units/);
    for (const undated of [{ units: 3 }, { units: 3, acquired_on: null }, { units: 3, acquired_on: "", cost: 90 }]) {
      const refused = await call("PUT", stock, undated);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/acquired_on is required: the day the shares were bought/);
    }
    const tooFew = await call("PUT", stock, { units: 2, acquired_on: "2098-06-01" });
    expect(tooFew.status).toBe(400);
    expect(tooFew.body.error).toMatch(/at least 3 shares/);
    const notStock = await call("PUT", cash, { units: 3, acquired_on: "2098-06-01" });
    expect(notStock.status).toBe(400);
    expect(notStock.body.error).toMatch(/not a stock position/);
    expect(positionOpeningHolding(stock)).toMatchObject({ basis: "implied", units: 3, manual_units: null });
  });

  it("stores the entry with its day and cost, and removes it again", async () => {
    const saved = await call("PUT", stock, { units: 3, acquired_on: "2098-06-01", cost: 90 });
    expect(saved.status).toBe(200);
    expect(saved.body.opening_holding).toMatchObject({
      missing: false,
      basis: "manual",
      units: 3,
      cost_known: true,
      currency: "usd",
      by_hand: { units: 3, acquired_on: "2098-06-01", cost: { value: 90, currency: "usd" } },
    });
    const removed = await call("DELETE", stock);
    expect(removed.status).toBe(200);
    expect(removed.body.opening_holding).toMatchObject({ missing: true, basis: "implied", units: 3, cost_known: false, by_hand: null });
  });

  it("asks for the day of an entry on file without one, and ends the condition when it is entered", async () => {
    const key = "position-opening:vitestopening";
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'vitestopening|usd')`).run(cash);
    try {
      // As typed before the day was required.
      db.prepare(`UPDATE position_opening_holdings SET manual_units = 4 WHERE account_id = ?`).run(stock);
      expect(settlePositionOpening(stock)).toMatchObject({ basis: "manual", units: 4, closed_by: "manual" });
      reportPositionOpenings(["vitestopening"]);
      expect(hasOpenAppMessage(key)).toBe(true);
      const dated = await call("PUT", stock, { units: 4, acquired_on: "2098-06-01" });
      expect(dated.status).toBe(200);
      expect(dated.body.opening_holding).toMatchObject({ missing: false, units: 4, by_hand: { acquired_on: "2098-06-01" } });
      expect(hasOpenAppMessage(key)).toBe(false);
      // Without the entry the sale still proves three shares: the condition is back.
      await call("DELETE", stock);
      expect(hasOpenAppMessage(key)).toBe(true);
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
      db.prepare(`DELETE FROM account_roles WHERE account_id = ? AND role = 'broker_cash' AND param = 'vitestopening|usd'`).run(cash);
    }
  });

  it("is closed on the demo", () => {
    expect(demoWriteAllowedByPolicy("PUT", `/api/accounts/${stock}/opening-holding`)).toBe(false);
    expect(demoWriteAllowedByPolicy("DELETE", `/api/accounts/${stock}/opening-holding`)).toBe(false);
  });
});
