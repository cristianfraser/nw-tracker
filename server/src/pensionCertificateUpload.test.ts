import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { accountImportSpecs } from "./accountImports.js";
import { findAfpAccountId } from "./afpAccounts.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { demoWriteAllowedByPolicy } from "./demoWritePolicy.js";
import { registerCreditCardRoutes } from "./routes/creditCard.js";

/** The ingest service is a fake one here; the account is the synthetic person's. */
let app: Server;
let feeder: Server;
let feederUrl = "";
let base = "";
let seen: { path: string; body: unknown }[] = [];
let answer: { status: number; body: unknown } = { status: 500, body: {} };
const account = () => findAfpAccountId({ afp: "uno", fund: "A" })!;

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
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
  app = createServer(ex);
  base = await listen(app);
});
beforeEach(() => {
  seen = [];
  vi.stubEnv("INGEST_URL", feederUrl);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  for (const s of [app, feeder]) await new Promise((r) => s.close(r));
});

const NEW = "/api/imports/pension-certificates-pdf";
const ofAccount = (id: number) => `/api/accounts/${id}/imports/pension-certificates-pdf`;
async function upload(path: string, fields: readonly string[] = ["contributions", "movements"]) {
  const form = new FormData();
  for (const f of fields) form.append(f, new Blob([Buffer.from(`%PDF-${f}`)]), `${f}.pdf`);
  const res = await fetch(`${base}${path}`, { method: "POST", body: form });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
const files_base64 = ["contributions", "movements"].map((f) => Buffer.from(`%PDF-${f}`).toString("base64"));

it("is offered on an AFP account whose certificates can be read, and never written on the demo", () => {
  expect(accountImportSpecs(account()).supports_pension_certificates_pdf).toBe(true);
  expect(accountImportSpecs(checkingAccountId()).supports_pension_certificates_pdf).toBe(false);
  for (const path of [NEW, ofAccount(account())]) expect(demoWriteAllowedByPolicy("POST", path)).toBe(false);
});

it("sends both files to the ingest service, with the account's AFP on its page and none where accounts are added", async () => {
  const body = { status: "applied", afp: "AFP UNO", from_period: "2090-01", to_period: "2093-05", rows_added: 3, rows_waiting: 0, account_ids: [1] };
  answer = { status: 200, body };
  expect(await upload(NEW)).toEqual({ status: 200, json: body });
  expect(await upload(ofAccount(account()))).toEqual({ status: 200, json: body });
  expect(seen).toEqual([
    { path: "/pension-certificates", body: { files_base64 } },
    { path: "/pension-certificates", body: { files_base64, manager: "uno" } },
  ]);
});

it("answers with the reasons of a pair not taken, and a 400 for one that does not read", async () => {
  const refused = { status: "refused", afp: "AFP UNO", reasons: ["they start late"] };
  answer = { status: 200, body: refused };
  expect(await upload(NEW)).toEqual({ status: 200, json: refused });
  answer = { status: 400, body: { error: "certificate_not_read", message: "AFP Modelo: not yet" } };
  expect(await upload(NEW)).toEqual({ status: 400, json: { error: "AFP Modelo: not yet", reason: "certificate_not_read" } });
});

it("asks nothing with one file alone, or on another account", async () => {
  expect((await upload(NEW, ["movements"])).status).toBe(400);
  expect((await upload(ofAccount(checkingAccountId()))).status).toBe(400);
  expect(seen).toEqual([]);
});
