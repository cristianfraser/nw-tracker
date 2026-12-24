import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkingAccountId } from "../checkingCartolaImport.js";
import { CHECKING_STATEMENT_KINDS } from "../checkingStatement.js";
import { registerAccountsRoutes } from "./accounts.js";

/** Every chip the statement offers (`kinds`) is a filter its route takes. */
describe("GET /api/accounts/:id/checking-statement?kind=", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    registerAccountsRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/accounts/${checkingAccountId()}/checking-statement`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("takes every kind of row, a history gap's entry included, and refuses any other", async () => {
    const statuses = await Promise.all(CHECKING_STATEMENT_KINDS.map(async (kind) => [kind, (await fetch(`${base}?kind=${kind}`)).status]));
    expect(statuses).toEqual(CHECKING_STATEMENT_KINDS.map((kind) => [kind, 200]));
    expect(CHECKING_STATEMENT_KINDS).toContain("history_gap");
    expect((await fetch(`${base}?kind=vitest_unknown`)).status).toBe(400);
  });
});
