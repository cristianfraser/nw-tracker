import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountImportSpecs } from "./accountImports.js";
import { removeAccountPlacement } from "./accountPlacement.js";
import { hasOpenAppMessage, raiseConditionOnce } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { demoWriteAllowedByPolicy } from "./demoWritePolicy.js";
import { registerCreditCardRoutes } from "./routes/creditCard.js";
import { applyTermDepositReceipt, isTermDepositAccount } from "./termDeposits.js";

/** A year no other test or fixture has: the ingest service is a fake one here. */
const YEAR = 2093;
const DEPOSIT = "099900000077";
const KEY = `ingest-notice:deposit-certificate-missing:${YEAR}`;
const OTHER_KEY = `ingest-notice:deposit-certificate-missing:${YEAR + 1}`;

let app: Server;
let feeder: Server;
let feederUrl = "";
let base = "";
let depositAccount = 0;
let made: number | null = null;
let seen: { path: string; body: unknown }[] = [];
let answer: { status: number; body: unknown } = { status: 500, body: {} };

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

/** The first document of a deposit opens its account. */
function createDepositAccount(): number {
  const id = applyTermDepositReceipt(
    { bank: "santander", deposit_number: DEPOSIT, event: "opened", currency: "clp", principal: 1_000_000, payout: 1_003_000, start_on: "2024-03-04", end_on: "2024-04-03", renewable: false },
    "<vitest-certificate-upload@example.test>",
    "2024-12-31"
  ).account_id;
  if (id == null) throw new Error("the receipt opened no account");
  return id;
}

beforeAll(async () => {
  const ids = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[]).map((a) => a.id);
  depositAccount = ids.find(isTermDepositAccount) ?? (made = createDepositAccount());
  feeder = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  feederUrl = await listen(feeder);
  const ex = express();
  registerCreditCardRoutes(ex);
  ex.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  app = createServer(ex);
  base = await listen(app);
});
beforeEach(() => {
  seen = [];
  vi.stubEnv("INGEST_URL", feederUrl);
  raiseConditionOnce(KEY, "vitest certificate", "x");
  raiseConditionOnce(OTHER_KEY, "vitest certificate", "x");
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?)`).run(KEY, OTHER_KEY);
});
afterAll(async () => {
  for (const s of [app, feeder]) await new Promise((r) => s.close(r));
  if (made === null) return;
  db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number = ?`).run(DEPOSIT);
  removeAccountPlacement(made);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(made);
  clearAggregationCache();
});

const uploadPath = (id: number) => `/api/accounts/${id}/imports/deposit-certificate-pdf`;
async function upload(id = depositAccount) {
  const form = new FormData();
  form.append("file", new Blob([Buffer.from("%PDF-synthetic")]), "x.pdf");
  const res = await fetch(`${base}${uploadPath(id)}`, { method: "POST", body: form });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("a deposit certificate uploaded on the deposit account's page", () => {
  it("is offered on the deposit account only, and never written on the demo", () => {
    expect(accountImportSpecs(depositAccount).supports_deposit_certificate_pdf).toBe(true);
    expect(accountImportSpecs(checkingAccountId()).supports_deposit_certificate_pdf).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", uploadPath(depositAccount))).toBe(false);
  });

  it.each([
    { status: "applied", year: YEAR, periods: 2, rows_changed: 3, notices: [] },
    { status: "duplicate", year: YEAR, periods: 2 },
  ])("goes to the ingest service, and ends the missing notice of its year alone: $status", async (body) => {
    answer = { status: 200, body };
    expect(await upload()).toEqual({ status: 200, json: body });
    expect(seen).toEqual([{ path: "/deposit-certificates", body: { content_base64: Buffer.from("%PDF-synthetic").toString("base64") } }]);
    expect(hasOpenAppMessage(KEY)).toBe(false);
    expect(hasOpenAppMessage(OTHER_KEY)).toBe(true);
  });

  it("answers with the reason of one that was not imported, whose notice stands", async () => {
    const body = { status: "held", year: YEAR, periods: 2, reason: "another amount" };
    answer = { status: 200, body };
    expect(await upload()).toEqual({ status: 200, json: body });
    expect(hasOpenAppMessage(KEY)).toBe(true);
  });

  it("a file the service refuses is a 400 with its reason, and the notice stands", async () => {
    answer = { status: 400, body: { error: "certificate_not_read", message: "not a Santander deposit certificate" } };
    expect(await upload()).toEqual({ status: 400, json: { error: "not a Santander deposit certificate", reason: "certificate_not_read" } });
    expect(hasOpenAppMessage(KEY)).toBe(true);
  });

  it("refuses another account and a service that is down", async () => {
    expect((await upload(checkingAccountId())).status).toBe(400);
    expect(seen).toEqual([]);
    vi.stubEnv("INGEST_URL", "http://127.0.0.1:1");
    expect(await upload()).toMatchObject({ status: 503, json: { reason: "ingest_unavailable" } });
    expect(hasOpenAppMessage(KEY)).toBe(true);
  });
});
