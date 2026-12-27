import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hasOpenAppMessage } from "../appMessages.js";
import { cashOpeningBalance, settleCashOpening } from "../cashOpeningBalances.js";
import { reportCashOpenings } from "../cashOpeningCondition.js";
import { db } from "../db.js";
import { registerExpenseLinkSync } from "../expenseLinkSync.js";
import { syncExpenseLinksInPieces, syncExpenseLinksNow } from "../expenseAssignmentWrites.js";
import { demoWriteAllowedByPolicy } from "../demoWritePolicy.js";
import { registerAccountsRoutes } from "./accounts.js";

/**
 * `PUT` / `DELETE /api/accounts/:id/opening-balance`: the money a broker cash account held before
 * its first document, by hand. A dollar account that paid 90 dollars for a stock with no funding on
 * file. The broker's name is the test's own, so its condition is nobody else's.
 */
const BROKER = "vitestopenroute";
const KEY = `cash-opening:${BROKER}`;
let server: Server;
let base = "";
let stock = 0;
let cash = 0;

beforeAll(async () => {
  const group = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
  const account = (slug: string, name: string) =>
    Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
        .run(group(slug), `vitest cash opening route ${name}`, `vitest:cash-opening-route|${name}`).lastInsertRowid
    );
  cash = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  stock = account("brokerage_acciones__spy", "stock");
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', ?)`).run(cash, `${BROKER}|usd`);
  db.prepare(
    `INSERT INTO movements (occurred_on, from_account_id, to_account_id, amount_minor, currency, units_delta, flow_kind, note)
     VALUES ('2098-06-03', ?, ?, 9000, 'usd', '3', 'stock_buy', 'vitest cash opening route buy')`
  ).run(cash, stock);
  settleCashOpening(cash);
  reportCashOpenings([BROKER]);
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
  registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces);
  db.prepare(`DELETE FROM cash_opening_balances WHERE account_id = ?`).run(cash);
  db.prepare(`DELETE FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).run(cash);
  db.prepare(`DELETE FROM account_roles WHERE account_id = ?`).run(cash);
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(stock, cash);
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
});

const call = async (method: "PUT" | "DELETE", accountId: number, body?: unknown) => {
  const res = await fetch(`${base}/api/accounts/${accountId}/opening-balance`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as { error?: string; opening_balance?: Record<string, unknown> | null } };
};

describe("the «balance held before» form's routes", () => {
  it("answers a malformed body, and an entry the documents contradict, as a 400 that says why, writing nothing", async () => {
    expect(cashOpeningBalance(cash)).toMatchObject({ basis: "implied", amount: 90 });
    expect(hasOpenAppMessage(KEY)).toBe(true);
    const malformed = await call("PUT", cash, { amount: -1 });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toMatch(/amount/);
    const undated = await call("PUT", cash, { amount: 90, cost: 80_000 });
    expect(undated.status).toBe(400);
    expect(undated.body.error).toMatch(/acquired_on is required/);
    const unpriced = await call("PUT", cash, { amount: 90, acquired_on: "2098-06-01" });
    expect(unpriced.status).toBe(400);
    expect(unpriced.body.error).toMatch(/cost is required/);
    const tooLittle = await call("PUT", cash, { amount: 50, acquired_on: "2098-06-01", cost: 45_000 });
    expect(tooLittle.status).toBe(400);
    expect(tooLittle.body.error).toMatch(/at least 90 USD/);
    const notCash = await call("PUT", stock, { amount: 90 });
    expect(notCash.status).toBe(400);
    expect(cashOpeningBalance(cash)).toMatchObject({ basis: "implied", amount: 90, manual_amount: null });
  });

  it("stores the entry with its day and cost and ends the condition, then removes it and raises it again, the expense links synced after each", async () => {
    const sync = vi.fn();
    registerExpenseLinkSync(sync);
    expect((await call("PUT", cash, { amount: -1 })).status).toBe(400);
    expect(sync).toHaveBeenCalledTimes(0);
    const saved = await call("PUT", cash, { amount: 120, acquired_on: "2098-06-01", cost: 108_000 });
    expect(saved.status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(saved.body.opening_balance).toMatchObject({
      first_day: "2098-06-01",
      missing: false,
      basis: "manual",
      amount: { value: 120, currency: "usd" },
      cost_applies: true,
      cost_known: true,
      by_hand: { amount: 120, acquired_on: "2098-06-01", cost: { value: 108_000, currency: "clp" } },
    });
    expect(hasOpenAppMessage(KEY)).toBe(false);
    const removed = await call("DELETE", cash);
    expect(removed.status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(removed.body.opening_balance).toMatchObject({ missing: true, basis: "implied", amount: { value: 90, currency: "usd" }, cost_known: false, by_hand: null });
    expect(hasOpenAppMessage(KEY)).toBe(true);
  });

  it("is closed on the demo", () => {
    expect(demoWriteAllowedByPolicy("PUT", `/api/accounts/${cash}/opening-balance`)).toBe(false);
    expect(demoWriteAllowedByPolicy("DELETE", `/api/accounts/${cash}/opening-balance`)).toBe(false);
  });
});
