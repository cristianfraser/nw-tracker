import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";
import { registerFlowsRoutes } from "./flows.js";
import { registerAccountsRoutes } from "./accounts.js";
import { registerCreditCardRoutes } from "./creditCard.js";
import { registerGroceriesRoutes } from "./groceries.js";
import { registerMovementsRoutes } from "./movements.js";
import { registerMovementMirrorsRoutes } from "./movementMirrors.js";
import { registerMortgageRoutes } from "./mortgage.js";
import { registerMarketRoutes } from "./market.js";
import { registerSyncRoutes } from "./sync.js";
import { registerDashboardRoutes } from "./dashboard.js";
import { registerTaxResidencyRoutes } from "./taxResidency.js";

/**
 * Write routes read their bodies through `parseBody` (contracts `requests/` schemas): a malformed
 * body is a 400 naming the field, answered before the route touches the database; anything else a
 * route throws still reaches the 500 middleware.
 */
let server: Server;
let base = "";

const probeSchema = z.object({ id: z.number().int().positive(), label: z.string().trim().min(1, "label required") });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post(
    "/probe",
    writeHandler((req, res) => {
      res.json(parseBody(probeSchema, req));
    })
  );
  registerFlowsRoutes(app);
  registerAccountsRoutes(app);
  registerCreditCardRoutes(app);
  registerGroceriesRoutes(app);
  registerMovementsRoutes(app);
  registerMovementMirrorsRoutes(app);
  registerMortgageRoutes(app);
  registerMarketRoutes(app);
  registerSyncRoutes(app);
  registerDashboardRoutes(app);
  registerTaxResidencyRoutes(app);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err), terminal: true });
  });
  server = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: { error?: string; terminal?: boolean } }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as { error?: string; terminal?: boolean }) : {} };
}

describe("parseBody", () => {
  it("hands the route the parsed body", async () => {
    expect(await call("POST", "/probe", { id: 2, label: " x ", other: true })).toEqual({ status: 200, json: { id: 2, label: "x" } });
  });

  it("a malformed or absent body is a 400 naming the field, never the 500 middleware", async () => {
    expect(await call("POST", "/probe", { id: "2", label: "x" })).toMatchObject({ status: 400, json: { error: expect.stringMatching(/^id: /) } });
    expect(await call("POST", "/probe", { id: 2, label: " " })).toEqual({ status: 400, json: { error: "label required" } });
    expect(await call("POST", "/probe", { id: 2 })).toEqual({ status: 400, json: { error: "label is required" } });
    expect(await call("POST", "/probe")).toEqual({ status: 400, json: { error: "id is required" } });
  });
});

const UNKNOWN_ID = 987_654_321;

describe("accounts routes", () => {
  it("a malformed body is a 400; a well-formed one about a row that is not there keeps its 404", async () => {
    expect(await call("POST", "/api/accounts", { asset_group_id: 1 })).toEqual({ status: 400, json: { error: "name required" } });
    expect(await call("POST", "/api/accounts", { account: { account_type: "bond" } })).toMatchObject({
      status: 400,
      json: { error: expect.stringMatching(/^account\.account_type must be one of /) },
    });
    expect(await call("PATCH", `/api/accounts/${UNKNOWN_ID}/exclude-from-group-totals`, { exclude_from_group_totals: 1 })).toEqual({
      status: 400,
      json: { error: "exclude_from_group_totals must be boolean" },
    });
    expect(await call("PATCH", `/api/accounts/${UNKNOWN_ID}/exclude-from-group-totals`, { exclude_from_group_totals: true })).toEqual({
      status: 404,
      json: { error: "account not found" },
    });
    expect(await call("PATCH", "/api/portfolio-groups/vitest-no-such-group/color", {})).toEqual({ status: 400, json: { error: "invalid color_rgb" } });
    expect(await call("PATCH", "/api/portfolio-groups/vitest-no-such-group/color", { color_rgb: 7 })).toEqual({
      status: 400,
      json: { error: "invalid color_rgb" },
    });
  });
});

describe("credit-card routes", () => {
  it("a malformed body is a 400 with the route's own message", async () => {
    expect(await call("PUT", `/api/accounts/${UNKNOWN_ID}/cc-statement-lines/1/cuotas`, { cuotas_totales: "3" })).toEqual({
      status: 400,
      json: { error: "cuotas_totales must be a positive number or null" },
    });
    expect(await call("POST", `/api/accounts/${UNKNOWN_ID}/imports/cc-web-paste`, { text: "  " })).toEqual({
      status: 400,
      json: { error: "text is required" },
    });
    expect(await call("POST", `/api/accounts/${UNKNOWN_ID}/annulled-purchases`, { line_id: 0, annulled_on: "2031-01-02" })).toEqual({
      status: 400,
      json: { error: "line_id: invalid statement line id" },
    });
  });
});

describe("groceries routes", () => {
  it("a body without its fields is a 400 with the route's message", async () => {
    expect(await call("POST", "/api/groceries/brands", {})).toEqual({ status: 400, json: { error: "name required" } });
    expect(await call("POST", "/api/groceries/classify", { store_chain: "lider", targets: [] })).toEqual({
      status: 400,
      json: { error: "store_chain and targets are required" },
    });
    expect(await call("PATCH", `/api/groceries/aliases/${UNKNOWN_ID}`, { content_value: 500 })).toEqual({
      status: 400,
      json: { error: "content_unit required with content_value" },
    });
  });
});

describe("movements routes", () => {
  it("a valuation with a malformed day or value is a 400 before any write", async () => {
    expect(await call("POST", `/api/accounts/${UNKNOWN_ID}/valuations`, { as_of_date: "2031/01/31", value_clp: 1 })).toEqual({
      status: 400,
      json: { error: "as_of_date must be YYYY-MM-DD" },
    });
    expect(await call("POST", `/api/accounts/${UNKNOWN_ID}/valuations`, { as_of_date: "2031-01-31", value_clp: "1" })).toEqual({
      status: 400,
      json: { error: "value_clp must be a finite number" },
    });
  });
});

describe("mirror-pair routes", () => {
  it("a pair list that is empty or names no inflow is a 400", async () => {
    expect(await call("POST", "/api/movement-mirrors/reject", { pairs: [] })).toEqual({
      status: 400,
      json: { error: "pairs must be a non-empty array of {out_movement_id, in_movement_id}" },
    });
    expect(await call("POST", "/api/movement-mirrors/convert", { pairs: [{ out_movement_id: UNKNOWN_ID }] })).toEqual({
      status: 400,
      json: { error: "pairs.0.in_movement_id is required" },
    });
  });
});

describe("mortgage routes", () => {
  it("a figure that is no number is a 400 naming it", async () => {
    const body = { occurred_on: "2031-01-10", pago_pay: 500_000, interes_pay: "200000", incendio_pay: 10_000 };
    expect(await call("POST", `/api/accounts/${UNKNOWN_ID}/mortgage-payments/preview`, body)).toEqual({
      status: 400,
      json: { error: "interes_pay is required" },
    });
  });
});

describe("market routes", () => {
  it("a rate or split body of the wrong shape is a 400 with the route's message", async () => {
    expect(await call("POST", "/api/fx", { date: "2031-01-02", clp_per_usd: "900" })).toEqual({
      status: 400,
      json: { error: "positive clp_per_usd required" },
    });
    expect(await call("POST", "/api/fx/observado/manual", { date: "31-12-2030", clp_per_usd: 900 })).toEqual({
      status: 400,
      json: { error: "date must be YYYY-MM-DD" },
    });
    expect(await call("POST", "/api/fx/observado/manual", { date: "2999-12-31", clp_per_usd: 900 })).toEqual({
      status: 400,
      json: { error: "2999-12-31 is after today" },
    });
    expect(await call("POST", "/api/fx/bid-ask", { date: "2031-01-02", buy_clp_per_usd: 900, sell_clp_per_usd: 910 })).toEqual({
      status: 400,
      json: { error: "buy_clp_per_usd must be >= sell_clp_per_usd" },
    });
  });
});

describe("sync routes", () => {
  it("an ingest run kind that is not offered is a 400 naming it", async () => {
    expect(await call("POST", "/api/import-sync/ingest-runs", { kind: "weekly" })).toEqual({
      status: 400,
      json: { error: "Unknown ingest run kind: weekly" },
    });
    expect(await call("POST", "/api/import-sync/ingest-runs", {})).toEqual({
      status: 400,
      json: { error: "Unknown ingest run kind: (none)" },
    });
    expect(await call("POST", "/api/sync/force-stale", {})).toEqual({ status: 400, json: { error: "invalid_source" } });
  });
});

describe("dashboard and tax-residency routes", () => {
  it("a body that is no object, or lacks a field, is a 400", async () => {
    expect(await call("POST", "/api/upcoming-payments/recurring", [1, 2])).toEqual({
      status: 400,
      json: { error: "request body must be a JSON object" },
    });
    expect(await call("POST", "/api/tax-residency", { jurisdiction: "CL" })).toEqual({ status: 400, json: { error: "from is required" } });
  });
});

describe("flows routes", () => {
  it("a body without its required fields is a 400", async () => {
    expect(await call("POST", "/api/flows/expenses/big-groups", { label: "  " })).toEqual({ status: 400, json: { error: "label required" } });
    expect(await call("PATCH", "/api/income/movements/1", {})).toEqual({
      status: 400,
      json: { error: "income_kind, excluded, force_include, or note required" },
    });
    expect(await call("POST", "/api/flows/expenses/manual", { amount: 1000, currency: "clp" })).toEqual({
      status: 400,
      json: { error: "spent_on is required" },
    });
  });

  it("a field of the wrong shape is a 400, where it used to reach the 500 middleware", async () => {
    expect(await call("PUT", "/api/flows/expenses/line-pieces", { source: "bank", line_id: 1, pieces: [] })).toEqual({
      status: 400,
      json: { error: "source must be cc or checking" },
    });
    expect(await call("PATCH", "/api/flows/expenses/real-estate/places/x/dfl2", { dfl2: true, dfl2_built_m2: "60" })).toEqual({
      status: 400,
      json: { error: "dfl2_built_m2 must be a number" },
    });
    // A GET of the bare path (no query: a crawler sweeping the bundle's URLs) is the caller's error.
    expect(await call("GET", "/api/flows/expenses/line-pieces")).toEqual({
      status: 400,
      json: { error: "source must be cc or checking, got «»" },
    });
    expect(await call("GET", "/api/flows/expenses/line-pieces?source=cc&line_id=x")).toEqual({
      status: 400,
      json: { error: "line_id must be a positive integer, got x" },
    });
    const rule = await call("PATCH", "/api/flows/expenses/lines/1/category", { unique: true, rule_link: { kind: "store", key: "x" } });
    expect(rule.status).toBe(400);
    expect(rule.json.error).toMatch(/^rule_link\.kind: /);
  });
});
