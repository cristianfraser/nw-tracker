import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasOpenAppMessage, raiseConditionOnce } from "../appMessages.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { db } from "../db.js";
import { demoWriteAllowedByPolicy } from "../demoWritePolicy.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { registerCreditCardRoutes } from "./creditCard.js";

/** `POST /api/credit-cards/join` and `…/two-cards`: a person says whether the two cards of an open condition are one. */
const OLDER = "7771";
const NEWER = "7772";
const KEY = `ingest-notice:card-account-split:${OLDER}-${NEWER}`;
let server: Server;
let base = "";
let older = 0;
let newer = 0;

const fileStatement = (accountId: number, last4: string, from: string, close: string) =>
  Number(
    db
      .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, card_last4, currency) VALUES (?, 'A', ?, ?, ?, ?, 'clp')`)
      .run(accountId, `vitest join route ${last4}.pdf`, close, from, last4).lastInsertRowid
  );

beforeAll(async () => {
  older = createTempCardMaster({ issuer: "santander", last4: OLDER, key: "join-route-older" });
  newer = createTempCardMaster({ issuer: "santander", last4: NEWER, key: "join-route-newer" });
  const app = express();
  app.use(express.json());
  registerCreditCardRoutes(app);
  server = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const id of [older, newer]) deleteTempCardMaster(id);
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
  clearAggregationCache();
});

const join = async (body: unknown, answer = "join") => {
  const res = await fetch(`${base}/api/credit-cards/${answer}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { error?: string; account_id?: number } };
};

describe("POST /api/credit-cards/join", () => {
  it("answers what it cannot join with a reason, writing nothing, and joins the two cards asked about", async () => {
    expect((await join({ older_last4: OLDER })).status).toBe(400);
    expect((await join({ older_last4: "77", newer_last4: NEWER })).body.error).toMatch(/last four digits/);
    expect((await join({ older_last4: OLDER, newer_last4: NEWER, account_id: 1 })).status).toBe(400);
    expect(await join({ older_last4: OLDER, newer_last4: NEWER })).toMatchObject({ status: 404, body: { error: expect.stringMatching(/no open question/) } });

    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");
    fileStatement(older, OLDER, "22/01/2025", "22/02/2025");
    const overlapping = fileStatement(newer, NEWER, "10/02/2025", "10/03/2025");
    expect(await join({ older_last4: OLDER, newer_last4: NEWER })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/both billed at once/) } });
    expect(hasOpenAppMessage(KEY)).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE id IN (?, ?)`).get(older, newer)).toEqual({ n: 2 });

    expect(await join({ older_last4: OLDER, newer_last4: NEWER }, "two-cards")).toMatchObject({ status: 200, body: { ok: true } });
    expect(hasOpenAppMessage(KEY)).toBe(false);
    expect((await join({ older_last4: OLDER, newer_last4: NEWER }, "two-cards")).status).toBe(404);
    raiseConditionOnce(KEY, "Ingest notice: two accounts for one card", "vitest");

    db.prepare(`UPDATE cc_statements SET period_from = '22/04/2025', statement_date = '22/05/2025' WHERE id = ?`).run(overlapping);
    expect(await join({ older_last4: OLDER, newer_last4: NEWER })).toEqual({ status: 200, body: { account_id: older } });
    expect(hasOpenAppMessage(KEY)).toBe(false);
  });

  it("is refused on the demo", () => {
    for (const answer of ["join", "two-cards"]) expect(demoWriteAllowedByPolicy("POST", `/api/credit-cards/${answer}`)).toBe(false);
  });
});
