import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { registerMovementsRoutes } from "./movements.js";

/**
 * A coin movement typed by hand (`POST /api/accounts/:id/movements` on a coin account) records its
 * kind in its transaction (`recordHandEnteredCryptoMovementKind`): the tax lots read it. A transfer
 * touching a coin account is refused (the lots read single-leg rows only).
 */
const PREFIX = "vitest-crypto-create";
let server: Server;
let base = "";
let wallet = 0;
let coin = 0;

const groupId = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;

function clean(): void {
  const ids = (db.prepare(`SELECT id FROM accounts WHERE name LIKE ?`).all(`${PREFIX}%`) as { id: number }[]).map((r) => r.id);
  for (const id of ids) {
    db.prepare(`DELETE FROM crypto_movement_kinds WHERE movement_id IN (SELECT id FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?)`).run(id, id, id);
    db.prepare(`DELETE FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`).run(id, id, id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
}

beforeAll(async () => {
  clean();
  wallet = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(groupId("brokerage_crypto__buda_clp"), `${PREFIX} wallet`).lastInsertRowid);
  coin = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, ?, 'BTC-USD')`).run(groupId("brokerage_crypto__bitcoin"), `${PREFIX} coin`).lastInsertRowid
  );
  const app = express();
  app.use(express.json());
  registerMovementsRoutes(app);
  server = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  clean();
});

async function post(accountId: number, body: Record<string, unknown>): Promise<{ status: number; json: { id?: number; crypto_kind?: string; error?: string } }> {
  const res = await fetch(`${base}/api/accounts/${accountId}/movements`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currency: "clp", note: PREFIX, ...body }),
  });
  return { status: res.status, json: (await res.json()) as { id?: number; crypto_kind?: string; error?: string } };
}

const kindOf = (id: number) => (db.prepare(`SELECT kind FROM crypto_movement_kinds WHERE movement_id = ?`).get(id) as { kind: string } | undefined)?.kind ?? null;
const coinRowsOn = (on: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND occurred_on = ?`).get(coin, coin, coin, on) as { n: number }).n;

describe("POST /api/accounts/:id/movements on a coin account", () => {
  it("a fee that removes coin is a send_fee, written with the movement", async () => {
    const r = await post(coin, { flow_kind: "cash_fee", amount: -5_000, occurred_on: "2031-02-10", units_delta: -0.0001 });
    expect(r.status).toBe(201);
    expect(r.json.crypto_kind).toBe("send_fee");
    expect(kindOf(r.json.id!)).toBe("send_fee");
  });

  it("coin back with no purchase (savings_earnings) is a round_trip_return", async () => {
    const r = await post(coin, { flow_kind: "savings_earnings", amount: 20_000, occurred_on: "2031-03-10", units_delta: 0.0004 });
    expect(r.status).toBe(201);
    expect(kindOf(r.json.id!)).toBe("round_trip_return");
  });

  it("coin sent or spent (withdrawal) is a coin_out", async () => {
    const r = await post(coin, { flow_kind: "withdrawal", amount: 50_000, occurred_on: "2031-04-10", units_delta: -0.001 });
    expect(r.status).toBe(201);
    expect(kindOf(r.json.id!)).toBe("coin_out");
  });

  it("a row whose kind the row does not decide (coin in as a deposit) is refused and nothing is written", async () => {
    const r = await post(coin, { flow_kind: "deposit", amount: 30_000, occurred_on: "2031-05-10", units_delta: 0.001 });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/has no tax-lot kind/);
    expect(coinRowsOn("2031-05-10")).toBe(0);
  });

  it("a coin movement without units is refused", async () => {
    const r = await post(coin, { flow_kind: "cash_fee", amount: -1_000, occurred_on: "2031-05-11" });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/units_delta must be a non-zero number/);
    expect(coinRowsOn("2031-05-11")).toBe(0);
  });

  it("a trade against the wallet (a transfer) is refused: the lots read no transfer", async () => {
    const r = await post(wallet, { flow_kind: "stock_buy", amount: 10_000, occurred_on: "2031-06-10", counterpart_account_id: coin, units_delta: 0.001 });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/holds coin: its tax lots read single-leg rows only/);
    expect(coinRowsOn("2031-06-10")).toBe(0);
  });
});
